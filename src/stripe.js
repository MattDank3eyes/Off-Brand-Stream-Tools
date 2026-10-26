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
async function createCheckoutSession({ fetchImpl = globalThis.fetch, base = STRIPE_API, secretKey, account, appFeePercent = 0, coverFee = false, pendingId, amount, currency, productName, donor, message, gifId, successUrl, cancelUrl, hold = false, require3ds = true, username = '', tippedAt = new Date() }) {
  const ts = new Date(tippedAt).toISOString();
  const metadata = { pending_tip_id: pendingId, donor: String(donor).slice(0, 500), message: String(message || '').slice(0, 500), gif_id: gifId || '', streamer: String(username).slice(0, 100), tipped_at: ts };
  // Dispute evidence on the PaymentIntent itself (what the streamer sees in their Stripe Dashboard):
  // who tipped, the message, the tip page, when, and that it was a voluntary non-refundable gift.
  const description = `Voluntary non-refundable tip to ${String(username).slice(0, 40)} from "${String(donor).slice(0, 40)}" at ${ts}${message ? `: ${String(message).slice(0, 300)}` : ''}`.slice(0, 1000);
  // Platform service fee (Connect direct charges only): round(pct of the TIP amount). coverFee = the tipper adds it on top,
  // so the streamer receives the full tip (before Stripe's own processing fee). The alert always shows the tip amount.
  const tipMinor = toMinor(amount, currency);
  const fee = account && appFeePercent > 0 ? Math.round(tipMinor * appFeePercent / 100) : 0;
  const covered = fee > 0 && !!coverFee;
  if (fee > 0) Object.assign(metadata, { tip_amount_minor: String(tipMinor), platform_fee_minor: String(fee), fee_covered: covered ? '1' : '0' });
  const params = {
    mode: 'payment', submit_type: 'donate', client_reference_id: pendingId, success_url: successUrl, cancel_url: cancelUrl,
    line_items: { 0: { quantity: 1, price_data: { currency: String(currency).toLowerCase(), unit_amount: tipMinor + (covered ? fee : 0), product_data: { name: String(productName).slice(0, 200) } } } },
    metadata,
    customer_creation: 'always',   // a Customer with the tipper's email (Checkout always collects the email in payment mode)
    payment_intent_data: { metadata: { ...metadata, tip_terms: 'voluntary gift, non-refundable, agreed on tip page' }, description, statement_descriptor_suffix: 'TIP' },
  };
  // 3D Secure: a successfully authenticated card payment moves fraud-dispute liability to the issuer (where supported)
  if (require3ds) params.payment_method_options = { card: { request_three_d_secure: 'any' } };
  // Connect direct charge: the session lives on the streamer's account (Stripe-Account header). Platform fee only if configured.
  if (fee > 0) params.payment_intent_data.application_fee_amount = fee;
  // Hold-and-approve: card is only authorised now; the streamer captures (approve) or cancels (decline) from the dashboard.
  if (hold) { params.payment_intent_data.capture_method = 'manual'; params.payment_method_types = { 0: 'card' }; }
  let res;
  try {
    res = await fetchImpl(`${base}/v1/checkout/sessions`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': pendingId, ...(account ? { 'Stripe-Account': account } : {}) },
      body: formEncode(params),
    });
  } catch (e) { throw Object.assign(new Error(`Stripe request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`), { status: 502 }); }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw stripeError(res.status, j);
  if (!j || typeof j.url !== 'string' || typeof j.id !== 'string') throw Object.assign(new Error('Stripe session response without url'), { status: 502 });
  return { sessionId: j.id, url: j.url, feeMinor: fee, covered };
}
// Stripe API error -> Error with status / type / code and a human message for the streamer. Key-like strings are
// removed from Stripe's message (it can quote a masked key), so neither logs nor pages ever echo a key.
const scrub = (t) => String(t || '').replace(/\b(sk|rk|pk|whsec)_[A-Za-z0-9_*]+/g, '[key]').slice(0, 300);
function stripeError(status, j) {
  const e = (j && j.error) || {};
  const type = typeof e.type === 'string' ? e.type.slice(0, 60) : '';
  const code = typeof e.code === 'string' ? e.code.slice(0, 60) : '';
  const hint = status === 401 ? 'The secret key is invalid or was revoked: paste a new one in Settings > Payments.'
    : status === 403 ? 'The key is missing a permission: a restricted key needs "Checkout Sessions: Write".' : '';
  return Object.assign(new Error(`Stripe API error ${status}${type ? ' ' + type : ''}${code ? ' ' + code : ''}`), { status, stripe: { status, type, code, message: scrub(e.message), hint } });
}
// "Test Stripe connection": harmless read of the exact permission tips need (Checkout Sessions; Write includes Read)
async function testStripeKey({ fetchImpl = globalThis.fetch, base = STRIPE_API, secretKey }) {
  let res;
  try { res = await fetchImpl(`${base}/v1/checkout/sessions?limit=1`, { headers: { Authorization: `Bearer ${secretKey}` }, redirect: 'manual', signal: AbortSignal.timeout(10000) }); } catch (e) { throw Object.assign(new Error(`Stripe request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`), { status: 502, stripe: { status: 0, message: 'Stripe is not reachable right now.' } }); }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw stripeError(res.status, j);
  return { livemode: !!(j && j.livemode) };
}
module.exports.createCheckoutSession = createCheckoutSession;
module.exports.testStripeKey = testStripeKey;
module.exports.stripeError = stripeError;
module.exports.formEncode = formEncode;
module.exports.toMinor = toMinor;

