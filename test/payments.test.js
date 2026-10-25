'use strict';
// Tip page checkout: PayPal Orders v2 (create -> capture -> verified webhook) and Stripe Checkout Sessions,
// against a local mock of both APIs (fake credentials, no network).
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser, overlay, waitFor, sleep, signStripe } = require('../testlib/helpers');
const { createMockPayments, captureEvent, ppHeaders } = require('../testlib/mock-payments');
const { createPayPal } = require('../src/paypal');
const { formEncode, toMinor } = require('../src/stripe');

const STRIPE_WHSEC = 'whsec_test_checkout_1234567890';
async function setup(name = 'alice', { webhookId = 'WH1234567890ABC', gifs = true } = {}) {
  const mock = await createMockPayments().listen();
  const app = await startApp({ paypalBases: { sandbox: mock.base, live: mock.base + '/live-should-not-be-used' }, stripeApiBase: mock.base });
  const A = await newUser(app, name);
  await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5,10',
    ...(gifs ? { gifs_enabled: '1', giphy_key: 'GiphyPublicKey12345' } : {}) });
  mock.state.webhookId = webhookId;
  return { mock, app, A, close: async () => { await app.close(); await mock.close(); } };
}
async function donor(app, username) {
  const c = new Client(app.url);
  const page = await c.get(`/tip/${username}`);
  const csrf = (page.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
  return { c, page, checkout: (form) => c.post(`/tip/${username}/checkout`, { form: { _csrf: csrf, agree: "1", ...form } }) };
}
const ppSettings = (A, mock, extra = {}) => A.settings('/settings/paypal', { action: 'save', client_id: mock.clientId, secret: mock.secret, webhook_id: mock.state.webhookId, mode: 'sandbox', ...extra });
const postPP = (app, token, evt, headers = ppHeaders()) => { const body = JSON.stringify(evt); return fetch(`${app.url}/webhook/paypal/${token}`, { method: 'POST', headers, body }).then(async (r) => ({ status: r.status, json: await r.json(), body })); };

test('paypal client: token cached, order body, payer-action link, capture parsing, raw-body verification', async () => {
  const mock = await createMockPayments().listen();
  try {
    const pp = createPayPal({ bases: { sandbox: mock.base, live: mock.base } });
    mock.state.webhookId = 'WH1234567890ABC';
    const creds = { clientId: mock.clientId, secret: mock.secret, mode: 'sandbox' };
    const o = await pp.createOrder(creds, { pendingId: 'tip_abc', amount: 5, currency: 'USD', description: 'x'.repeat(200), returnUrl: 'https://h/r', cancelUrl: 'https://h/c' });
    assert.match(o.approveUrl, /^https:\/\/www\.sandbox\.paypal\.com\/checkoutnow\?token=/);
    const body = mock.find((c) => c.path === '/v2/checkout/orders')[0].body;
    assert.strictEqual(body.intent, 'CAPTURE');
    assert.deepStrictEqual(body.purchase_units[0].amount, { currency_code: 'USD', value: '5.00' });
    assert.strictEqual(body.purchase_units[0].custom_id, 'tip_abc');
    assert.strictEqual(body.purchase_units[0].description.length, 127);
    assert.deepStrictEqual(body.payment_source.paypal.experience_context, { return_url: 'https://h/r', cancel_url: 'https://h/c', user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING' });
    const c = await pp.captureOrder(creds, o.orderId, 'cap-tip_abc');
    assert.strictEqual(c.status, 'COMPLETED'); assert.strictEqual(c.amount, 5); assert.strictEqual(c.currency, 'USD'); assert.match(c.captureId, /^CAP/);
    assert.strictEqual(mock.find((x) => x.path === '/v1/oauth2/token').length, 1, 'access token reused');
    // verification posts the event bytes verbatim (odd spacing preserved)
    const raw = Buffer.from('{"id":"WH-1",  "event_type" : "PAYMENT.CAPTURE.COMPLETED","resource":{"amount":{"value":"5.00"}}}');
    assert.strictEqual(await pp.verifyWebhook(creds, { headers: ppHeaders(), rawBody: raw, webhookId: 'WH1234567890ABC' }), true);
    const v = mock.find((x) => x.path === '/v1/notifications/verify-webhook-signature').pop();
    assert.ok(v.raw.endsWith(',"webhook_event":' + raw.toString() + '}'), 'raw event spliced verbatim');
    assert.deepStrictEqual(Object.keys(v.body).sort(), ['auth_algo', 'cert_url', 'transmission_id', 'transmission_sig', 'transmission_time', 'webhook_event', 'webhook_id']);
    assert.strictEqual(await pp.verifyWebhook(creds, { headers: ppHeaders('forged'), rawBody: raw, webhookId: 'WH1234567890ABC' }), false);
    await assert.rejects(pp.token({ ...creds, secret: 'wrong-secret-123' }), (e) => e.status === 401 && !e.message.includes('wrong-secret'));
  } finally { await mock.close(); }
});

test('paypal: settings, tip -> order (custom_id = pending tip) -> capture -> verified webhook -> one alert with name/message/GIF', async () => {
  const { mock, app, A, close } = await setup();
  try {
    // settings validation + encryption
    assert.strictEqual((await ppSettings(A, mock, { client_id: 'x' })).status, 400);
    assert.strictEqual((await ppSettings(A, mock, { secret: '' })).status, 400, 'secret required the first time');
    assert.strictEqual((await ppSettings(A, mock, { webhook_id: 'bad id!' })).status, 400);
    assert.strictEqual((await ppSettings(A, mock, { mode: 'prod' })).status, 400);
    assert.strictEqual((await ppSettings(A, mock)).status, 303);
    const row = app.store.getIntegration(A.user.id, 'paypal');
    assert.ok(row.secret_enc.startsWith('v1:') && !row.secret_enc.includes(mock.secret));
    const sp = await A.client.get('/settings');
    assert.ok(!sp.text.includes(mock.secret) && sp.text.includes('\u2022\u2022\u2022\u2022f123'));
    assert.ok(sp.text.includes(`/webhook/paypal/${A.user.webhook_token}`));
    assert.strictEqual((await ppSettings(A, mock, { secret: '' })).status, 303, 'empty secret keeps the stored one');

    const o = await overlay(app, A.user.overlay_token);
    const D = await donor(app, 'alice');
    assert.ok(D.page.text.includes('value="paypal"') && D.page.text.includes('data-giphy-picker') && D.page.text.includes('GiphyPublicKey12345'));
    assert.match(D.page.text, /data-amount="3"/);
    const r = await D.checkout({ provider: 'paypal', amount: '7.50', donor: 'Dave', message: 'Love the stream', gif_id: 'abc123XYZ' });
    assert.strictEqual(r.status, 303);
    assert.match(r.location, /^https:\/\/www\.sandbox\.paypal\.com\/checkoutnow\?token=ORDER/);
    const orderCall = mock.find((c) => c.path === '/v2/checkout/orders').pop();
    const pid = orderCall.body.purchase_units[0].custom_id;
    assert.match(pid, /^tip_/);
    assert.strictEqual(orderCall.headers['paypal-request-id'], pid, 'idempotent create');
    assert.strictEqual(orderCall.body.purchase_units[0].amount.value, '7.50');
    assert.ok(orderCall.body.payment_source.paypal.experience_context.return_url.endsWith(`/tip/alice/paypal/return?tip=${pid}`));
    const pending = app.store.getPendingTip(A.user.id, pid);
    assert.strictEqual(pending.donor, 'Dave'); assert.strictEqual(pending.gif_id, 'abc123XYZ'); assert.strictEqual(pending.status, 'created');

    // donor returns -> capture; webhook id configured -> no alert from the capture path
    const ret = await D.c.get(`/tip/alice/paypal/return?tip=${pid}&token=IGNORED&PayerID=X`);
    assert.strictEqual(ret.status, 200); assert.match(ret.text, /Thank you/);
    const capCall = mock.find((c) => /\/capture$/.test(c.path)).pop();
    assert.strictEqual(capCall.path, `/v2/checkout/orders/${pending.order_id}/capture`, 'captures the stored order id, not the query token');
    assert.strictEqual(capCall.headers['paypal-request-id'], `cap-${pid}`);
    assert.strictEqual(app.store.getPendingTip(A.user.id, pid).status, 'captured');
    await sleep(100); assert.strictEqual(o.tips().length, 0);
    assert.strictEqual((await D.c.get(`/tip/alice/paypal/return?tip=${pid}`)).status, 200, 'reload is harmless');
    assert.strictEqual(mock.find((c) => /\/capture$/.test(c.path)).length, 1);

    // webhook
    const captureId = mock.orders.get(pending.order_id).captured.id;
    const evt = captureEvent({ customId: pid, captureId, orderId: pending.order_id, value: '7.50' });
    assert.strictEqual((await postPP(app, A.user.webhook_token, evt, ppHeaders('forged'))).status, 400, 'bad signature');
    const missing = ppHeaders(); delete missing['paypal-transmission-sig'];
    assert.strictEqual((await postPP(app, A.user.webhook_token, evt, missing)).status, 400, 'missing headers');
    assert.strictEqual((await postPP(app, 'z'.repeat(43), evt)).status, 404);
    await sleep(50); assert.strictEqual(o.tips().length, 0);
    const w = await postPP(app, A.user.webhook_token, evt);
    assert.strictEqual(w.status, 200); assert.strictEqual(w.json.ok, true);
    const vcall = mock.find((c) => c.path === '/v1/notifications/verify-webhook-signature').pop();
    assert.strictEqual(vcall.body.webhook_id, 'WH1234567890ABC');
    assert.ok(vcall.raw.endsWith(',"webhook_event":' + w.body + '}'));
    await waitFor(() => o.tips().length === 1, 2000, 'paypal alert');
    const tip = o.tips()[0];
    assert.deepStrictEqual([tip.source, tip.donor, tip.amount, tip.currency, tip.message, tip.gif_id, tip.event_type], ['paypal', 'Dave', 7.5, 'USD', 'Love the stream', 'abc123XYZ', 'tip']);
    // duplicates: same event, and a new event id for the same capture
    assert.strictEqual((await postPP(app, A.user.webhook_token, evt)).json.duplicate, true);
    assert.strictEqual((await postPP(app, A.user.webhook_token, { ...evt, id: 'WH-OTHER' })).json.duplicate, true);
    assert.strictEqual((await postPP(app, A.user.webhook_token, captureEvent({ customId: pid, type: 'PAYMENT.CAPTURE.REFUNDED' }))).json.ignored, 'event type');
    assert.strictEqual((await postPP(app, A.user.webhook_token, captureEvent({ customId: 'tip_doesnotexist000000000000' }))).json.ignored, 'no matching tip');
    await sleep(100); assert.strictEqual(o.tips().length, 1, 'exactly one alert');
    assert.strictEqual(app.store.getPendingTip(A.user.id, pid).status, 'alerted');
    // counted in statistics
    const st = (await A.client.get('/api/stats')).json();
    assert.deepStrictEqual(st.periods.all.bySource.paypal, { count: 1, totals: { USD: 7.5 } });
    // secrets never logged
    const logs = app.logger.lines.join('\n');
    for (const s of [mock.secret, 'GiphyPublicKey12345', A.user.webhook_token]) assert.ok(!logs.includes(s), 'secret in logs');
    o.ws.close();
  } finally { await close(); }
});

test('paypal: without webhook id the capture response raises the alert (once); failures and isolation', async () => {
  const { mock, app, A, close } = await setup('alice', { webhookId: '' });
  try {
    await ppSettings(A, mock, { webhook_id: '' });
    const B = await newUser(app, 'bob');
    const o = await overlay(app, A.user.overlay_token);
    const D = await donor(app, 'alice');
    const r = await D.checkout({ provider: 'paypal', amount: '3', donor: '', message: 'hi', gif_id: '' });
    const pid = new URL(mock.find((c) => c.path === '/v2/checkout/orders').pop().body.payment_source.paypal.experience_context.return_url).searchParams.get('tip');
    assert.strictEqual(r.status, 303);
    await Promise.all([D.c.get(`/tip/alice/paypal/return?tip=${pid}`), D.c.get(`/tip/alice/paypal/return?tip=${pid}`)]);
    await waitFor(() => o.tips().length === 1, 2000, 'alert from capture');
    assert.strictEqual(o.tips()[0].donor, 'Anonymous');
    await D.c.get(`/tip/alice/paypal/return?tip=${pid}`);
    await sleep(100); assert.strictEqual(o.tips().length, 1);
    // webhook endpoint refuses without a webhook id
    assert.strictEqual((await postPP(app, A.user.webhook_token, captureEvent({ customId: pid }))).status, 503);
    // another user's return URL cannot use A's pending tip
    await B.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '' });
    assert.strictEqual((await new Client(app.url).get(`/tip/bob/paypal/return?tip=${pid}`)).status, 404);
    // PayPal down -> 502 page, nothing pending left as created
    mock.state.failOrders = true;
    const f = await D.checkout({ provider: 'paypal', amount: '4', donor: 'X', message: '' });
    assert.strictEqual(f.status, 502); assert.match(f.text, /not reachable/);
    // capture declined
    mock.state.failOrders = false; mock.state.captureStatus = 'DECLINED';
    await D.checkout({ provider: 'paypal', amount: '4', donor: 'X', message: '' });
    const pid2 = new URL(mock.find((c) => c.path === '/v2/checkout/orders').pop().body.payment_source.paypal.experience_context.return_url).searchParams.get('tip');
    assert.strictEqual((await D.c.get(`/tip/alice/paypal/return?tip=${pid2}`)).status, 400);
    assert.strictEqual(app.store.getPendingTip(A.user.id, pid2).status, 'failed');
    o.ws.close();
  } finally { await close(); }
});

test('tip form: validation, CSRF, honeypot, GIF only when enabled, rate limit', async () => {
  const { mock, app, A, close } = await setup('alice', { gifs: false });
  try {
    await ppSettings(A, mock);
    const D = await donor(app, 'alice');
    const ok = { provider: 'paypal', amount: '5', donor: 'Eve', message: 'hey' };
    assert.ok(!D.page.text.includes('data-giphy-picker'), 'no GIF picker when disabled');
    for (const [k, v] of [['amount', '0.5'], ['amount', '501'], ['amount', '5.123'], ['amount', 'abc'], ['provider', 'venmo'], ['provider', 'stripe'], ['message', 'x'.repeat(301)]]) {
      assert.strictEqual((await D.checkout({ ...ok, [k]: v })).status, 400, `${k}=${v}`);
    }
    assert.strictEqual((await D.checkout({ ...ok, website: 'http://spam' })).status, 400, 'honeypot');
    assert.strictEqual((await D.c.post('/tip/alice/checkout', { form: ok })).status, 403, 'CSRF required');
    assert.strictEqual((await D.c.post('/tip/alice/checkout', { form: ok, headers: { origin: 'https://evil.example' } })).status, 403);
    const before = mock.find((c) => c.path === '/v2/checkout/orders').length;
    assert.strictEqual(before, 0, 'nothing sent to PayPal for invalid forms');
    const r = await D.checkout({ ...ok, gif_id: 'abc123', donor: 'E\u202eve\u0000' });
    assert.strictEqual(r.status, 303);
    const pid = mock.find((c) => c.path === '/v2/checkout/orders').pop().body.purchase_units[0].custom_id;
    const p = app.store.getPendingTip(A.user.id, pid);
    assert.strictEqual(p.gif_id, '', 'GIF dropped when the streamer disabled GIFs');
    assert.strictEqual(p.donor, 'E ve', 'control / bidi characters stripped');
    let last;
    for (let i = 0; i < 12; i++) last = await D.checkout(ok);
    assert.strictEqual(last.status, 429, 'per-IP checkout limit');
  } finally { await close(); }
});

test('stripe checkout: key validation, session with metadata, webhook attaches pending name/message/GIF', async () => {
  const { mock, app, A, close } = await setup();
  try {
    assert.strictEqual((await A.settings('/settings/stripe-checkout', { stripe_link: 'https://evil.example/pay', secret_key: '' })).status, 400);
    assert.strictEqual((await A.settings('/settings/stripe-checkout', { stripe_link: '', secret_key: 'pk_test_123456789012' })).status, 400, 'publishable key refused');
    assert.strictEqual((await A.settings('/settings/stripe-checkout', { stripe_link: 'https://buy.stripe.com/test_x', secret_key: mock.stripeKey })).status, 303);
    assert.ok(!app.store.getIntegration(A.user.id, 'stripe_key').secret_enc.includes(mock.stripeKey));
    assert.ok(!(await A.client.get('/settings/profile')).text.includes(mock.stripeKey));
    await A.settings('/settings/stripe', { action: 'save', secret: STRIPE_WHSEC });
    const o = await overlay(app, A.user.overlay_token);
    const D = await donor(app, 'alice');
    assert.ok(D.page.text.includes('value="stripe"') && D.page.text.includes('buy.stripe.com/test_x'));
    const r = await D.checkout({ provider: 'stripe', amount: '5', donor: 'Frank', message: 'GG', gif_id: 's:Sticker42' });
    assert.strictEqual(r.status, 303);
    assert.match(r.location, /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_mock/);
    const call = mock.find((c) => c.path === '/v1/checkout/sessions').pop();
    const f = call.form; const pid = f['metadata[pending_tip_id]'];
    assert.match(pid, /^tip_/);
    assert.strictEqual(call.headers['idempotency-key'], pid);
    assert.deepStrictEqual([f.mode, f.client_reference_id, f['line_items[0][quantity]'], f['line_items[0][price_data][currency]'], f['line_items[0][price_data][unit_amount]'], f['metadata[donor]'], f['metadata[message]'], f['metadata[gif_id]'], f['payment_intent_data[metadata][pending_tip_id]'], f.submit_type],
      ['payment', pid, '1', 'usd', '500', 'Frank', 'GG', 's:Sticker42', pid, 'donate']);
    assert.ok(f.success_url.endsWith('/tip/alice?thanks=stripe') && f.cancel_url.endsWith('/tip/alice?cancelled=1'));
    // webhook: no custom fields at all; name/message/GIF come from the pending tip
    const evt = { id: 'evt_checkout_1', type: 'checkout.session.completed', data: { object: { id: call.form && 'cs_test_mockX', object: 'checkout.session', amount_total: 500, currency: 'usd', payment_status: 'paid', client_reference_id: pid, metadata: { pending_tip_id: pid }, custom_fields: [] } } };
    const body = JSON.stringify(evt);
    const w = await fetch(`${app.url}/webhook/stripe/${A.user.webhook_token}`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, STRIPE_WHSEC) }, body });
    assert.strictEqual(w.status, 200);
    await waitFor(() => o.tips().length === 1, 2000, 'stripe alert');
    const t = o.tips()[0];
    assert.deepStrictEqual([t.source, t.donor, t.message, t.gif_id, t.amount, t.currency], ['stripe', 'Frank', 'GG', 's:Sticker42', 5, 'USD']);
    const again = await fetch(`${app.url}/webhook/stripe/${A.user.webhook_token}`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, STRIPE_WHSEC) }, body });
    assert.strictEqual((await again.json()).duplicate, true);
    await sleep(100); assert.strictEqual(o.tips().length, 1);
    // thanks flash
    assert.match((await D.c.get('/tip/alice?thanks=stripe')).text, /Thank you/);
    // wrong key at Stripe -> 502 page
    await A.settings('/settings/stripe-checkout', { stripe_link: '', secret_key: 'sk_test_WRONGKEY0000000' });
    const bad = await D.checkout({ provider: 'stripe', amount: '5', donor: 'X', message: '' });
    assert.strictEqual(bad.status, 502);
    assert.ok(!app.logger.lines.join('\n').includes('sk_test_WRONGKEY0000000'));
    o.ws.close();
  } finally { await close(); }
});

test('stripe helpers: form encoding and minor units', () => {
  assert.strictEqual(formEncode({ a: 1, m: { 'k': 'v w' }, l: { 0: { x: 'y' } } }), 'a=1&m%5Bk%5D=v%20w&l%5B0%5D%5Bx%5D=y');
  assert.strictEqual(toMinor(7.5, 'USD'), 750); assert.strictEqual(toMinor(500, 'jpy'), 500); assert.strictEqual(toMinor(0.29, 'usd'), 29);
});
