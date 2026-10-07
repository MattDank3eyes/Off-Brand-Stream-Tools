'use strict';
// PayPal REST client (no SDK): OAuth2 client-credentials token, Orders v2 create + capture, and webhook
// verification via POST /v1/notifications/verify-webhook-signature. Each streamer uses their own REST app
// (client id + secret + webhook id). Secrets, tokens and auth headers are never logged or put in errors.
// API shapes checked against developer.paypal.com and PayPal's published OpenAPI specs (see README).
const crypto = require('crypto');

const BASES = { sandbox: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' };
const TIMEOUT_MS = 15000;

class PayPalError extends Error {
  constructor(message, status, name) { super(message); this.status = status; this.ppName = name; }
}

function createPayPal({ fetchImpl = globalThis.fetch, bases = BASES, timeoutMs = TIMEOUT_MS } = {}) {
  const tokens = new Map();   // cache key (mode|client|sha256(secret)) -> { token, exp }
  const base = (mode) => (mode === 'live' ? bases.live : bases.sandbox);
  const cacheKey = (c) => `${c.mode}|${c.clientId}|${crypto.createHash('sha256').update(c.secret).digest('hex')}`;

  async function call(method, url, { headers = {}, body } = {}) {
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new PayPalError(`PayPal request failed (${e.name === 'TimeoutError' ? 'timeout' : 'network error'})`, 502);
    }
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
    if (!res.ok) {
      const name = json && (json.name || json.error) ? String(json.name || json.error).slice(0, 60) : '';
      throw new PayPalError(`PayPal API error ${res.status}${name ? ' ' + name : ''}`, res.status, name);
    }
    if (!json) throw new PayPalError('PayPal returned invalid JSON', 502);
    return json;
  }

  async function token(c) {
    const k = cacheKey(c); const hit = tokens.get(k);
    if (hit && hit.exp > Date.now()) return hit.token;
    const j = await call('POST', `${base(c.mode)}/v1/oauth2/token`, {
      headers: { Authorization: 'Basic ' + Buffer.from(`${c.clientId}:${c.secret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: 'grant_type=client_credentials',
    });
    if (typeof j.access_token !== 'string') throw new PayPalError('PayPal token response without access_token', 502);
    const ttl = Math.max(60, Math.min(Number(j.expires_in) || 300, 8 * 3600)) * 1000;
    tokens.set(k, { token: j.access_token, exp: Date.now() + ttl - 60e3 });
    if (tokens.size > 1000) tokens.delete(tokens.keys().next().value);
    return j.access_token;
  }
  const authed = async (c, extra = {}) => ({ Authorization: `Bearer ${await token(c)}`, 'Content-Type': 'application/json', Accept: 'application/json', ...extra });

  // POST /v2/checkout/orders  -> { orderId, approveUrl }
  async function createOrder(c, { pendingId, amount, currency, description, returnUrl, cancelUrl, brandName }) {
    const body = {
      intent: 'CAPTURE',
      purchase_units: [{
        custom_id: pendingId,                                   // 1-255 chars; echoed on the capture + webhook resource
        description: String(description || 'Tip').slice(0, 127), // >127 chars is truncated by PayPal
        amount: { currency_code: currency, value: amount.toFixed(2) },
      }],
      payment_source: { paypal: { experience_context: {
        return_url: returnUrl, cancel_url: cancelUrl, user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING',
        ...(brandName ? { brand_name: String(brandName).slice(0, 127) } : {}),
      } } },
    };
    const j = await call('POST', `${base(c.mode)}/v2/checkout/orders`, { headers: await authed(c, { 'PayPal-Request-Id': pendingId }), body: JSON.stringify(body) });
    // Don't hard-code one rel: "payer-action" when payment_source is sent, "approve" otherwise (PayPal migration guide).
    const link = (Array.isArray(j.links) ? j.links : []).find((l) => l && (l.rel === 'payer-action' || l.rel === 'approve'));
    if (typeof j.id !== 'string' || !link || typeof link.href !== 'string') throw new PayPalError('PayPal order response without id/approval link', 502);
    return { orderId: j.id, approveUrl: link.href };
  }

  // POST /v2/checkout/orders/{id}/capture -> { status, captureId, amount, currency }
  async function captureOrder(c, orderId, requestId) {
    if (!/^[A-Z0-9]{5,36}$/.test(String(orderId))) throw new PayPalError('bad order id', 400);
    const j = await call('POST', `${base(c.mode)}/v2/checkout/orders/${orderId}/capture`, { headers: await authed(c, { 'PayPal-Request-Id': requestId, Prefer: 'return=representation' }), body: '{}' });
    const pu = Array.isArray(j.purchase_units) ? j.purchase_units[0] : null;
    const cap = pu && pu.payments && Array.isArray(pu.payments.captures) ? pu.payments.captures[0] : null;
    return {
      orderStatus: j.status, status: cap ? cap.status : j.status, captureId: cap ? cap.id : null,
      amount: cap && cap.amount ? Number(cap.amount.value) : null, currency: cap && cap.amount ? cap.amount.currency_code : null,
    };
  }

  // Postback verification. The raw body is spliced in byte-for-byte: PayPal warns that re-serialising the event
  // can fail verification.
  async function verifyWebhook(c, { headers, rawBody, webhookId }) {
    const h = (n) => String(headers[n] || '');
    const meta = {
      auth_algo: h('paypal-auth-algo'), cert_url: h('paypal-cert-url'), transmission_id: h('paypal-transmission-id'),
      transmission_sig: h('paypal-transmission-sig'), transmission_time: h('paypal-transmission-time'), webhook_id: webhookId,
    };
    const head = JSON.stringify(meta);
    const body = head.slice(0, -1) + ',"webhook_event":' + rawBody.toString('utf8') + '}';
    const j = await call('POST', `${base(c.mode)}/v1/notifications/verify-webhook-signature`, { headers: await authed(c), body });
    return j.verification_status === 'SUCCESS';
  }

  return { token, createOrder, captureOrder, verifyWebhook, _tokens: tokens };
}

const REQUIRED_WEBHOOK_HEADERS = ['paypal-auth-algo', 'paypal-cert-url', 'paypal-transmission-id', 'paypal-transmission-sig', 'paypal-transmission-time'];
module.exports = { createPayPal, PayPalError, BASES, REQUIRED_WEBHOOK_HEADERS };
