// Bank of Maldives "BML Connect" payment gateway client (v2 API).
//
// Flow: create a transaction -> send the customer to the returned `url` (BML's
// hosted card page, so card numbers never touch this server) -> BML calls our
// webhook and sends the customer back to `redirectUrl`. The authoritative answer
// is always a fresh GET of the transaction, never the webhook body or the redirect.
//
// Config (env): BML_API_KEY (secret key from the BML merchant dashboard),
// BML_ENV = "production" to go live (anything else uses the UAT sandbox),
// BML_CURRENCY (default MVR), BML_BASE_URL (override, used by tests).
// Amounts on the wire are integer laari (MVR 1.00 = 100).
const crypto = require('crypto');

const UAT_BASE = 'https://api.uat.merchants.bankofmaldives.com.mv/public';
const PROD_BASE = 'https://api.merchants.bankofmaldives.com.mv/public';

const apiKey = () => String(process.env.BML_API_KEY || '').trim();
const isConfigured = () => Boolean(apiKey());
const currency = () => (process.env.BML_CURRENCY || 'MVR').trim().toUpperCase();
const base = () => (process.env.BML_BASE_URL || (process.env.BML_ENV === 'production' ? PROD_BASE : UAT_BASE)).replace(/\/+$/, '');
const toLaari = (amount) => Math.round(Number(amount) * 100);

async function request(method, path, body) {
  let res;
  try {
    res = await fetch(base() + path, {
      method,
      headers: { Authorization: apiKey(), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    const e = new Error('Could not reach the card payment service. Please try again.');
    e.cause = err;
    throw e;
  }
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const e = new Error((data && data.message) || `Card payment service returned ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

// payload: { amount (MVR, decimal), localId, customerReference, redirectUrl, webhook }
async function createTransaction({ amount, localId, customerReference, redirectUrl, webhook }) {
  return request('POST', '/v2/transactions', {
    amount: toLaari(amount),
    currency: currency(),
    localId: String(localId),
    customerReference: String(customerReference || '').slice(0, 80),
    redirectUrl,
    webhook,
  });
}

const getTransaction = (id) => request('GET', `/v2/transactions/${encodeURIComponent(id)}`);

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// BML signs each webhook as sha256(nonce + timestamp + apiKey) in the
// X-Signature header, with the nonce and timestamp in sibling headers.
function webhookSignatureOk(headers) {
  const key = apiKey();
  const nonce = headers['x-signature-nonce'];
  const timestamp = headers['x-signature-timestamp'];
  const signature = headers['x-signature'];
  if (!key || !nonce || !timestamp || !signature) return false;
  const expected = crypto.createHash('sha256').update(`${nonce}${timestamp}${key}`).digest('hex');
  return safeEqual(expected, String(signature).toLowerCase());
}

module.exports = { isConfigured, currency, toLaari, createTransaction, getTransaction, webhookSignatureOk };
