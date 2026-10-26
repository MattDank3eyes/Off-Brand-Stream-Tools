'use strict';
// Stripe for streamers: "Connect with Stripe" (Standard accounts, OAuth, direct charges, one platform webhook routed
// by event.account) and the manual per-user key path. Every streamer uses their OWN Stripe account; mocked Stripe only.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser, overlay, waitFor, sleep, signStripe } = require('../testlib/helpers');
const { createMockPayments } = require('../testlib/mock-payments');

const CONNECT_WHSEC = 'whsec_test_connect_platform_123456';
const A_WHSEC = 'whsec_test_alice_own_account_1234';
const B_KEY = 'rk_test_BOBRESTRICTEDKEY99887';

async function setup({ connect = true, fee = 0 } = {}) {
  const mock = await createMockPayments({ stripeKeys: [B_KEY] }).listen();
  const app = await startApp({ stripeApiBase: mock.base, stripeConnectBase: mock.base,
    stripeConnect: connect ? { clientId: 'ca_MOCKCLIENT123', platformKey: mock.platformKey, webhookSecret: CONNECT_WHSEC, feePercent: fee } : { clientId: '', platformKey: '', webhookSecret: '', feePercent: 0 } });
  const mk = async (name) => {
    const U = await newUser(app, name);
    await U.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5,10' });
    return U;
  };
  return { mock, app, mk, close: async () => { await app.close(); await mock.close(); } };
}
async function donor(app, username) {
  const c = new Client(app.url);
  const page = await c.get(`/tip/${username}`);
  const csrf = (page.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
  return { c, page, checkout: (form) => c.post(`/tip/${username}/checkout`, { form: { _csrf: csrf, agree: "1", ...form } }) };
}
async function connect(app, mock, U, acct) {
  const r = await U.settings('/settings/stripe/connect', {});
  assert.strictEqual(r.status, 303);
  const u = new URL(r.location);
  const state = u.searchParams.get('state');
  const code = 'ac_' + acct.slice(5);
  mock.state.connectCodes.set(code, acct);
  return U.client.get(`/auth/stripe/callback?code=${code}&state=${encodeURIComponent(state)}`);
}
const sessionEvt = (id, form, extra = {}) => ({ id, type: 'checkout.session.completed', ...extra, data: { object: {
  id: 'cs_' + id, object: 'checkout.session', amount_total: Number(form['line_items[0][price_data][unit_amount]']), currency: 'usd', payment_status: 'paid',
  client_reference_id: form.client_reference_id, metadata: { pending_tip_id: form['metadata[pending_tip_id]'] } } } });
const post = (app, path, evt, secret) => { const body = JSON.stringify(evt); return fetch(`${app.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, secret) }, body }); };

test('connect disabled: button shows "coming soon", manual steps open, routes refuse', async () => {
  const { app, mk, close } = await setup({ connect: false });
  try {
    const A = await mk('alice');
    const s = await A.client.get('/settings');
    assert.match(s.text, /Connect with Stripe \(waiting for platform setup\)/);
    assert.match(s.text, /<button type="button" class="stripe-connect" disabled>/);
    assert.match(s.text, /<details class="adv pay-manual" open>/, 'manual setup is the open path when Connect is off');
    assert.strictEqual((await A.settings('/settings/stripe/connect', {})).status, 400);
    assert.strictEqual((await post(app, '/webhook/stripe-connect', { id: 'evt_x', account: 'acct_x' }, CONNECT_WHSEC)).status, 503);
  } finally { await close(); }
});

test('connect: OAuth state + exchange, direct charge on the streamer account, platform webhook routed by account, no double count, disconnect', async () => {
  const { mock, app, mk, close } = await setup();
  try {
    const A = await mk('alice'); const B = await mk('bob');
    let s = await A.client.get('/settings');
    assert.match(s.text, /href="\/settings\/stripe\/connect"/);
    assert.match(s.headers.get('content-security-policy'), /form-action 'self'[^;]*http:\/\/127\.0\.0\.1:\d+/, 'form-action allows the Connect redirect');
    // authorize URL
    const r = await A.settings('/settings/stripe/connect', {});
    const u = new URL(r.location);
    assert.strictEqual(u.pathname, '/oauth/authorize');
    assert.deepStrictEqual(['response_type', 'client_id', 'scope', 'redirect_uri'].map((k) => u.searchParams.get(k)), ['code', 'ca_MOCKCLIENT123', 'read_write', `${app.url}/auth/stripe/callback`]);
    assert.ok(u.searchParams.get('state').length >= 24);
    // bad / replayed / foreign state
    mock.state.connectCodes.set('ac_1', 'acct_1AliceMockAcct');
    assert.strictEqual((await A.client.get('/auth/stripe/callback?code=ac_1&state=forged')).status, 400);
    assert.strictEqual((await B.client.get(`/auth/stripe/callback?code=ac_1&state=${u.searchParams.get('state')}`)).status, 400, 'state is bound to the user who started it');
    assert.strictEqual((await A.client.get(`/auth/stripe/callback?code=ac_1&state=${u.searchParams.get('state')}`)).status, 400, 'state is single use');
    // denied at Stripe
    const r2 = new URL((await A.settings('/settings/stripe/connect', {})).location);
    assert.match((await A.client.get(`/auth/stripe/callback?error=access_denied&state=${r2.searchParams.get('state')}`)).text, /not completed/);
    // success
    const cb = await connect(app, mock, A, 'acct_1AliceMockAcct');
    assert.strictEqual(cb.status, 303); assert.strictEqual(cb.location, '/settings?saved=stripe_connected#stripe');
    const tok = mock.find((c) => c.path === '/oauth/token').pop();
    assert.strictEqual(tok.headers.authorization, `Bearer ${mock.platformKey}`);
    assert.deepStrictEqual([tok.form.grant_type, tok.form.code], ['authorization_code', 'ac_1AliceMockAcct']);
    s = await A.client.get('/settings');
    assert.match(s.text, /Connected with Stripe/); assert.ok(!s.text.includes('sk_test_connected_not_kept') && !s.text.includes(mock.platformKey));
    // the same Stripe account cannot be attached to a second streamer
    assert.strictEqual((await connect(app, mock, B, 'acct_1AliceMockAcct')).status, 409);
    await connect(app, mock, B, 'acct_1BobMockAccount');
    // A also has the manual webhook on their own account (same events): one payment must still be one alert
    await A.settings('/settings/stripe', { action: 'save', secret: A_WHSEC });
    const oA = await overlay(app, A.user.overlay_token); const oB = await overlay(app, B.user.overlay_token);
    const D = await donor(app, 'alice');
    assert.ok(D.page.text.includes('value="stripe"'), 'card tips offered with Connect alone (no key)');
    const co = await D.checkout({ provider: 'stripe', amount: '7', donor: 'Zed', message: 'hi' });
    assert.strictEqual(co.status, 303);
    const call = mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();
    assert.strictEqual(call.headers['stripe-account'], 'acct_1AliceMockAcct', 'direct charge on the streamer account');
    assert.strictEqual(call.headers.authorization, `Bearer ${mock.platformKey}`);
    assert.strictEqual(call.form['payment_intent_data[application_fee_amount]'], undefined, 'no platform fee when the fee is 0%');
    const evt = sessionEvt('evt_conn_1', call.form, { account: 'acct_1AliceMockAcct' });
    assert.strictEqual((await post(app, '/webhook/stripe-connect', evt, 'whsec_wrong_secret_000000')).status, 400);
    const w = await post(app, '/webhook/stripe-connect', evt, CONNECT_WHSEC);
    assert.strictEqual(w.status, 200);
    await waitFor(() => oA.tips().length === 1, 2000, 'connect alert');
    assert.deepStrictEqual([oA.tips()[0].donor, oA.tips()[0].amount], ['Zed', 7]);
    assert.strictEqual((await (await post(app, '/webhook/stripe-connect', evt, CONNECT_WHSEC)).json()).duplicate, true);
    const own = await post(app, `/webhook/stripe/${A.user.webhook_token}`, evt, A_WHSEC);   // same event via A's own endpoint
    assert.strictEqual((await own.json()).duplicate, true);
    // an event for B's account carrying A's pending id goes to B's (empty) pending set -> not A's alert
    await post(app, '/webhook/stripe-connect', sessionEvt('evt_conn_2', call.form, { account: 'acct_1BobMockAccount' }), CONNECT_WHSEC);
    assert.strictEqual((await (await post(app, '/webhook/stripe-connect', sessionEvt('evt_conn_3', call.form, { account: 'acct_unknown123' }), CONNECT_WHSEC)).json()).ignored, 'unknown account');
    await sleep(150);
    assert.strictEqual(oA.tips().length, 1, "another account's event never completes A's tip");
    assert.ok(oB.tips().every((t) => t.donor !== 'Zed'), "A's pending donor data never reaches B");
    // disconnect: deauthorize at Stripe, falls back to nothing (A has no key) -> card tips off
    const dc = await A.settings('/settings/stripe/disconnect', {});
    assert.strictEqual(dc.location, '/settings?saved=stripe_disconnected#stripe');
    assert.deepStrictEqual(mock.state.deauthorized, ['acct_1AliceMockAcct']);
    assert.ok(!(await donor(app, 'alice')).page.text.includes('value="stripe"'));
    // account.application.deauthorized from Stripe removes B's mapping
    await post(app, '/webhook/stripe-connect', { id: 'evt_deauth', type: 'account.application.deauthorized', account: 'acct_1BobMockAccount', data: { object: {} } }, CONNECT_WHSEC);
    assert.match((await B.client.get('/settings')).text, /href="\/settings\/stripe\/connect"/);
    const logs = app.logger.lines.join('\n');
    for (const secret of [mock.platformKey, CONNECT_WHSEC, A_WHSEC, 'sk_test_connected_not_kept']) assert.ok(!logs.includes(secret), 'no secrets in logs');
    oA.ws.close(); oB.ws.close();
  } finally { await close(); }
});

test('connect preferred over own key; app fee only when configured', async () => {
  const { mock, app, mk, close } = await setup({ fee: 2.5 });
  try {
    const A = await mk('alice');
    await A.settings('/settings/stripe-checkout', { secret_key: mock.stripeKey });
    await connect(app, mock, A, 'acct_1AliceMockAcct');
    const D = await donor(app, 'alice');
    await D.checkout({ provider: 'stripe', amount: '10', donor: 'Q', message: '' });
    const call = mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();
    assert.strictEqual(call.headers['stripe-account'], 'acct_1AliceMockAcct');
    assert.strictEqual(call.form['payment_intent_data[application_fee_amount]'], '25');
    await A.settings('/settings/stripe/disconnect', {});
    await D.checkout({ provider: 'stripe', amount: '10', donor: 'Q', message: '' });
    const c2 = mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();
    assert.strictEqual(c2.headers['stripe-account'], undefined); assert.strictEqual(c2.headers.authorization, `Bearer ${mock.stripeKey}`);
    assert.strictEqual(c2.form['payment_intent_data[application_fee_amount]'], undefined, 'never a fee on the own-key path');
  } finally { await close(); }
});

test('own keys: per-user encrypted keys, tips routed per user, test button, no echo, owner-only error detail', async () => {
  const { mock, app, mk, close } = await setup({ connect: false });
  try {
    const A = await mk('alice'); const B = await mk('bob');
    await A.settings('/settings/stripe-checkout', { secret_key: mock.stripeKey, action: 'save_key' });
    await B.settings('/settings/stripe-checkout', { secret_key: B_KEY, action: 'save_key' });
    await B.settings('/settings/stripe-checkout', { stripe_link: 'https://buy.stripe.com/test_bob', action: 'save_link' });
    assert.ok(app.store.getIntegration(B.user.id, 'stripe_key'), 'saving the link kept the key');
    await B.settings('/settings/stripe-checkout', { secret_key: B_KEY, action: 'save_key' });
    assert.strictEqual(app.store.getProfile(B.user.id).stripe_link, 'https://buy.stripe.com/test_bob', 'saving the key kept the link');
    const sA = await A.client.get('/settings');
    assert.ok(!sA.text.includes(mock.stripeKey) && sA.text.includes('sk_test_') && sA.text.includes('2345'), 'hint only');
    // test connection: ok and failing (key revoked at Stripe)
    assert.match((await A.settings('/settings/stripe/test', {})).text, /Stripe connection OK \(TEST mode/);
    const get = mock.find((c) => c.method === 'GET').pop();
    assert.strictEqual(get.path, '/v1/checkout/sessions?limit=1');
    // routing: each tip uses that streamer's key, and its webhook only accepts that streamer's secret
    for (const [U, key] of [[A, mock.stripeKey], [B, B_KEY]]) {
      await (await donor(app, U.user.username)).checkout({ provider: 'stripe', amount: '5', donor: 'D', message: '' });
      assert.strictEqual(mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop().headers.authorization, `Bearer ${key}`);
    }
    await A.settings('/settings/stripe', { action: 'save', secret: A_WHSEC });
    const bForm = mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop().form;
    assert.strictEqual((await post(app, `/webhook/stripe/${B.user.webhook_token}`, sessionEvt('evt_b', bForm), A_WHSEC)).status, 503, "A's secret is not B's");
    // revoked key: donors see a generic error, the owner sees Stripe's reason; logs carry status/code only
    await A.settings('/settings/stripe-checkout', { secret_key: 'sk_test_REVOKEDKEY00000000', action: 'save_key' });
    assert.match((await A.settings('/settings/stripe/test', {})).text, /Stripe test failed: The secret key is invalid or was revoked/);
    const dv = await (await donor(app, 'alice')).checkout({ provider: 'stripe', amount: '5', donor: 'D', message: '' });
    assert.strictEqual(dv.status, 502); assert.ok(!dv.text.includes('Streamer:'));
    const ac = await A.client.get('/tip/alice'); const csrf = ac.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const ow = await A.client.post('/tip/alice/checkout', { form: { _csrf: csrf, provider: 'stripe', amount: '5', donor: 'Me', message: '', agree: '1' } });
    assert.match(ow.text, /Streamer: Stripe said: The secret key is invalid or was revoked/);
    const logs = app.logger.lines.join('\n');
    assert.match(logs, /\[tip\] user \d+ stripe checkout failed: status 401 type=invalid_request_error code=api_key_invalid/);
    for (const k of [mock.stripeKey, B_KEY, 'sk_test_REVOKEDKEY00000000', A_WHSEC]) assert.ok(!logs.includes(k));
  } finally { await close(); }
});

test('hold-and-approve: manual capture, held queue, approve captures + alerts once, decline cancels, terms required', async () => {
  const { mock, app, mk, close } = await setup();
  try {
    const A = await mk('alice');
    await A.settings('/settings/tip-page', { currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5,10', hold_tips: '1' });
    await connect(app, mock, A, 'acct_1AliceMockAcct');
    const oA = await overlay(app, A.user.overlay_token);
    const D = await donor(app, 'alice');
    const noAgree = await D.c.post('/tip/alice/checkout', { form: { _csrf: (D.page.text.match(/name="_csrf" value="([^"]+)"/) || [])[1], provider: 'stripe', amount: '5', donor: 'Q', message: '' } });
    assert.match(noAgree.text, /non-refundable/);
    for (const [n, who] of [[1, 'Hal'], [2, 'Ivy']]) {
      await D.checkout({ provider: 'stripe', amount: '5', donor: who, message: 'hey ' + n });
      const call = mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();
      assert.strictEqual(call.form['payment_intent_data[capture_method]'], 'manual');
      const evt = sessionEvt('evt_hold_' + n, call.form, { account: 'acct_1AliceMockAcct' });
      evt.data.object.payment_status = 'unpaid'; evt.data.object.payment_intent = 'pi_mockHold' + n + 'xyz';
      assert.strictEqual((await (await post(app, '/webhook/stripe-connect', evt, CONNECT_WHSEC)).json()).held, true);
    }
    await sleep(200);
    assert.strictEqual(oA.tips().length, 0, 'no alert while held');
    const dash = await A.client.get('/dashboard');
    assert.match(dash.text, /Tips waiting for approval/); assert.match(dash.text, /Hal/); assert.match(dash.text, /Ivy/);
    const [hal, ivy] = ['Hal', 'Ivy'].map((n) => app.store.listHeldTips(A.user.id).find((t) => t.donor === n));
    assert.strictEqual((await A.settings('/tips/held', { id: hal.id, action: 'approve' })).status, 303);
    await waitFor(() => oA.tips().length === 1, 2000, 'approved alert');
    assert.strictEqual(oA.tips()[0].donor, 'Hal');
    assert.strictEqual(mock.find((c) => c.path === `/v1/payment_intents/${hal.capture_id}/capture`)[0].headers['stripe-account'], 'acct_1AliceMockAcct');
    await A.settings('/tips/held', { id: hal.id, action: 'approve' });   // double click: no second capture/alert
    await A.settings('/tips/held', { id: ivy.id, action: 'decline' });
    assert.strictEqual(mock.find((c) => c.path === `/v1/payment_intents/${ivy.capture_id}/cancel`).length, 1);
    await sleep(200);
    assert.strictEqual(oA.tips().length, 1);
    assert.strictEqual(mock.find((c) => /capture$/.test(c.path)).length, 1);
    assert.strictEqual(app.store.listHeldTips(A.user.id).length, 0);
    oA.ws.close();
  } finally { await close(); }
});

test('platform service fee: 3% on Connect tips, optional cover, alert shows the tip amount, fee recorded and shown', async () => {
  const { mock, app, mk, close } = await setup({ fee: 3 });
  try {
    const A = await mk('alice');
    await connect(app, mock, A, 'acct_1AliceMockAcct');
    const D = await donor(app, 'alice');
    assert.match(D.page.text, /Cover the 3% service fee so/); assert.match(D.page.text, /id="fb-total"/);
    assert.match(D.page.text, /Support the project/);
    const sessions = () => mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST');
    // not covered: charge = tip, fee taken from it
    await D.checkout({ provider: 'stripe', amount: '10', donor: 'Q', message: '' });
    let call = sessions().pop();
    assert.strictEqual(call.form['line_items[0][price_data][unit_amount]'], '1000');
    assert.strictEqual(call.form['payment_intent_data[application_fee_amount]'], '30');
    assert.strictEqual(call.form['metadata[fee_covered]'], '0');
    // covered: charge = tip + fee, fee = round(3% of the tip)
    await D.checkout({ provider: 'stripe', amount: '12.34', donor: 'Cover', message: '', cover_fee: '1' });
    call = sessions().pop();
    assert.strictEqual(call.form['line_items[0][price_data][unit_amount]'], String(1234 + 37));
    assert.strictEqual(call.form['payment_intent_data[application_fee_amount]'], '37');
    assert.strictEqual(call.form['metadata[fee_covered]'], '1');
    const evt = sessionEvt('fee1', call.form, { account: 'acct_1AliceMockAcct' });
    assert.strictEqual((await post(app, '/webhook/stripe-connect', evt, CONNECT_WHSEC)).status, 200);
    const row = app.store.db.prepare("SELECT amount, fee, fee_covered FROM tips WHERE user_id = ? AND donor = 'Cover'").get(A.user.id);
    assert.deepStrictEqual({ ...row }, { amount: 12.34, fee: 0.37, fee_covered: 1 }, 'alert/stats amount = tip, not tip + fee');
    const st = await A.client.get('/stats');
    assert.match(st.text, /id="fees"/); assert.match(st.text, /0\.37 USD/); assert.match(st.text, /covered/);
    // max tip applies to the tip amount (500), even when the fee is covered
    const before = sessions().length;
    const over = await D.checkout({ provider: 'stripe', amount: '501', donor: 'Q', message: '', cover_fee: '1' });
    assert.strictEqual(over.status, 400); assert.strictEqual(sessions().length, before);
    await D.checkout({ provider: 'stripe', amount: '500', donor: 'Q', message: '', cover_fee: '1' });
    assert.strictEqual(sessions().pop().form['line_items[0][price_data][unit_amount]'], '51500');
    // terms + refund policy mention it
    assert.match((await D.c.get('/terms')).text, /platform service fee of 3%/);
    assert.match((await D.c.get('/refund-policy')).text, /service fee of 3%/);
  } finally { await close(); }
});

test('platform service fee: never on own-key Stripe; PLATFORM_FEE_PERCENT config', async () => {
  const { loadConfig } = require('../src/config');
  assert.strictEqual(loadConfig({}).stripeConnect.feePercent, 3, 'default 3%');
  assert.strictEqual(loadConfig({ PLATFORM_FEE_PERCENT: '0' }).stripeConnect.feePercent, 0);
  assert.strictEqual(loadConfig({ PLATFORM_FEE_PERCENT: '4.5' }).stripeConnect.feePercent, 4.5);
  assert.strictEqual(loadConfig({ STRIPE_APP_FEE_PERCENT: '2' }).stripeConnect.feePercent, 2, 'legacy name still works');
  const { mock, app, mk, close } = await setup({ fee: 3 });
  try {
    const A = await mk('alice');
    await A.settings('/settings/stripe-checkout', { secret_key: mock.stripeKey });
    const D = await donor(app, 'alice');
    assert.doesNotMatch(D.page.text, /Cover the/, 'no fee box without Connect');
    await D.checkout({ provider: 'stripe', amount: '10', donor: 'Q', message: '', cover_fee: '1' });
    const call = mock.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();
    assert.strictEqual(call.form['payment_intent_data[application_fee_amount]'], undefined);
    assert.strictEqual(call.form['line_items[0][price_data][unit_amount]'], '1000');
  } finally { await close(); }
});
