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
