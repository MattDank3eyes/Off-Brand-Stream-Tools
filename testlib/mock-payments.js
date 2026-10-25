'use strict';
// Local mock of the PayPal REST API (oauth2 token, Orders v2 create/capture, verify-webhook-signature) and of
// Stripe's POST /v1/checkout/sessions. Fake credentials only; no network. Records every call for assertions.
const http = require('http');

function createMockPayments({ clientId = 'MOCK_CLIENT_ID_123', secret = 'MOCK_SECRET_abcdef123', stripeKey = 'sk_test_MOCKSTRIPEKEY12345', platformKey = 'sk_test_MOCKPLATFORMKEY678', stripeKeys = [] } = {}) {
  const okKeys = new Set([stripeKey, ...stripeKeys]);
  const calls = [];
  const orders = new Map();        // id -> { body, requestId, captured }
  const byRequestId = new Map();
  const tokens = new Set();
  const state = { captureStatus: 'COMPLETED', verifyStatus: null, failOrders: false, n: 0, connectCodes: new Map(), deauthorized: [] };
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const call = { method: req.method, path: req.url, headers: req.headers, raw };
      calls.push(call);
      const bearer = () => tokens.has(String(req.headers.authorization || '').replace(/^Bearer /, ''));
      // ---- PayPal ----
      if (req.method === 'POST' && req.url === '/v1/oauth2/token') {
        const want = 'Basic ' + Buffer.from(`${clientId}:${secret}`).toString('base64');
        if (req.headers.authorization !== want || raw !== 'grant_type=client_credentials') return send(res, 401, { error: 'invalid_client' });
        const t = 'A21AA_mock_token_' + (++state.n); tokens.add(t);
        return send(res, 200, { access_token: t, token_type: 'Bearer', expires_in: 32400, app_id: 'APP-MOCK' });
      }
      if (req.url.startsWith('/v2/') || req.url.startsWith('/v1/notifications')) { if (!bearer()) return send(res, 401, { name: 'AUTHENTICATION_FAILURE' }); }
      if (req.method === 'POST' && req.url === '/v2/checkout/orders') {
        if (state.failOrders) return send(res, 500, { name: 'INTERNAL_SERVER_ERROR' });
        const body = JSON.parse(raw); call.body = body;
        const rid = req.headers['paypal-request-id'];
        let id = rid && byRequestId.get(rid);
        if (!id) { id = 'ORDER' + (++state.n) + 'X'; orders.set(id, { body, requestId: rid, captured: null }); if (rid) byRequestId.set(rid, id); }
        return send(res, 200, { id, status: 'PAYER_ACTION_REQUIRED', payment_source: { paypal: {} }, links: [
          { href: `https://api-m.sandbox.paypal.com/v2/checkout/orders/${id}`, rel: 'self', method: 'GET' },
          { href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}`, rel: 'payer-action', method: 'GET' }] });
      }
      const cap = req.method === 'POST' && /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(req.url);
      if (cap) {
        const o = orders.get(cap[1]);
        if (!o) return send(res, 404, { name: 'RESOURCE_NOT_FOUND' });
        if (!o.captured) o.captured = { id: 'CAP' + (++state.n) + 'Z', status: state.captureStatus };
        const pu = o.body.purchase_units[0];
        return send(res, 201, { id: cap[1], status: o.captured.status === 'COMPLETED' ? 'COMPLETED' : 'APPROVED', purchase_units: [{ reference_id: 'default', payments: { captures: [{
          id: o.captured.id, status: o.captured.status, amount: pu.amount, custom_id: pu.custom_id, final_capture: true }] } }],
        payer: { name: { given_name: 'John', surname: 'Doe' } } });
      }
      if (req.method === 'POST' && req.url === '/v1/notifications/verify-webhook-signature') {
        let b; try { b = JSON.parse(raw); } catch { return send(res, 400, { name: 'INVALID_REQUEST' }); }
        call.body = b;
        const ok = state.verifyStatus || (b.transmission_sig === 'valid-signature' && b.webhook_id === state.webhookId ? 'SUCCESS' : 'FAILURE');
        return send(res, 200, { verification_status: ok });
      }
      // ---- Stripe ----
      const sKey = String(req.headers.authorization || '').replace(/^Bearer /, '');
      const stripeAuthOk = () => (req.headers['stripe-account'] ? sKey === platformKey && [...state.connectCodes.values()].includes(req.headers['stripe-account']) : okKeys.has(sKey));
      // Connect OAuth authorize page: the streamer "approves" at once -> back to redirect_uri with a code for a new account
      if (req.method === 'GET' && req.url.startsWith('/oauth/authorize?')) {
        const q = new URL(req.url, 'http://x').searchParams;
        const code = 'ac_auto' + (++state.n); state.connectCodes.set(code, 'acct_1MockAuto' + state.n);
        const back = new URL(q.get('redirect_uri')); back.searchParams.set('code', code); back.searchParams.set('state', q.get('state') || '');
        res.writeHead(302, { location: back.toString() }); return res.end();
      }
      // Connect OAuth (connect.stripe.com): platform key in Authorization
      if (req.method === 'POST' && (req.url === '/oauth/token' || req.url === '/oauth/deauthorize')) {
        if (sKey !== platformKey) return send(res, 401, { error: 'invalid_client', error_description: 'Invalid API Key provided: sk_test_****' });
        const f = Object.fromEntries(new URLSearchParams(raw)); call.form = f;
        if (req.url === '/oauth/deauthorize') { state.deauthorized.push(f.stripe_user_id); return send(res, 200, { stripe_user_id: f.stripe_user_id }); }
        const acct = f.grant_type === 'authorization_code' && state.connectCodes.get(f.code);
        if (!acct) return send(res, 400, { error: 'invalid_grant', error_description: 'Authorization code does not exist' });
        return send(res, 200, { access_token: 'sk_test_connected_not_kept', livemode: false, refresh_token: 'rt_not_kept', token_type: 'bearer', stripe_publishable_key: 'pk_test_x', stripe_user_id: acct, scope: 'read_write' });
      }
      // Accounts + Account Links + webhook endpoints (platform key only)
      if (req.url === '/v1/accounts' || req.url.startsWith('/v1/accounts/') || req.url === '/v1/account_links' || req.url === '/v1/webhook_endpoints') {
        if (sKey !== platformKey) return send(res, 401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided: sk_test_****' } });
        const f = Object.fromEntries(new URLSearchParams(raw)); call.form = f;
        state.accounts = state.accounts || new Map();
        if (req.method === 'POST' && req.url === '/v1/accounts') {
          const id = 'acct_1MockLink' + (++state.n); state.accounts.set(id, { id, type: f.type, charges_enabled: false, livemode: false });
          state.connectCodes.set('link_' + id, id); return send(res, 200, state.accounts.get(id));
        }
        if (req.method === 'GET') { const a = state.accounts.get(decodeURIComponent(req.url.slice(13))); return a ? send(res, 200, a) : send(res, 404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such account' } }); }
        if (req.url === '/v1/account_links') return send(res, 200, { object: 'account_link', url: `https://connect.stripe.com/setup/s/${f.account}/mock`, expires_at: 0 });
        if (req.url === '/v1/webhook_endpoints') { state.webhookEndpoints = (state.webhookEndpoints || []).concat([f]); return send(res, 200, { id: 'we_mock', object: 'webhook_endpoint', secret: 'whsec_mock_autocreated_secret_1' }); }
      }
      if (req.method === 'GET' && req.url === '/v1/checkout/sessions?limit=1') {
        if (!stripeAuthOk()) return send(res, 401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided: sk_test_****' } });
        return send(res, 200, { object: 'list', data: [], has_more: false, url: '/v1/checkout/sessions', livemode: false });
      }
      if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
        if (!stripeAuthOk()) return send(res, 401, { error: { type: 'invalid_request_error', code: 'api_key_invalid', message: 'Invalid API Key provided: sk_test_****' } });
        call.form = Object.fromEntries(new URLSearchParams(raw));
        const id = 'cs_test_mock' + (++state.n);
        return send(res, 200, { id, object: 'checkout.session', url: `https://checkout.stripe.com/c/pay/${id}`, metadata: {}, payment_status: 'unpaid' });
      }
      const pim = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9_]+)\/(capture|cancel)$/.exec(req.url);
      if (req.method === 'POST' && pim) {
        if (!stripeAuthOk()) return send(res, 401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided: sk_test_****' } });
        return send(res, 200, { id: pim[1], object: 'payment_intent', status: pim[2] === 'capture' ? 'succeeded' : 'canceled', amount: 500, amount_received: pim[2] === 'capture' ? 500 : 0, currency: 'usd' });
      }
      send(res, 404, { name: 'NOT_FOUND' });
    });
  });
  return {
    server, calls, orders, state, clientId, secret, stripeKey, platformKey,
    async listen() { await new Promise((r) => server.listen(0, '127.0.0.1', r)); this.base = `http://127.0.0.1:${server.address().port}`; return this; },
    close: () => new Promise((r) => server.close(r)),
    find: (pred) => calls.filter(pred),
  };
}

// A PAYMENT.CAPTURE.COMPLETED event shaped like PayPal's documented example (developer.paypal.com/api/rest/webhooks/rest/)
function captureEvent({ customId, captureId = 'CAP' + Date.now(), orderId = 'ORDER1X', value = '5.00', currency = 'USD', id, type = 'PAYMENT.CAPTURE.COMPLETED', status = 'COMPLETED' }) {
  return {
    id: id || 'WH-' + Math.random().toString(36).slice(2, 12).toUpperCase(), event_version: '1.0', create_time: new Date().toISOString(),
    resource_type: 'capture', resource_version: '2.0', event_type: type, summary: `Payment completed for ${value} ${currency}`,
    resource: { id: captureId, status, amount: { value, currency_code: currency }, custom_id: customId, final_capture: true,
      supplementary_data: { related_ids: { order_id: orderId } }, create_time: new Date().toISOString() },
  };
}
const ppHeaders = (sig = 'valid-signature') => ({
  'content-type': 'application/json', 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-mock',
  'paypal-transmission-id': 'db49fb10-1343-11ef-ac58-e32457403f67', 'paypal-transmission-sig': sig, 'paypal-transmission-time': new Date().toISOString(),
});
module.exports = { createMockPayments, captureEvent, ppHeaders };
