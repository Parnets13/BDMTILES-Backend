import { Router } from 'express';
import Customer from '../../models/Customer.js';
import { generateCustomerToken } from '../../utils/customerJwt.js';
import { issueOtp, verifyOtp, isValidPhone, normalizePhone } from '../../utils/customerOtp.js';
import { protectCustomer } from '../../middleware/customerAuth.js';

const router = Router();

const publicCustomer = (customer) => ({
  id:              customer._id,
  name:            customer.name,
  phone:           customer.contactNumber,
  whatsappNumber:  customer.whatsappNumber  || '',
  email:           customer.email           || '',
  city:            customer.city            || '',
  state:           customer.state           || '',
  pinCode:         customer.pinCode         || '',
  billingAddress:  customer.billingAddress  || '',
  deliveryAddress: customer.deliveryAddress || '',
  customerType:    customer.customerType    || 'retail',
});

// ── GET /api/v1/shop/auth/check-phone?phone=XXXXXXXXXX ────────────────────────
router.get('/check-phone', async (req, res) => {
  try {
    const phone = normalizePhone(req.query?.phone);
    if (!isValidPhone(phone)) {
      return res.status(422).json({ success: false, message: 'Enter a valid 10-digit mobile number.' });
    }
    const exists = await Customer.exists({ contactNumber: phone, status: 'active' });
    return res.json({ success: true, data: { registered: !!exists } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── POST /api/v1/shop/auth/request-otp  { phone, purpose? } ──────────────────
// purpose: 'login' (default) | 'registration'
router.post('/request-otp', async (req, res) => {
  try {
    const phone   = normalizePhone(req.body?.phone);
    const purpose = ['login', 'registration'].includes(req.body?.purpose)
      ? req.body.purpose
      : 'login';

    if (!isValidPhone(phone)) {
      return res.status(422).json({ success: false, message: 'Enter a valid 10-digit mobile number.' });
    }

    // Guard: don't send a registration OTP to an already-registered number.
    if (purpose === 'registration') {
      const exists = await Customer.exists({ contactNumber: phone, status: 'active' });
      if (exists) {
        return res.status(409).json({
          success: false,
          message: 'This number is already registered. Please sign in instead.',
        });
      }
    }

    // Guard: don't send a login OTP to an unregistered number.
    if (purpose === 'login') {
      const exists = await Customer.exists({ contactNumber: phone, status: 'active' });
      if (!exists) {
        return res.status(404).json({
          success: false,
          message: 'This number is not registered. Please register first.',
        });
      }
    }

    const { devOtp } = await issueOtp(phone, purpose);
    return res.json({
      success: true,
      message: 'OTP sent.',
      data: devOtp ? { devOtp } : {},
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── POST /api/v1/shop/auth/verify-otp  { phone, otp, purpose?, name?, ... } ──
router.post('/verify-otp', async (req, res) => {
  try {
    const phone   = normalizePhone(req.body?.phone);
    const otp     = String(req.body?.otp || '').trim();
    const purpose = ['login', 'registration'].includes(req.body?.purpose)
      ? req.body.purpose
      : 'login';

    if (!isValidPhone(phone)) {
      return res.status(422).json({ success: false, message: 'Enter a valid 10-digit mobile number.' });
    }

    const result = verifyOtp(phone, otp, purpose);
    if (!result.ok) return res.status(401).json({ success: false, message: result.reason });

    let customer = await Customer.findOne({ contactNumber: phone, status: 'active' })
      .sort({ updatedAt: -1 });

    if (!customer) {
      // New customer — only expected on registration purpose
      const validTypes = ['retail', 'builder', 'architect', 'contractor', 'interior_designer', 'other'];
      const customerType = validTypes.includes(req.body?.customerType) ? req.body.customerType : 'retail';
      customer = await Customer.create({
        name:          String(req.body?.name  || '').trim() || `Customer ${phone.slice(-4)}`,
        contactNumber: phone,
        email:         String(req.body?.email || '').trim().toLowerCase() || '',
        city:          String(req.body?.city  || '').trim() || '',
        customerType,
        source:        'online',
        status:        'active',
      });
    } else if (req.body?.name && !customer.name?.trim()) {
      customer.name = String(req.body.name).trim();
      await customer.save();
    }

    const token = generateCustomerToken(customer._id, phone);
    return res.json({
      success:  true,
      message:  purpose === 'registration' ? 'Registered successfully.' : 'Logged in.',
      token,
      data:     { customer: publicCustomer(customer) },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── GET /api/v1/shop/auth/me ──────────────────────────────────────────────────
router.get('/me', protectCustomer, (req, res) => {
  res.json({ success: true, data: { customer: publicCustomer(req.customer) } });
});

// ── PUT /api/v1/shop/auth/profile ─────────────────────────────────────────────
router.put('/profile', protectCustomer, async (req, res) => {
  try {
    const editable = ['name', 'email', 'whatsappNumber', 'city', 'state', 'pinCode', 'billingAddress', 'deliveryAddress', 'customerType'];
    const update = {};
    for (const key of editable) {
      if (req.body?.[key] !== undefined) update[key] = String(req.body[key]).trim();
    }
    const customer = await Customer.findByIdAndUpdate(
      req.customer._id,
      { $set: update },
      { new: true, runValidators: true },
    );
    if (!customer) return res.status(404).json({ success: false, message: 'Account not found.' });
    return res.json({ success: true, message: 'Profile updated.', data: { customer: publicCustomer(customer) } });
  } catch (error) {
    return res.status(error.name === 'ValidationError' ? 422 : 500).json({ success: false, message: error.message });
  }
});

// ── POST /api/v1/shop/auth/logout — stateless (client drops token) ────────────
router.post('/logout', (_req, res) => res.json({ success: true, message: 'Logged out.' }));

export default router;