// ---- Stripe Connect OAuth (Standard accounts): docs.stripe.com/connect/oauth-reference ----
const CONNECT_BASE = 'https://connect.stripe.com';
function connectAuthorizeUrl({ clientId, state, redirectUri, base = CONNECT_BASE }) {
  const u = new URL('/oauth/authorize', base);
  u.search = new URLSearchParams({ response_type: 'code', client_id: clientId, scope: 'read_write', state, redirect_uri: redirectUri }).toString();
  return u.toString();
}
async function connectPost(path, { fetchImpl = globalThis.fetch, base = CONNECT_BASE, platformKey, form }) {
  let res;
  try {
    res = await fetchImpl(`${base}${path}`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${platformKey}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: formEncode(form) });
  } catch (e) { throw Object.assign(new Error(`Stripe request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`), { status: 502 }); }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {   // OAuth errors: { error, error_description }
    const code = j && typeof j.error === 'string' ? j.error.slice(0, 60) : '';
    throw Object.assign(new Error(`Stripe Connect error ${res.status}${code ? ' ' + code : ''}`), { status: res.status, stripe: { status: res.status, code, message: scrub(j && j.error_description) } });
  }
  return j || {};
}
// code -> { account: 'acct_...', livemode }. The returned access/refresh tokens are not kept: direct charges use the platform key.
async function connectExchangeCode(opts) {
  const j = await connectPost('/oauth/token', { ...opts, form: { grant_type: 'authorization_code', code: opts.code } });
  if (typeof j.stripe_user_id !== 'string' || !/^acct_[A-Za-z0-9]{6,64}$/.test(j.stripe_user_id)) throw Object.assign(new Error('Stripe Connect: no account id in response'), { status: 502 });
  return { account: j.stripe_user_id, livemode: !!j.livemode };
}
const connectDeauthorize = (opts) => connectPost('/oauth/deauthorize', { ...opts, form: { client_id: opts.clientId, stripe_user_id: opts.account } });
Object.assign(module.exports, { connectAuthorizeUrl, connectExchangeCode, connectDeauthorize, CONNECT_BASE });

// ---- hold-and-approve: capture or cancel an authorised (capture_method=manual) PaymentIntent ----
async function paymentIntentAction({ fetchImpl = globalThis.fetch, base = STRIPE_API, secretKey, account, pi, action }) {
  if (!/^pi_[A-Za-z0-9_]{6,80}$/.test(String(pi)) || !['capture', 'cancel'].includes(action)) throw Object.assign(new Error('bad payment intent'), { status: 400 });
  let res;
  try {
    res = await fetchImpl(`${base}/v1/payment_intents/${pi}/${action}`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': `${action}-${pi}`, ...(account ? { 'Stripe-Account': account } : {}) }, body: '' });
  } catch (e) { throw Object.assign(new Error(`Stripe request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`), { status: 502 }); }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw stripeError(res.status, j);
  return { status: j && j.status, amount: j && (j.amount_received || j.amount), currency: j && j.currency };
}
module.exports.paymentIntentAction = paymentIntentAction;

// ---- generic platform API call (Account Links flow, webhook endpoint setup). Never logs keys/secrets.
async function stripeApi({ fetchImpl = globalThis.fetch, base = STRIPE_API, secretKey, method = 'POST', path, form, account }) {
  const headers = { Authorization: `Bearer ${secretKey}` };
  if (account) headers['Stripe-Account'] = account;
  let body;
  if (form && method !== 'GET') { headers['content-type'] = 'application/x-www-form-urlencoded'; body = formEncode(form); }
  let res;
  try { res = await fetchImpl(`${base}${path}`, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(15000) }); } catch (e) { throw Object.assign(new Error(`Stripe request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`), { status: 502, stripe: { status: 0, message: 'Stripe is not reachable right now.' } }); }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw stripeError(res.status, j);
  return j || {};
}
module.exports.stripeApi = stripeApi;
