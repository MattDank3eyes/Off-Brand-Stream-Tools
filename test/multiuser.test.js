'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, overlay, sleep, waitFor, stripeEvent, postStripe, newUser } = require('../testlib/helpers');

test("isolation: A's test tip reaches only A's overlay, never B's; sessions are separate", async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    assert.notStrictEqual(A.user.overlay_token, B.user.overlay_token);
    const oa = await overlay(app, A.user.overlay_token), ob = await overlay(app, B.user.overlay_token);
    await waitFor(() => oa.msgs.some((m) => m.type === 'config') && ob.msgs.some((m) => m.type === 'config'), 2000, 'config');

    const r = await A.testTip({ donor: 'Tipper', amount: 3, message: 'for alice only' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.json().delivered, true);
    await waitFor(() => oa.tips().length === 1, 2000, 'A tip');
    await sleep(200);
    assert.strictEqual(ob.tips().length, 0, "B's overlay must not receive A's tip");
    assert.strictEqual(oa.tips()[0].message, 'for alice only');

    // dashboard status/recent alerts are per user
    const sa = (await A.client.get('/api/status')).json(), sb = (await B.client.get('/api/status')).json();
    assert.strictEqual(sa.recent.length, 1); assert.strictEqual(sb.recent.length, 0);
    assert.strictEqual(sa.overlays, 1);
    // B's session cookie only shows B
    assert.ok((await B.client.get('/dashboard')).text.includes('bob'));
    assert.ok(!(await B.client.get('/dashboard')).text.includes(A.user.overlay_token));
    // test tip needs a session and CSRF header
    assert.strictEqual((await new Client(app.url).post('/api/test-tip', { json: { amount: 1 } })).status, 401);
    assert.strictEqual((await A.client.post('/api/test-tip', { json: { amount: 1 } })).status, 403, 'missing X-CSRF-Token');
    assert.strictEqual((await A.client.post('/api/test-tip', { json: { amount: 1 }, headers: { 'x-csrf-token': B.csrf } })).status, 403, "B's token on A's session");
    oa.ws.close(); ob.ws.close();
  } finally { await app.close(); }
});

test('overlay: unknown token rejected; tips queue while offline; settings pushed live; regenerate kicks old URL', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    assert.strictEqual((await fetch(`${app.url}/overlay/${'x'.repeat(43)}`)).status, 404);
    await assert.rejects(overlay(app, 'y'.repeat(43)), /404/);
    const page = await fetch(`${app.url}/overlay/${A.user.overlay_token}`);
    assert.strictEqual(page.status, 200); assert.match(await page.text(), /overlay\.js/);
    assert.strictEqual(page.headers.get('referrer-policy'), 'same-origin');

    await A.testTip({ donor: 'Early', amount: 1 });
    const o = await overlay(app, A.user.overlay_token);
    await waitFor(() => o.tips().length === 1, 2000, 'queued tip flushed on connect');
    assert.strictEqual(o.msgs[0].type, 'config');
    assert.deepStrictEqual(o.msgs[0].settings, { tts: true, maxLen: 200, voice: '', hold: 6000 });

    const s = await A.settings('/settings/overlay', { max_length: '120', voice: 'Zira', hold_ms: '4000', chat_tts_mode: 'command' });  // tts unchecked
    assert.strictEqual(s.status, 303);
    await waitFor(() => o.msgs.filter((m) => m.type === 'config').length === 2, 2000, 'config push');
    assert.deepStrictEqual(o.msgs.filter((m) => m.type === 'config')[1].settings, { tts: false, maxLen: 120, voice: 'Zira', hold: 4000 });
    assert.strictEqual((await A.settings('/settings/overlay', { max_length: '5000', hold_ms: '4000', chat_tts_mode: 'off' })).status, 400);

    const old = A.user.overlay_token;
    assert.strictEqual((await A.settings('/settings/regenerate', { which: 'overlay' })).status, 303);
    assert.strictEqual(await o.closed, 4001);
    const fresh = A.refresh().overlay_token;
    assert.notStrictEqual(fresh, old);
    assert.strictEqual((await fetch(`${app.url}/overlay/${old}`)).status, 404);
    (await overlay(app, fresh)).ws.close();
  } finally { await app.close(); }
});

