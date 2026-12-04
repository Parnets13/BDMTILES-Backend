/**
 * Razorpay payment routes for the online storefront.
 *
 * Flow:
 *  1. POST /shop/payment/create-order
 *     — creates an order on the backend (inventory reserved, status pending_payment),
 *       then creates a Razorpay order and returns { razorpayOrderId, amount, currency,
 *       key, orderNumber } to the frontend.
 *
 *  2. POST /shop/payment/verify
 *     — verifies the Razorpay payment signature and marks the SalesOrder as paid.
 *       Returns the order number so the frontend can redirect to the success page.
 *
 * Both routes are protected by protectCustomer (JWT cookie auth).
 */

import { Router } from 'express';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import mongoose from 'mongoose';
import SalesOrder from '../../models/SalesOrder.js';
import Product from '../../models/Product.js';
import Stock from '../../models/Stock.js';
import Customer from '../../models/Customer.js';
import Warehouse from '../../models/Warehouse.js';
import { deriveOrderPricing } from '../../services/orderPricingService.js';
import { generateBranchNumber } from '../../utils/branchSequence.js';
import { reserveSalesOrderInventory, QUANTITY_TOLERANCE } from '../../utils/salesOrderInventory.js';
import { getOnlineBranchId } from '../../utils/onlineBranch.js';
import { protectCustomer } from '../../middleware/customerAuth.js';

const router = Router();
router.use(protectCustomer);

// Razorpay is initialised lazily on first use so a missing key does not crash the
// server at startup — only the payment routes fail, everything else keeps working.
let razorpay;
const getRazorpay = () => {
  if (!razorpay) {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      throw Object.assign(new Error('Payment gateway is not configured. Please contact support.'), { status: 503 });
    }
    razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
  }
  return razorpay;
};

// Same reservation TTL as shopOrderRoutes.
const ONLINE_RESERVATION_TTL_HOURS = Number(process.env.ONLINE_RESERVATION_TTL_HOURS || 48);

// Pre-checks stock without touching the database, mirroring assertOnlineStockAvailable
// in shopOrderRoutes so cart / checkout / payment all agree on availability.
const assertOnlineStockAvailable = async (items, { branchId, session }) => {
  const required = new Map();
  for (const item of items) {
    const id = String(item.product);
    const current = required.get(id);
    if (current) current.quantity += Number(item.quantity || 0);
    else required.set(id, { product: item.product, productName: item.productName || 'item', quantity: Number(item.quantity || 0) });
  }
  const normalizedIds = [...required.values()].map((v) =>
    typeof v.product === 'string' && mongoose.isValidObjectId(v.product)
      ? new mongoose.Types.ObjectId(v.product)
      : v.product,
  );
  const rows = await Stock.aggregate([
    { $match: { branch: branchId, product: { $in: normalizedIds } } },
    { $group: { _id: '$product', availableQty: { $sum: { $max: [0, { $ifNull: ['$availableQty', 0] }] } } } },
  ]).session(session);
  const availableByProduct = new Map(rows.map((row) => [String(row._id), Number(row.availableQty || 0)]));
  const shortfalls = [];
  for (const need of required.values()) {
    const available = availableByProduct.get(String(need.product)) || 0;
    if (need.quantity - available > QUANTITY_TOLERANCE) {
      shortfalls.push({ productName: need.productName, requested: need.quantity, available: Math.max(0, available) });
    }
  }
  if (shortfalls.length) {
    const detail = shortfalls
      .map((s) => (s.available > 0
        ? `${s.productName}: only ${s.available} available (you asked for ${s.requested})`
        : `${s.productName}: out of stock`))
      .join('; ');
    throw Object.assign(new Error(`Some items are no longer available. ${detail}.`), {
      status: 409, code: 'INSUFFICIENT_STOCK', shortfalls,
    });
  }
};

