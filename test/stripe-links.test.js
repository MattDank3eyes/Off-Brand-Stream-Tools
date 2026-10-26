'use strict';
// Connect with Stripe via Accounts + Account Links (platform key only, no OAuth client id); webhook auto-created at startup.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, signStripe } = require('../testlib/helpers');
const { createMockPayments } = require('../testlib/mock-payments');

test('account links: auto webhook, onboarding, pending until charges_enabled, direct charge, refresh, disconnect', async () => {
  const mock = await createMockPayments().listen();
  const logs = [];
  const app = await startApp({ stripeApiBase: mock.base, stripeConnectBase: mock.base,
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)), log() {}, debug() {} },
    stripeConnect: { clientId: '', platformKey: mock.platformKey, webhookSecret: '', feePercent: 0, accountType: 'express' } });
  try {
    const SC = app.ctx.stripeConnect;
    assert.strictEqual(SC.mode(), 'links');
    const A = await newUser(app, 'alice');
    await app.ctx.stripeConnectSetup();
    assert.strictEqual(SC.enabled(), true);
    const ep = mock.state.webhookEndpoints[0]; assert.strictEqual(mock.state.webhookEndpoints.length, 1, 'created once');
    assert.match(ep.url, /\/webhook\/stripe-connect$/); assert.strictEqual(ep.connect, 'true'); assert.strictEqual(ep['enabled_events[0]'], 'checkout.session.completed');
    const row = app.store.db.prepare("SELECT v FROM app_kv WHERE k='stripe_connect_whsec'").get();
    assert.ok(row && row.v.startsWith('v1:') && !row.v.includes('whsec_'), 'secret stored encrypted');
    assert.ok(!logs.join('\n').includes('whsec_mock'), 'secret never logged');

    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5' });
    const r = await A.settings('/settings/stripe/connect', {});
    assert.strictEqual(r.status, 303);
    assert.match(r.location, /^https:\/\/connect\.stripe\.com\/setup\//);
    const acct = [...mock.state.accounts.keys()][0];
    assert.strictEqual(mock.state.accounts.get(acct).type, 'express');
    assert.strictEqual(SC.accountFor(A.user ? A.user.id : 1), null, 'pending account not used for charges');
    const s = await A.client.get('/settings');
    assert.match(s.text, /Finish Stripe setup/);
    { const h = s.headers.get ? s.headers.get('content-security-policy') : s.headers['content-security-policy']; assert.ok(h.includes(new URL(mock.base).origin) && h.includes('https://id.twitch.tv')); }
    // second click reuses the same account
    await A.settings('/settings/stripe/connect', {}); assert.strictEqual(mock.state.accounts.size, 1);
    const ref = await A.client.get('/settings/stripe/refresh'); assert.match(ref.location, /connect\.stripe\.com\/setup/);
    let ret = await A.client.get('/auth/stripe/return'); assert.match(ret.location, /saved=stripe_pending/);
    mock.state.accounts.get(acct).charges_enabled = true;
    ret = await A.client.get('/auth/stripe/return'); assert.match(ret.location, /saved=stripe_connected/);
    assert.match((await A.client.get('/settings')).text, /Connected with Stripe/);
    // account.updated webhook toggles readiness, signed with the auto-created secret
    const send = (evt, sec) => { const body = JSON.stringify(evt); return fetch(`${app.url}/webhook/stripe-connect`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, sec) }, body }); };
    assert.strictEqual((await send({ id: 'e1', type: 'account.updated', account: acct, data: { object: { charges_enabled: false } } }, 'whsec_wrong')).status, 400);
    assert.strictEqual((await send({ id: 'e1', type: 'account.updated', account: acct, data: { object: { charges_enabled: false } } }, 'whsec_mock_autocreated_secret_1')).status, 200);
    assert.match((await A.client.get('/settings')).text, /Finish Stripe setup/);
    await send({ id: 'e2', type: 'account.updated', account: acct, data: { object: { charges_enabled: true } } }, 'whsec_mock_autocreated_secret_1');
    // direct charge on the connected account
    const c = await A.client.get('/tip/alice'); const csrf = (c.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
    const { Client } = require('../testlib/helpers'); const d = new Client(app.url); const pg = await d.get('/tip/alice'); const t = (pg.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
    const co = await d.post('/tip/alice/checkout', { form: { _csrf: t, agree: '1', provider: 'stripe', amount: '5', donor: 'x', message: 'hi' } });
    assert.ok([302, 303].includes(co.status), 'checkout redirect ' + co.status);
    const call = mock.calls.filter((x) => x.path === '/v1/checkout/sessions').pop();
    assert.strictEqual(call.headers['stripe-account'], acct);
    void csrf;
    // disconnect: no OAuth deauthorize in links mode
    await A.settings('/settings/stripe/disconnect', {});
    assert.strictEqual(mock.state.deauthorized.length, 0);
    assert.match((await A.client.get('/settings')).text, /<b>Connect with Stripe<\/b>/);
  } finally { await app.close(); await mock.close(); }
});

test('connect start routes work as plain GET links (no form POST), owner only', async () => {
  const mock = await createMockPayments().listen();
  const app = await startApp({ stripeApiBase: mock.base, stripeConnectBase: mock.base,
    twitchOAuth: { clientId: 'twclient123', clientSecret: 'twsecret' }, googleOAuth: { clientId: 'gclient.apps', clientSecret: 'gsecret' },
    stripeConnect: { clientId: '', platformKey: mock.platformKey, webhookSecret: 'whsec_env_given_1', feePercent: 0 } });
  try {
    const A = await newUser(app, 'alice');
    const html = (await A.client.get('/settings')).text + (await A.client.get('/settings/chat')).text;
    for (const h of ['/settings/twitch/connect', '/settings/youtube/connect', '/settings/stripe/connect']) assert.ok(html.includes(`href="${h}"`), h);
    assert.ok(!/<form method="post" action="\/settings\/(twitch|youtube|stripe)\/connect"/.test(html));
    assert.match((await A.client.get('/settings/twitch/connect')).location, /^https:\/\/id\.twitch\.tv\/oauth2\/authorize/);
    assert.match((await A.client.get('/settings/youtube/connect')).location, /^https:\/\/accounts\.google\.com\//);
    assert.match((await A.client.get('/settings/stripe/connect')).location, /connect\.stripe\.com\/setup/);
    const { Client } = require('../testlib/helpers');
    assert.match((await new Client(app.url).get('/settings/twitch/connect')).location || '', /\/login/);
  } finally { await app.close(); await mock.close(); }
});
