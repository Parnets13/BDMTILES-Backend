/**
 * smsGateway.js
 *
 * Central SMS transport via RapidSMS (https://rapidsms.co.in).
 * All credentials are read from environment variables — never hard-coded.
 *
 * Usage:
 *   import { sendSms, sendOtpSms } from '../utils/smsGateway.js';
 *
 *   // Raw send
 *   const result = await sendSms('9902742423', 'Hello from BDM Tiles!');
 *
 *   // OTP helper
 *   const result = await sendOtpSms('9902742423', '482910');
 *
 * Both functions return { success, batchId, msgId, raw, error } and never throw,
 * so callers do not need try/catch.
 *
 * To add a new SMS type (order confirmation, payment receipt, dispatch alert …),
 * add a helper at the bottom that calls sendSms() with the appropriate text.
 *
 * Required env vars (see .env.example):
 *   RAPIDSMS_API_KEY  — API key from the RapidSMS dashboard
 *   RAPIDSMS_SENDER   — approved 6-char DLT sender ID (e.g. BDMTLS)
 *   RAPIDSMS_ROUTE    — TRANS (transactional) or PROMO (promotional)
 *   RAPIDSMS_BASE_URL — gateway endpoint (https://1.rapidsms.co.in/api/push.json)
 */

import https from 'https';

// ── Core transport ────────────────────────────────────────────────────────────

/**
 * @typedef {Object} SmsSendResult
 * @property {boolean}  success
 * @property {string}  [batchId]
 * @property {string}  [msgId]
 * @property {unknown} [raw]
 * @property {string}  [error]
 */

/**
 * Sends a single SMS.
 *
 * @param {string} mobile  - 10-digit mobile number (Indian, no country code)
 * @param {string} message - Plain-text message body
 * @returns {Promise<SmsSendResult>}
 */
export async function sendSms(mobile, message) {
  const apiKey   = process.env.RAPIDSMS_API_KEY;
  const senderId = process.env.RAPIDSMS_SENDER;
  const route    = process.env.RAPIDSMS_ROUTE;
  const baseUrl  = process.env.RAPIDSMS_BASE_URL;

  const missing = ['RAPIDSMS_API_KEY', 'RAPIDSMS_SENDER', 'RAPIDSMS_ROUTE', 'RAPIDSMS_BASE_URL']
    .filter((k) => !process.env[k]);

  if (missing.length) {
    console.error(`[smsGateway] Missing env vars: ${missing.join(', ')}`);
    return { success: false, error: `Missing env vars: ${missing.join(', ')}` };
  }

  // Build the URL manually with encodeURIComponent so spaces become %20 (not +)
  // and commas become %2C — matching exactly what Postman sends.
  const qs = `apikey=${encodeURIComponent(apiKey)}&route=${encodeURIComponent(route)}&sender=${encodeURIComponent(senderId)}&mobileno=${encodeURIComponent(mobile)}&text=${encodeURIComponent(message)}`;
  const finalUrl = `${baseUrl}?${qs}`;

  try {
    console.log(`[smsGateway] Sending OTP SMS to ${mobile}`);
    const body = await get(finalUrl);
    const json = JSON.parse(body);

    // RapidSMS success payload:
    // { "status": "success", "description": { "desc": "...", "batchid": "...",
    //   "batch_dtl": [{ "mobileno": "...", "msgid": "...", "status": "AWAITED-DLR" }] } }
    if (json.status !== 'success') {
      console.error('[smsGateway] Gateway returned non-success:', json);
      return { success: false, error: JSON.stringify(json), raw: json };
    }

    const batchId = json.description?.batchid;
    const msgId   = json.description?.batch_dtl?.[0]?.msgid;
    return { success: true, batchId, msgId, raw: json };
  } catch (err) {
    console.error('[smsGateway] Request failed:', err.message);
    return { success: false, error: err.message };
  }
}

// ── High-level helpers ────────────────────────────────────────────────────────

/**
 * Sends an OTP SMS using the DLT-approved BDMTILES template.
 *
 * @param {string} mobile - 10-digit mobile number
 * @param {string} otp    - OTP string (e.g. '482910')
 * @returns {Promise<SmsSendResult>}
 */
export async function sendOtpSms(mobile, otp) {
  const text = `Dear Customer, your OTP to log in to BDMTILES is ${otp}. Valid for 10 minutes. Do not share it with anyone. BDMTILES`;
  return sendSms(mobile, text);
}

/**
 * Sends a Registration OTP SMS using the DLT-approved registration template.
 *
 * @param {string} mobile - 10-digit mobile number
 * @param {string} otp    - OTP string (e.g. '482910')
 * @returns {Promise<SmsSendResult>}
 */
export async function sendRegistrationOtpSms(mobile, otp) {
  const text = `Dear Customer, your OTP to register with BDMTILES is ${otp}. Valid for 10 minutes. Do not share it with anyone. BDMTILES`;
  return sendSms(mobile, text);
}

// ── Internal HTTP helper ──────────────────────────────────────────────────────

/**
 * Minimal HTTPS GET that returns the response body as a string.
 * Uses the built-in `https` module so there is no extra dependency.
 *
 * @param {string} url
 * @returns {Promise<string>}
 */
function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        }
      });
    }).on('error', reject);
  });
}