// ─── POST /api/v1/shop/payment/create-order ───────────────────────────────────
// Creates a SalesOrder (status=pending_payment) + a Razorpay order.
// body: { items:[{ productId, quantity }], deliveryAddress, name?, notes? }
router.post('/create-order', async (req, res) => {
  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (rawItems.length === 0) {
    return res.status(422).json({ success: false, message: 'Your cart is empty.' });
  }
  const deliveryAddress = String(req.body?.deliveryAddress || req.customer.deliveryAddress || '').trim();
  if (!deliveryAddress) {
    return res.status(422).json({ success: false, message: 'A delivery address is required.' });
  }

  const session = await mongoose.startSession();
  try {
    let order;
    await session.withTransaction(async () => {
      const branchId = await getOnlineBranchId();

      // Validate products are online-visible (server owns pricing).
      const submittedProductIds = rawItems.map((i) => i.productId).filter(mongoose.isValidObjectId);
      const products = await Product.find({ _id: { $in: submittedProductIds }, status: 'active', onlineVisible: true })
        .select('_id').session(session).lean();
      const allowed = new Set(products.map((p) => String(p._id)));

      const items = rawItems.map((i, index) => {
        if (!mongoose.isValidObjectId(i.productId) || !allowed.has(String(i.productId))) {
          throw Object.assign(new Error(`Item ${index + 1} is not available online.`), { status: 422 });
        }
        const quantity = Number(i.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          throw Object.assign(new Error(`Item ${index + 1} has an invalid quantity.`), { status: 422 });
        }
        return { product: i.productId, quantity, unit: 'Box' };
      });

      const priced = await deriveOrderPricing({
        branchId, scope: 'walk_in', orderType: 'online', preferredTier: 'mrp',
        pricingDate: new Date(), items, session,
      });

      const orderNumber = await generateBranchNumber(branchId, 'salesOrder', new Date(), { session });

      // Best warehouse bucket per product (same logic as shopOrderRoutes).
      const branchWarehouses = await Warehouse.find({ branch: branchId })
        .sort({ type: 1, createdAt: 1 }).select('_id').session(session).lean();
      if (!branchWarehouses.length) {
        throw Object.assign(new Error('Online ordering is temporarily unavailable. Please try again later.'), { status: 503 });
      }
      const fallbackWarehouse = branchWarehouses[0]._id;
      const productIds = priced.items.map((i) => i.product);
      const normalizedIds = productIds.map((id) =>
        typeof id === 'string' && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : id,
      );
      const warehouseIds = branchWarehouses.map((w) => w._id);
      const bestBuckets = await Stock.aggregate([
        { $match: { branch: branchId, warehouse: { $in: warehouseIds }, product: { $in: normalizedIds }, availableQty: { $gt: 0 } } },
        { $sort: { availableQty: -1, updatedAt: -1 } },
        { $group: { _id: '$product', warehouse: { $first: '$warehouse' }, shade: { $first: '$shade' }, batch: { $first: '$batch' } } },
      ]).session(session);
      const bucketByProduct = new Map(bestBuckets.map((b) => [String(b._id), { warehouse: b.warehouse, shade: b.shade || '', batch: b.batch || '' }]));
      priced.items.forEach((item) => {
        const assigned = bucketByProduct.get(String(item.product));
        if (assigned) {
          if (!item.warehouse) item.warehouse = assigned.warehouse;
          if (!item.shade) item.shade = assigned.shade;
          if (!item.batch) item.batch = assigned.batch;
        } else {
          if (!item.warehouse) item.warehouse = fallbackWarehouse;
          if (!item.shade) item.shade = '';
          if (!item.batch) item.batch = '';
        }
      });

      await assertOnlineStockAvailable(priced.items, { branchId, session });

      [order] = await SalesOrder.create([{
        orderNumber,
        branch: branchId,
        orderDate: new Date(),
        customerName: (req.body?.name || req.customer.name || '').trim(),
        customerPhone: req.customer.contactNumber,
        orderType: 'online',
        items: priced.items,
        subtotal: priced.subtotal,
        totalDiscount: priced.totalDiscount,
        totalSchemeDiscount: priced.totalSchemeDiscount,
        totalTax: priced.totalTax,
        freightCharges: priced.freightCharges,
        loadingCharges: priced.loadingCharges,
        installationCharges: priced.installationCharges,
        otherCharges: priced.otherCharges,
        roundOff: priced.roundOff,
        grandTotal: priced.grandTotal,
        balanceAmount: priced.grandTotal,
        // pending_payment: order exists and stock is reserved, but money not received yet.
        // The verify endpoint flips this to 'paid' + status to 'confirmed'.
        paymentStatus: 'pending',
        status: 'confirmed',
        confirmationRequested: true,
        approvalStatus: 'not_required',
        deliveryAddress,
        remarks: `Online order placed by ${req.customer.contactNumber}.${req.body?.notes ? ` Note: ${String(req.body.notes).trim()}` : ''} [Payment: Razorpay — pending verification]`,
        tallySyncStatus: 'not_synced',
      }], { session });

      await reserveSalesOrderInventory(order, { session, expiresInHours: ONLINE_RESERVATION_TTL_HOURS });

      await Customer.updateOne(
        { _id: req.customer._id },
        { $set: { deliveryAddress, lastPurchaseDate: new Date() } },
        { session },
      );
    });

    // Razorpay amount is in paise (₹1 = 100 paise).
    const amountPaise = Math.round(order.grandTotal * 100);
    const rzp = getRazorpay();
    const rzpOrder = await rzp.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: order.orderNumber,
      notes: {
        orderNumber: order.orderNumber,
        customerPhone: req.customer.contactNumber,
      },
    });

    // Persist the Razorpay order ID on the SalesOrder so verify can look it up.
    await SalesOrder.updateOne(
      { _id: order._id },
      { $set: { razorpayOrderId: rzpOrder.id } },
    );

    return res.status(201).json({
      success: true,
      data: {
        razorpayOrderId: rzpOrder.id,
        amount: amountPaise,
        currency: 'INR',
        key: process.env.RAZORPAY_KEY_ID,
        orderNumber: order.orderNumber,
        customerName: order.customerName || req.customer.name || '',
        customerPhone: req.customer.contactNumber,
      },
    });
  } catch (error) {
    return res.status(error.status || (['CastError', 'ValidationError'].includes(error.name) ? 422 : 500)).json({
      success: false,
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(Array.isArray(error.shortfalls) ? { shortfalls: error.shortfalls } : {}),
      message: error.message,
    });
  } finally {
    await session.endSession();
  }
});

