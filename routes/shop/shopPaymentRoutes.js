/**
 * Razorpay payment routes for the online storefront.
 *
 * Flow:
 *  1. POST /shop/payment/create-order
 *  2. POST /shop/payment/verify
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

let razorpay;
const getRazorpay = () => {
  if (!razorpay) {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      console.error('[payment] RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET missing from environment');
      throw Object.assign(new Error('Payment gateway is not configured. Please contact support.'), { status: 503 });
    }
    console.log('[payment] Razorpay instance created for key:', keyId.slice(0, 12) + '...');
    razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
  }
  return razorpay;
};

const ONLINE_RESERVATION_TTL_HOURS = Number(process.env.ONLINE_RESERVATION_TTL_HOURS || 48);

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
    console.log(`[payment] stock check — ${need.productName}: need=${need.quantity} available=${available}`);
    if (need.quantity - available > QUANTITY_TOLERANCE) {
      shortfalls.push({ productName: need.productName, requested: need.quantity, available: Math.max(0, available) });
    }
  }
  if (shortfalls.length) {
    console.warn('[payment] stock shortfalls:', shortfalls);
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
router.post('/create-order', async (req, res) => {
  const phone = req.customer?.contactNumber || 'unknown';
  console.log(`[payment] create-order — customer=${phone} items=${JSON.stringify(req.body?.items)}`);

  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (rawItems.length === 0) {
    console.warn('[payment] create-order rejected — empty cart');
    return res.status(422).json({ success: false, message: 'Your cart is empty.' });
  }
  const deliveryAddress = String(req.body?.deliveryAddress || req.customer.deliveryAddress || '').trim();
  if (!deliveryAddress) {
    console.warn('[payment] create-order rejected — no delivery address');
    return res.status(422).json({ success: false, message: 'A delivery address is required.' });
  }

  const session = await mongoose.startSession();
  try {
    let order;
    await session.withTransaction(async () => {
      const branchId = await getOnlineBranchId();
      console.log(`[payment] using branch: ${branchId}`);

      const submittedProductIds = rawItems.map((i) => i.productId).filter(mongoose.isValidObjectId);
      const products = await Product.find({ _id: { $in: submittedProductIds }, status: 'active', onlineVisible: true })
        .select('_id').session(session).lean();
      const allowed = new Set(products.map((p) => String(p._id)));
      console.log(`[payment] submitted=${submittedProductIds.length} allowed=${allowed.size}`);

      const items = rawItems.map((i, index) => {
        if (!mongoose.isValidObjectId(i.productId) || !allowed.has(String(i.productId)))
          throw Object.assign(new Error(`Item ${index + 1} is not available online.`), { status: 422 });
        const quantity = Number(i.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0)
          throw Object.assign(new Error(`Item ${index + 1} has an invalid quantity.`), { status: 422 });
        return { product: i.productId, quantity, unit: 'Box' };
      });

      console.log('[payment] pricing items...');
      const priced = await deriveOrderPricing({
        branchId, scope: 'walk_in', orderType: 'online', preferredTier: 'mrp',
        pricingDate: new Date(), items, session,
      });
      console.log(`[payment] priced — grandTotal=₹${priced.grandTotal} subtotal=₹${priced.subtotal} items=${priced.items.length}`);

      const orderNumber = await generateBranchNumber(branchId, 'salesOrder', new Date(), { session });
      console.log(`[payment] generated orderNumber: ${orderNumber}`);

      const branchWarehouses = await Warehouse.find({ branch: branchId })
        .sort({ type: 1, createdAt: 1 }).select('_id').session(session).lean();
      if (!branchWarehouses.length)
        throw Object.assign(new Error('Online ordering is temporarily unavailable.'), { status: 503 });

      const fallbackWarehouse = branchWarehouses[0]._id;
      const normalizedIds = priced.items.map((i) =>
        typeof i.product === 'string' && mongoose.isValidObjectId(i.product)
          ? new mongoose.Types.ObjectId(i.product) : i.product,
      );
      const warehouseIds = branchWarehouses.map((w) => w._id);
      const bestBuckets = await Stock.aggregate([
        { $match: { branch: branchId, warehouse: { $in: warehouseIds }, product: { $in: normalizedIds }, availableQty: { $gt: 0 } } },
        { $sort: { availableQty: -1, updatedAt: -1 } },
        { $group: { _id: '$product', warehouse: { $first: '$warehouse' }, shade: { $first: '$shade' }, batch: { $first: '$batch' } } },
      ]).session(session);
      const bucketByProduct = new Map(bestBuckets.map((b) => [String(b._id), { warehouse: b.warehouse, shade: b.shade || '', batch: b.batch || '' }]));
      console.log(`[payment] bucket assignments: ${bucketByProduct.size}/${priced.items.length} products have stock buckets`);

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
      console.log('[payment] stock check passed');

      [order] = await SalesOrder.create([{
        orderNumber, branch: branchId, orderDate: new Date(),
        customerName: (req.body?.name || req.customer.name || '').trim(),
        customerPhone: req.customer.contactNumber, orderType: 'online',
        items: priced.items, subtotal: priced.subtotal, totalDiscount: priced.totalDiscount,
        totalSchemeDiscount: priced.totalSchemeDiscount, totalTax: priced.totalTax,
        freightCharges: priced.freightCharges, loadingCharges: priced.loadingCharges,
        installationCharges: priced.installationCharges, otherCharges: priced.otherCharges,
        roundOff: priced.roundOff, grandTotal: priced.grandTotal, balanceAmount: priced.grandTotal,
        paymentStatus: 'pending', status: 'confirmed', confirmationRequested: true,
        approvalStatus: 'not_required', deliveryAddress,
        remarks: `Online order placed by ${req.customer.contactNumber}.${req.body?.notes ? ` Note: ${String(req.body.notes).trim()}` : ''} [Payment: Razorpay — pending verification]`,
        tallySyncStatus: 'not_synced',
      }], { session });
      console.log(`[payment] SalesOrder created: ${order._id} orderNumber=${orderNumber}`);

      await reserveSalesOrderInventory(order, { session, expiresInHours: ONLINE_RESERVATION_TTL_HOURS });
      console.log(`[payment] inventory reserved for order ${orderNumber}`);

      await Customer.updateOne({ _id: req.customer._id }, { $set: { deliveryAddress, lastPurchaseDate: new Date() } }, { session });
    });

    // Create Razorpay order
    const amountPaise = Math.round(order.grandTotal * 100);
    console.log(`[payment] creating Razorpay order — amount=${amountPaise} paise (₹${order.grandTotal})`);
    const rzp = getRazorpay();
    const rzpOrder = await rzp.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: order.orderNumber,
      notes: { orderNumber: order.orderNumber, customerPhone: req.customer.contactNumber },
    });
    console.log(`[payment] Razorpay order created: ${rzpOrder.id} for BDM order ${order.orderNumber}`);

    await SalesOrder.updateOne({ _id: order._id }, { $set: { razorpayOrderId: rzpOrder.id } });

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
    console.error(`[payment] create-order ERROR — ${error.message}`, error.code || '', error.status || 500);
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
router.post('/verify', async (req, res) => {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature, orderNumber } = req.body || {};
  const phone = req.customer?.contactNumber || 'unknown';
  console.log(`[payment] verify — customer=${phone} orderNumber=${orderNumber} razorpayOrderId=${razorpayOrderId} razorpayPaymentId=${razorpayPaymentId}`);

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !orderNumber) {
    console.warn('[payment] verify rejected — missing fields');
    return res.status(422).json({ success: false, message: 'Missing payment verification fields.' });
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) {
    console.error('[payment] verify — RAZORPAY_KEY_SECRET not set');
    return res.status(503).json({ success: false, message: 'Payment gateway is not configured.' });
  }

  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  if (expectedSignature !== razorpaySignature) {
    console.error(`[payment] verify FAILED — signature mismatch for orderNumber=${orderNumber}`);
    return res.status(400).json({ success: false, message: 'Payment verification failed. Please contact support.' });
  }
  console.log(`[payment] signature valid for ${orderNumber}`);

  const order = await SalesOrder.findOne({
    orderNumber,
    orderType: 'online',
    customerPhone: req.customer.contactNumber,
  });

  if (!order) {
    console.error(`[payment] verify — order not found: ${orderNumber} customer=${phone}`);
    return res.status(404).json({ success: false, message: 'Order not found.' });
  }

  if (order.paymentStatus === 'paid') {
    console.log(`[payment] verify — order ${orderNumber} already marked paid (idempotent)`);
    return res.json({ success: true, data: { orderNumber: order.orderNumber, status: order.status } });
  }

  order.paymentStatus = 'paid';
  order.balanceAmount = 0;
  order.advanceAmount = order.grandTotal;
  order.remarks = `${order.remarks || ''} | Razorpay payment confirmed: ${razorpayPaymentId} (order: ${razorpayOrderId})`.trim();
  await order.save();
  console.log(`[payment] order ${orderNumber} marked PAID — razorpayPaymentId=${razorpayPaymentId}`);

  return res.json({ success: true, data: { orderNumber: order.orderNumber, status: order.status } });
});

export default router;
