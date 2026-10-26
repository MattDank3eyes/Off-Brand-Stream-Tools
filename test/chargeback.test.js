'use strict';
// Chargeback protection: 3D Secure on card tips, dispute evidence in PaymentIntent metadata/description,
// statement descriptor suffix, max tip + hold-over-amount in Settings > Payments, refund policy, per-IP checkout limit.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { createMockPayments } = require('../testlib/mock-payments');
const V = require('../src/validate');
const { openStore } = require('../src/store');

async function setup() {
  const mock = await createMockPayments({}).listen();
  const app = await startApp({ stripeApiBase: mock.base, stripeConnectBase: mock.base,
    stripeConnect: { clientId: 'ca_MOCKCLIENT123', platformKey: mock.platformKey, webhookSecret: 'whsec_test_connect_platform_123456', feePercent: 0 } });
  const A = await newUser(app, 'alice');
  await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5,10' });
  const r = await A.settings('/settings/stripe/connect', {});
  const state = new URL(r.location).searchParams.get('state');
  mock.state.connectCodes.set('ac_cb1', 'acct_1AliceMockAcct');
  await A.client.get(`/auth/stripe/callback?code=ac_cb1&state=${encodeURIComponent(state)}`);
  return { mock, app, A, close: async () => { await app.close(); await mock.close(); } };
}
async function donor(app) {
  const c = new Client(app.url);
  const page = await c.get('/tip/alice');
  const csrf = (page.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
  return { c, page, checkout: (form) => c.post('/tip/alice/checkout', { form: { _csrf: csrf, agree: '1', provider: 'stripe', ...form } }) };
}
const lastSession = (mock) => mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();

test('card tips request 3D Secure and carry dispute evidence (email, message, username, timestamp, TIP suffix)', async () => {
  const { mock, app, close } = await setup();
  try {
    const D = await donor(app);
    assert.match(D.page.text, /class="gift-line"[\s\S]*Tips are voluntary gifts and non-refundable[\s\S]*href="\/refund-policy"[\s\S]*class="paybuttons"/);
    const r = await D.checkout({ amount: '7', donor: 'Zed', message: 'gg wp' });
    assert.strictEqual(r.status, 303);
    const f = lastSession(mock).form;
    assert.strictEqual(f['payment_method_options[card][request_three_d_secure]'], 'any');
    assert.strictEqual(f.customer_creation, 'always');
    assert.strictEqual(f['payment_intent_data[statement_descriptor_suffix]'], 'TIP');
    assert.strictEqual(f['payment_intent_data[metadata][message]'], 'gg wp');
    assert.strictEqual(f['payment_intent_data[metadata][donor]'], 'Zed');
    assert.strictEqual(f['payment_intent_data[metadata][streamer]'], 'alice');
    assert.match(f['payment_intent_data[metadata][tipped_at]'], /^\d{4}-\d\d-\d\dT/);
    assert.match(f['payment_intent_data[description]'], /non-refundable tip to alice from "Zed" at \d{4}-.*: gg wp$/);
    assert.strictEqual(f['payment_intent_data[capture_method]'], undefined, 'no hold by default');
  } finally { await close(); }
});

test('settings > payments: max tip, 3DS toggle, hold over amount are saved and enforced server-side', async () => {
  const { mock, app, A, close } = await setup();
  try {
    let s = await A.client.get('/settings');
    assert.match(s.text, /id="chargebacks"/); assert.match(s.text, /disputes and chargebacks/i); assert.match(s.text, /non-refundable gifts/);
    assert.match(s.text, /name="require_3ds" value="1" checked/, '3DS is on by default');
    assert.match(s.text, /name="hold_mode" value="off" checked/, 'hold is off by default');
    // bad input
    let r = await A.settings('/settings/payments/safety', { max_amount: '0.5', hold_mode: 'off' });
    assert.strictEqual(r.status, 400);
    r = await A.settings('/settings/payments/safety', { max_amount: '8', hold_mode: 'off' });
    assert.strictEqual(r.status, 400, 'preset 10 is above the new max'); assert.match(r.text, /preset 10/);
    r = await A.settings('/settings/payments/safety', { max_amount: '100', hold_mode: 'over', hold_over: '' });
    assert.strictEqual(r.status, 400);
    r = await A.settings('/settings/payments/safety', { max_amount: '100', hold_mode: 'over', hold_over: '20' });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/settings?saved=safety#chargebacks');
    s = await A.client.get('/settings');
    assert.match(s.text, /name="max_amount" min="1" max="10000" step="0.01" required value="100"/);
    assert.doesNotMatch(s.text, /name="require_3ds" value="1" checked/);
    assert.match(s.text, /name="hold_mode" value="over" checked/); assert.match(s.text, /name="hold_over"[^>]*value="20"/);
    const D = await donor(app);
    assert.match(D.page.text, /Card tips over 20\.00 USD/);
    assert.strictEqual((await D.checkout({ amount: '150', donor: 'Big' })).status, 400, 'over max is rejected server-side');
    const n = mock.find((c) => c.path === '/v1/checkout/sessions').length;
    await D.checkout({ amount: '5', donor: 'Small' });
    let f = lastSession(mock).form;
    assert.strictEqual(mock.find((c) => c.path === '/v1/checkout/sessions').length, n + 1);
    assert.strictEqual(f['payment_intent_data[capture_method]'], undefined, 'under the hold amount: charged right away');
    assert.strictEqual(f['payment_method_options[card][request_three_d_secure]'], undefined, '3DS off -> Stripe default');
    await D.checkout({ amount: '25', donor: 'Mid' });
    f = lastSession(mock).form;
    assert.strictEqual(f['payment_intent_data[capture_method]'], 'manual', 'over the hold amount: held');
    assert.match(f.success_url, /thanks=held/);
  } finally { await close(); }
});

test('refund policy page and per-IP checkout rate limit', async () => {
  const { app, close } = await setup();
  try {
    const c = new Client(app.url);
    const p = await c.get('/refund-policy');
    assert.strictEqual(p.status, 200);
    assert.match(p.text, /voluntary gifts/); assert.match(p.text, /non-refundable/); assert.match(p.text, /3D Secure/); assert.match(p.text, /Disputes and chargebacks are handled by the streamer/);
    const D = await donor(app);
    const st = [];
    for (let i = 0; i < 11; i++) st.push((await D.checkout({ amount: '5', donor: 'R' + i })).status);
    assert.ok(st.slice(0, 10).every((x) => x === 303), st.join(','));
    assert.strictEqual(st[10], 429);
  } finally { await close(); }
});

test('unit: cardSafety / holdFor defaults, new profiles default to $100 max', () => {
  assert.deepStrictEqual(V.cardSafety({ card_safety: {} }), { require3ds: true, holdOver: 0, holdAll: false, holdMode: 'off' });
  assert.strictEqual(V.holdFor({ card_safety: { hold_over: 50 } }, 50), false);
  assert.strictEqual(V.holdFor({ card_safety: { hold_over: 50 } }, 50.01), true);
  assert.strictEqual(V.holdFor({ hold_tips: 1, card_safety: {} }, 1), true);
  const s = openStore(':memory:');
  s.db.prepare("INSERT INTO users (username, email, password_hash, overlay_token, webhook_token, created_at) VALUES ('nu','nu@x.y','h','o'||hex(randomblob(16)),'w'||hex(randomblob(16)),0)").run();
  const uid = s.db.prepare("SELECT id FROM users WHERE username='nu'").get().id;
  assert.strictEqual(s.getProfile(uid).max_amount, 100);
});