// ─── POST /api/v1/shop/payment/verify ─────────────────────────────────────────
// Verifies Razorpay signature and marks the order as paid.
// body: { razorpayOrderId, razorpayPaymentId, razorpaySignature, orderNumber }
router.post('/verify', async (req, res) => {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature, orderNumber } = req.body || {};

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !orderNumber) {
    return res.status(422).json({ success: false, message: 'Missing payment verification fields.' });
  }

  // HMAC-SHA256 signature verification — this is the only authoritative check.
  // Never skip this or trust the payment ID alone.
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) {
    return res.status(503).json({ success: false, message: 'Payment gateway is not configured.' });
  }
  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  if (expectedSignature !== razorpaySignature) {
    return res.status(400).json({ success: false, message: 'Payment verification failed. Please contact support.' });
  }

  // Signature valid — mark the order as paid.
  const order = await SalesOrder.findOne({
    orderNumber,
    orderType: 'online',
    customerPhone: req.customer.contactNumber,
  });

  if (!order) {
    return res.status(404).json({ success: false, message: 'Order not found.' });
  }

  if (order.paymentStatus === 'paid') {
    // Idempotent: already verified (e.g. webhook + client both called verify).
    return res.json({ success: true, data: { orderNumber: order.orderNumber, status: order.status } });
  }

  order.paymentStatus = 'paid';
  order.balanceAmount = 0;
  order.advanceAmount = order.grandTotal;
  // Append payment reference to remarks so it is traceable in the CRM.
  order.remarks = `${order.remarks || ''} | Razorpay payment confirmed: ${razorpayPaymentId} (order: ${razorpayOrderId})`.trim();
  await order.save();

  return res.json({
    success: true,
    data: { orderNumber: order.orderNumber, status: order.status },
  });
});

export default router;
