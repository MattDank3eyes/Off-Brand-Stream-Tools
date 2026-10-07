'use strict';
// Stripe helpers (no `stripe` npm package). Moved unchanged from the single-user server.js:
// manual Stripe-Signature verification + Checkout Session -> tip event conversion.
const crypto = require('crypto');
const STRIPE_TOLERANCE_SEC = 300;    // 5 minutes, same default as Stripe's libraries

// Manual Stripe-Signature check: header "t=<unix>,v1=<hex>[,v1=<hex>...][,v0=...]";
// signed payload = `${t}.${rawBody}`, HMAC-SHA256 keyed with the whsec_ secret. Only v1 is used.
function verifyStripeSignature(rawBody, header, secret, now = Date.now()) {
  if (typeof header !== 'string' || !header) return false;
  let t = null; const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v; else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d+$/.test(t) || sigs.length === 0) return false;
  if (Math.abs(now / 1000 - Number(t)) > STRIPE_TOLERANCE_SEC) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(t + '.', 'utf8'), rawBody])).digest();
  let ok = false;
  for (const sig of sigs) {
    if (!/^[0-9a-f]{64}$/i.test(sig)) continue;
    if (crypto.timingSafeEqual(expected, Buffer.from(sig, 'hex'))) ok = true; // no early exit
  }
  return ok;
}
// Minor-unit exponent. Lists are my recollection of Stripe's currency docs (the page renders them
// client-side, so they could not be fetched): treat as unconfirmed. ISK/UGX are 2-decimal in the API.
const ZERO_DECIMAL = new Set('bif clp djf gnf jpy kmf krw mga pyg rwf vnd vuv xaf xof xpf'.split(' '));
const THREE_DECIMAL = new Set('bhd jod kwd omr tnd'.split(' '));
function minorToMajor(amountMinor, currency) {
  const c = String(currency || '').toLowerCase();
  const div = ZERO_DECIMAL.has(c) ? 1 : THREE_DECIMAL.has(c) ? 1000 : 100;
  return amountMinor / div;
}
function customFieldValue(session, key) {
  const fields = Array.isArray(session.custom_fields) ? session.custom_fields : [];
  // Match by key; fall back to label (Dashboard-created links may auto-generate keys: unconfirmed).
  const f = fields.find((x) => x && x.key === key) ||
    fields.find((x) => x && x.label && typeof x.label.custom === 'string' && x.label.custom.trim().toLowerCase() === key);
  if (!f) return '';
  if (f.text && typeof f.text.value === 'string') return f.text.value;
  return '';
}
function stripeSessionToEvent(session) {
  const donor = customFieldValue(session, 'name').trim() ||
    (session.customer_details && typeof session.customer_details.name === 'string' ? session.customer_details.name.trim() : '') ||
    'Anonymous';
  return {
    platform: 'any', source: 'stripe', donor,
    amount: minorToMajor(session.amount_total, session.currency),
    currency: session.currency,
    message: customFieldValue(session, 'message'),
  };
}
module.exports = { verifyStripeSignature, minorToMajor, stripeSessionToEvent, STRIPE_TOLERANCE_SEC };

// ---- Stripe Checkout Session (optional; only when the user stored a secret/restricted key) ----
// POST /v1/checkout/sessions, form-encoded, Bearer auth, Idempotency-Key = pending tip id.
// metadata: max 50 keys, key <= 40 chars, value <= 500 chars (docs.stripe.com/api/metadata).
const STRIPE_API = 'https://api.stripe.com';
function formEncode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join('&');
}
const toMinor = (amount, currency) => {
  const c = String(currency).toLowerCase();
  return Math.round(amount * (ZERO_DECIMAL.has(c) ? 1 : THREE_DECIMAL.has(c) ? 1000 : 100));
};
async function createCheckoutSession({ fetchImpl = globalThis.fetch, base = STRIPE_API, secretKey, pendingId, amount, currency, productName, donor, message, gifId, successUrl, cancelUrl }) {
  const metadata = { pending_tip_id: pendingId, donor: String(donor).slice(0, 500), message: String(message || '').slice(0, 500), gif_id: gifId || '' };
  const params = {
    mode: 'payment', submit_type: 'donate', client_reference_id: pendingId, success_url: successUrl, cancel_url: cancelUrl,
    line_items: { 0: { quantity: 1, price_data: { currency: String(currency).toLowerCase(), unit_amount: toMinor(amount, currency), product_data: { name: String(productName).slice(0, 200) } } } },
    metadata,
    payment_intent_data: { metadata: { pending_tip_id: pendingId } },
  };
  let res;
  try {
    res = await fetchImpl(`${base}/v1/checkout/sessions`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': pendingId },
      body: formEncode(params),
    });
  } catch (e) { throw Object.assign(new Error(`Stripe request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`), { status: 502 }); }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const type = j && j.error && typeof j.error.type === 'string' ? j.error.type.slice(0, 60) : '';
    throw Object.assign(new Error(`Stripe API error ${res.status}${type ? ' ' + type : ''}`), { status: res.status });
  }
  if (!j || typeof j.url !== 'string' || typeof j.id !== 'string') throw Object.assign(new Error('Stripe session response without url'), { status: 502 });
  return { sessionId: j.id, url: j.url };
}
module.exports.createCheckoutSession = createCheckoutSession;
module.exports.formEncode = formEncode;
module.exports.toMinor = toMinor;
