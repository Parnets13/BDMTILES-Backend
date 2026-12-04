import { Router } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import Razorpay from 'razorpay';
import CustomerWallet from '../../models/CustomerWallet.js';
import WalletTransaction from '../../models/WalletTransaction.js';
import SalesOrder from '../../models/SalesOrder.js';
import { protectCustomer } from '../../middleware/customerAuth.js';
import { getOrCreateWallet, applyWalletTransaction } from '../../services/walletService.js';

const router = Router();
router.use(protectCustomer);

// Lazily initialised Razorpay instance (same pattern as shopPaymentRoutes).
let razorpay;
const getRazorpay = () => {
  if (!razorpay) {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      console.error('[wallet] RAZORPAY keys missing from environment');
      throw Object.assign(new Error('Payment gateway is not configured. Please contact support.'), { status: 503 });
    }
    console.log('[wallet] Razorpay instance created for key:', keyId.slice(0, 12) + '...');
    razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
  }
  return razorpay;
};

// GET /api/v1/shop/wallet — current customer's balance + summary
router.get('/', async (req, res) => {
  try {
    const wallet = await getOrCreateWallet(req.customer._id);
    res.json({
      success: true,
      data: {
        balance: wallet.balance,
        totalEarned: wallet.totalEarned,
        totalRedeemed: wallet.totalRedeemed,
        status: wallet.status,
      },
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

// GET /api/v1/shop/wallet/transactions — paginated transaction history
router.get('/transactions', async (req, res) => {
  try {
    const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, parseInt(req.query.limit, 10) || 20);

    const wallet = await CustomerWallet.findOne({ customer: req.customer._id }).lean();
    if (!wallet) {
      return res.json({ success: true, data: [], pagination: { currentPage: 1, totalPages: 0, totalItems: 0 } });
    }

    const reasonMap = {
      cashback: 'order_cashback',
      referral: 'referral',
      manual_credit: 'top_up',
      manual_debit: 'adjustment',
      redemption: 'order_payment',
      expiry: 'expiry',
      refund: 'refund',
    };

    const [transactions, total] = await Promise.all([
      WalletTransaction.find({ wallet: wallet._id })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      WalletTransaction.countDocuments({ wallet: wallet._id }),
    ]);

    const orderIds = [...new Set(
      transactions
        .map(t => t.referenceOrder)
        .filter(id => id && mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id)),
    )];

    const ordersById = new Map();
    if (orderIds.length > 0) {
      const orders = await SalesOrder.find({ _id: { $in: orderIds } })
        .select('_id orderNumber status')
        .lean();
      for (const o of orders) ordersById.set(String(o._id), o);
    }

    res.json({
      success: true,
      data: transactions.map((t) => {
        const order = t.referenceOrder ? ordersById.get(String(t.referenceOrder)) : null;
        const reason = reasonMap[t.reason] || t.reason;
        return {
          _id: String(t._id),
          id: String(t._id),
          type: t.type,
          amount: t.amount,
          balanceAfter: t.balanceAfter,
          reason,
          description: t.description || '',
          referenceOrder: t.referenceOrder || null,
          orderNumber: order ? order.orderNumber : undefined,
          orderStatus: order ? order.status : undefined,
          status: 'completed',
          date: t.createdAt,
          createdAt: t.createdAt,
        };
      }),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit) || 1,
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/shop/wallet/topup — directly credit BDM Cash to the customer's wallet
// (No payment gateway — trust-based: customer adds money, balance goes up immediately)
router.post('/topup', async (req, res) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      const amount = Number(req.body?.amount);
      if (!Number.isFinite(amount) || amount < 1) {
        throw Object.assign(new Error('Enter a valid amount (min ₹1).'), { status: 422 });
      }
      const note = String(req.body?.note || '').trim();

      // Ensure wallet exists before crediting
      await getOrCreateWallet(req.customer._id, { session });

      result = await applyWalletTransaction({
        customerId: req.customer._id,
        type: 'credit',
        amount,
        reason: 'manual_credit',
        description: note || 'Wallet top-up by customer',
        session,
      });
    });

    res.json({
      success: true,
      message: `₹${result.transaction.amount.toLocaleString('en-IN')} added to your BDM Cash wallet.`,
      data: {
        balance: result.wallet.balance,
        amount: result.transaction.amount,
      },
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  } finally {
    await session.endSession();
  }
});

// POST /api/v1/shop/wallet/topup-request — legacy: customer requests a top-up (kept for reference)
router.post('/topup-request', async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount < 1) {
      return res.status(422).json({ success: false, message: 'Enter a valid amount (min ₹1).' });
    }
    await getOrCreateWallet(req.customer._id);
    res.json({
      success: true,
      message: `Top-up request of ₹${amount} submitted. Our team will credit it after payment verification.`,
      data: { amount },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ─── POST /api/v1/shop/wallet/topup-razorpay/create ───────────────────────────
// Step 1: create a Razorpay order for the wallet top-up amount.
// body: { amount: number }  (in rupees, min ₹1)
router.post('/topup-razorpay/create', async (req, res) => {
  const phone = req.customer?.contactNumber || 'unknown';
  const amount = Number(req.body?.amount);
  console.log(`[wallet] topup-razorpay/create customer=${phone} amount=₹${amount}`);

  if (!Number.isFinite(amount) || amount < 1) {
    return res.status(422).json({ success: false, message: 'Enter a valid amount (min ₹1).' });
  }

  try {
    const amountPaise = Math.round(amount * 100);
    const rzp = getRazorpay();
    const rzpOrder = await rzp.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `wallet_topup_${req.customer._id}_${Date.now()}`,
      notes: {
        customerId: String(req.customer._id),
        customerPhone: phone,
        type: 'wallet_topup',
      },
    });
    console.log(`[wallet] Razorpay order created: ${rzpOrder.id} amount=${amountPaise}p`);

    return res.status(201).json({
      success: true,
      data: {
        razorpayOrderId: rzpOrder.id,
        amount: amountPaise,
        currency: 'INR',
        key: process.env.RAZORPAY_KEY_ID,
        customerName: req.customer.name || '',
        customerPhone: phone,
      },
    });
  } catch (error) {
    console.error(`[wallet] topup-razorpay/create ERROR: ${error.message}`);
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

// ─── POST /api/v1/shop/wallet/topup-razorpay/verify ───────────────────────────
// Step 2: verify Razorpay signature, then credit BDM Cash to the wallet.
// body: { razorpayOrderId, razorpayPaymentId, razorpaySignature, amount }
router.post('/topup-razorpay/verify', async (req, res) => {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature, amount } = req.body || {};
  const phone = req.customer?.contactNumber || 'unknown';
  console.log(`[wallet] topup-razorpay/verify customer=${phone} paymentId=${razorpayPaymentId} amount=₹${amount}`);

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !amount) {
    return res.status(422).json({ success: false, message: 'Missing payment verification fields.' });
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) {
    console.error('[wallet] RAZORPAY_KEY_SECRET missing');
    return res.status(503).json({ success: false, message: 'Payment gateway is not configured.' });
  }

  // HMAC-SHA256 signature verification.
  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  if (expectedSignature !== razorpaySignature) {
    console.error(`[wallet] signature MISMATCH for paymentId=${razorpayPaymentId}`);
    return res.status(400).json({ success: false, message: 'Payment verification failed. Please contact support.' });
  }
  console.log(`[wallet] signature valid — crediting ₹${amount} to customer=${phone}`);

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      await getOrCreateWallet(req.customer._id, { session });
      result = await applyWalletTransaction({
        customerId: req.customer._id,
        type: 'credit',
        amount: Number(amount),
        reason: 'manual_credit',
        description: `Wallet top-up via Razorpay (${razorpayPaymentId})`,
        session,
      });
    });
    console.log(`[wallet] ₹${amount} credited — new balance=₹${result.wallet.balance} paymentId=${razorpayPaymentId}`);

    return res.json({
      success: true,
      message: `₹${Number(amount).toLocaleString('en-IN')} added to your BDM Cash wallet.`,
      data: {
        balance: result.wallet.balance,
        amount: Number(amount),
      },
    });
  } catch (error) {
    console.error(`[wallet] topup-razorpay/verify ERROR: ${error.message}`);
    return res.status(error.status || 500).json({ success: false, message: error.message });
  } finally {
    await session.endSession();
  }
});

export default router;
