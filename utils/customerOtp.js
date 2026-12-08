/**
 * Customer OTP store — login and registration use separate records.
 *
 * Keys in the store are  "<purpose>:<phone>"  so a login OTP and a
 * registration OTP for the same number never collide.
 *
 * In development set CUSTOMER_OTP_FIXED=123456 in .env to skip SMS.
 * In production leave it blank and set RAPIDSMS_API_KEY.
 *
 * Storage is in-memory (Map). Fine for a single instance; swap for Redis
 * if the backend is horizontally scaled.
 */

import { sendOtpSms, sendRegistrationOtpSms } from './smsGateway.js';

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes — matches both DLT templates
const store = new Map(); // "<purpose>:<phone>" -> { otp, expiresAt, attempts }

const VALID_PURPOSES = ['login', 'registration'];

const fixedOtp  = ()        => process.env.CUSTOMER_OTP_FIXED || '';
const randomOtp = ()        => String(Math.floor(100000 + Math.random() * 900000));
const otpKey    = (p, ph)   => `${p}:${ph}`;

export const normalizePhone = (phone) => String(phone || '').replace(/[^\d]/g, '').slice(-10);
export const isValidPhone   = (phone) => /^\d{10}$/.test(normalizePhone(phone));

/**
 * Issue an OTP for the given phone and purpose ('login' | 'registration').
 * Sends via RapidSMS when RAPIDSMS_API_KEY is set; otherwise relies on
 * CUSTOMER_OTP_FIXED for local dev.
 *
 * @throws {Error} when SMS delivery fails in production
 */
export async function issueOtp(phone, purpose = 'login') {
  const key = normalizePhone(phone);

  if (!isValidPhone(key))             throw new Error('Invalid mobile number.');
  if (!VALID_PURPOSES.includes(purpose)) throw new Error('Invalid OTP purpose.');

  const otp    = fixedOtp() || randomOtp();
  const storeKey = otpKey(purpose, key);

  store.set(storeKey, { otp, expiresAt: Date.now() + OTP_TTL_MS, attempts: 0 });

  if (process.env.RAPIDSMS_API_KEY && !fixedOtp()) {
    const send  = purpose === 'registration' ? sendRegistrationOtpSms : sendOtpSms;
    const result = await send(key, otp);
    if (!result.success) {
      store.delete(storeKey);
      console.error(`[customerOtp] ${purpose} SMS failed for ${key}:`, result.error);
      throw new Error('Unable to send OTP. Please try again.');
    }
    console.log(`[customerOtp] ${purpose} OTP sent to ${key}`);
  }

  // Only return devOtp when a fixed OTP is explicitly configured (dev only).
  return { devOtp: fixedOtp() ? otp : undefined };
}

/**
 * Verify an OTP for the given phone and purpose.
 * Returns { ok: true } on success, { ok: false, reason } on failure.
 */
export function verifyOtp(phone, otp, purpose = 'login') {
  const key      = normalizePhone(phone);
  const storeKey = otpKey(purpose, key);
  const record   = store.get(storeKey);

  if (!record) return { ok: false, reason: 'Please request an OTP first.' };

  if (Date.now() > record.expiresAt) {
    store.delete(storeKey);
    return { ok: false, reason: 'OTP expired. Please request a new one.' };
  }

  record.attempts += 1;
  if (record.attempts > 5) {
    store.delete(storeKey);
    return { ok: false, reason: 'Too many attempts. Please request a new OTP.' };
  }

  if (String(otp).trim() !== record.otp) return { ok: false, reason: 'Incorrect OTP.' };

  store.delete(storeKey);
  return { ok: true };
}