test('Stripe webhook routed per user and verified with that user\'s secret only', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const SA = 'whsec_aliceSECRETaliceSECRET1234', SB = 'whsec_bobSECRETbobSECRET5678';
    // not configured yet
    assert.strictEqual((await postStripe(app, A.user.webhook_token, stripeEvent(), SA)).status, 503);
    assert.strictEqual((await A.settings('/settings/stripe', { action: 'save', secret: SA })).status, 303);
    assert.strictEqual((await B.settings('/settings/stripe', { action: 'save', secret: SB })).status, 303);
    assert.strictEqual((await A.settings('/settings/stripe', { action: 'save', secret: 'sk_live_nope' })).status, 400);
    const oa = await overlay(app, A.user.overlay_token);
    const ob = await overlay(app, B.user.overlay_token);

    // signed with A's secret -> A's URL: delivered to A only
    const e1 = stripeEvent({ amount: 1250, name: 'Payer', message: 'stripe for alice' });
    const r1 = await postStripe(app, A.user.webhook_token, e1, SA);
    assert.strictEqual(r1.status, 200, JSON.stringify(r1.json)); assert.strictEqual(r1.json.delivered, true);
    await waitFor(() => oa.tips().length === 1, 2000, 'A stripe tip');
    assert.deepStrictEqual([oa.tips()[0].source, oa.tips()[0].donor, oa.tips()[0].amount, oa.tips()[0].currency], ['stripe', 'Payer', 12.5, 'USD']);
    // A's secret on B's URL -> rejected; B's secret on A's URL -> rejected
    assert.strictEqual((await postStripe(app, B.user.webhook_token, stripeEvent(), SA)).status, 400);
    assert.strictEqual((await postStripe(app, A.user.webhook_token, stripeEvent(), SB)).status, 400);
    // replay of the same event -> duplicate (persisted per user)
    assert.strictEqual((await postStripe(app, A.user.webhook_token, e1, SA)).json.duplicate, true);
    // same event id at B (signed with B's secret) is B's own event, not a duplicate
    const r2 = await postStripe(app, B.user.webhook_token, { ...e1 }, SB);
    assert.strictEqual(r2.status, 200); assert.strictEqual(r2.json.duplicate, undefined);
    await waitFor(() => ob.tips().length === 1, 2000, 'B stripe tip');
    await sleep(150);
    assert.strictEqual(oa.tips().length, 1); assert.strictEqual(ob.tips().length, 1);
    // unpaid ignored, unknown token 404, regenerated webhook token invalidates the old URL
    assert.strictEqual((await postStripe(app, A.user.webhook_token, stripeEvent({ status: 'unpaid' }), SA)).json.ignored, 'payment_status=unpaid');
    assert.strictEqual((await postStripe(app, 'z'.repeat(43), stripeEvent(), SA)).status, 404);
    const oldHook = A.user.webhook_token;
    await A.settings('/settings/regenerate', { which: 'webhook' });
    assert.strictEqual((await postStripe(app, oldHook, stripeEvent(), SA)).status, 404);
    assert.strictEqual((await postStripe(app, A.refresh().webhook_token, stripeEvent(), SA)).status, 200);
    oa.ws.close(); ob.ws.close();
  } finally { await app.close(); }
});

test('secrets: encrypted in the DB, never in pages/API responses/logs', async () => {
  const seen = [];
  // fake fetch: never touch the real rumble.com; answer 403 so the error path (with redaction) runs
  const fetchImpl = async (url) => { seen.push(String(url)); return new Response('<html>blocked</html>', { status: 403, headers: { 'content-type': 'text/html' } }); };
  const app = await startApp({ fetchImpl });
  try {
    const A = await newUser(app, 'alice');
    const STRIPE = 'whsec_TOPSECRETstripeVALUE987654321';
    const RKEY = 'RUMBLEKEYsecret_abcdef1234567890';
    const RURL = `https://rumble.com/-livestream-api/get-data?key=${RKEY}`;
    app.cfg.rumbleAllowLoopback = false;   // real rumble.com URL: validator path for production
    await A.settings('/settings/stripe', { action: 'save', secret: STRIPE });
    assert.strictEqual((await A.settings('/settings/rumble', { action: 'save', url: RURL })).status, 303);
    await waitFor(() => app.pollers.status(A.user.id).state === 'error', 3000, 'poll error');
    assert.ok(seen[0].includes(RKEY), 'poller used the decrypted URL');
    assert.match(app.pollers.status(A.user.id).lastError, /HTTP 403/);

    // DB: only ciphertext
    const rows = app.store.db.prepare('SELECT * FROM integrations').all();
    assert.strictEqual(rows.length, 2);
    const dump = JSON.stringify(app.store.db.prepare('SELECT * FROM integrations').all()) + JSON.stringify(app.store.db.prepare('SELECT * FROM users').all());
    for (const s of [STRIPE, RKEY, 'TOPSECRET', 'RUMBLEKEY']) assert.ok(!dump.includes(s), 'plaintext in DB: ' + s);
    assert.ok(rows.every((r) => r.secret_enc.startsWith('v1:')));
    // file-level check too: raw bytes of an on-disk DB never contain the secret
    // (in-memory DB here; the on-disk check is in the local-mode test)

    // responses
    const pages = [await A.client.get('/settings'), await A.client.get('/dashboard'), await A.client.get('/api/status')];
    for (const p of pages) for (const s of [STRIPE, RKEY, 'TOPSECRET', 'RUMBLEKEY']) assert.ok(!p.text.includes(s), 'secret in response');
    const settings = pages[0].text;
    assert.ok(settings.includes('whsec_\u2022\u2022\u2022\u20224321'), 'last-4 hint shown');
    assert.ok(settings.includes('key=\u2022\u2022\u2022\u20227890'));
    // rumble URL validation (SSRF guard)
    for (const bad of ['http://rumble.com/x?key=1', 'https://evil.example/x?key=1', 'https://rumble.com.evil.example/x', 'https://user:pw@rumble.com/x', 'http://127.0.0.1:9/x?key=1'])
      assert.strictEqual((await A.settings('/settings/rumble', { action: 'save', url: bad })).status, 400, bad);
    // logs
    const logs = app.logger.lines.join('\n');
    for (const s of [STRIPE, RKEY, A.user.overlay_token, A.user.webhook_token, 'correct-horse-battery']) assert.ok(!logs.includes(s), 'secret in logs');
    // remove
    await A.settings('/settings/stripe', { action: 'remove' });
    assert.strictEqual(app.store.getIntegration(A.user.id, 'stripe'), undefined);
  } finally { await app.close(); }
});

test('password change: requires current password, logs out other sessions', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const other = new Client(app.url); await other.login('alice');
    assert.strictEqual((await A.settings('/settings/password', { current: 'nope-nope-nope', password: 'new-password-123' })).status, 400);
    assert.strictEqual((await A.settings('/settings/password', { current: 'correct-horse-battery', password: 'new-password-123' })).status, 303);
    assert.strictEqual((await other.get('/dashboard')).status, 302, 'other session ended');
    assert.strictEqual((await A.client.get('/dashboard')).status, 200, 'current session renewed');
    assert.strictEqual((await new Client(app.url).login('alice', 'new-password-123')).status, 303);
  } finally { await app.close(); }
});
