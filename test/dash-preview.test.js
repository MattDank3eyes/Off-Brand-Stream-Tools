'use strict';
// Dashboard Preview panel: toggle + mode remembered per user, sources, muted same-origin overlay framing.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');

test('dashboard preview: card, prefs saved per user, sources, overlay frameable by self only in preview mode', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'previewer');
    const token = U.refresh().overlay_token;
    let d = await U.client.get('/dashboard');
    assert.match(d.text, /id="pv"/); assert.match(d.text, /data-on="1"/); assert.match(d.text, /dash-preview\.js/);
    assert.match(d.headers.get('content-security-policy'), /frame-src 'self' https:\/\/player\.kick\.com/);
    assert.strictEqual((await new Client(app.url).get('/api/dash/preview')).status, 401);
    let j = (await U.client.get('/api/dash/preview')).json();
    assert.strictEqual(j.on, true); assert.strictEqual(j.mode, 'stream'); assert.deepStrictEqual(j.sources, []);
    assert.strictEqual(j.overlay, `/studio/${token}?preview=1&volume=0`);
    // prefs: CSRF required, mode validated, remembered
    assert.strictEqual((await U.client.post('/api/dash/preview/prefs', { json: { on: true } })).status, 403);
    assert.strictEqual((await U.client.post('/api/dash/preview/prefs', { json: { mode: 'x' }, headers: { 'x-csrf-token': U.csrf } })).status, 400);
    assert.strictEqual((await U.client.post('/api/dash/preview/prefs', { json: { on: true, mode: 'overlay' }, headers: { 'x-csrf-token': U.csrf } })).status, 200);
    d = await U.client.get('/dashboard'); assert.match(d.text, /data-on="1" data-mode="overlay"/);
    assert.strictEqual((await U.client.post('/api/dash/preview/prefs', { json: { on: false }, headers: { 'x-csrf-token': U.csrf } })).status, 200);
    d = await U.client.get('/dashboard'); assert.match(d.text, /data-on="0"/);
    // a Kick link -> Kick player source (muted)
    app.store.updateProfile(U.user.id, { links: { kick: 'https://kick.com/neogamer' } });
    j = (await U.client.get('/api/dash/preview')).json();
    assert.strictEqual(j.sources[0].platform, 'kick'); assert.match(j.sources[0].src, /player\.kick\.com\/neogamer\?.*muted=true/); assert.strictEqual(j.sources[0].live, false);
    // the overlay: framing only same-origin and only in preview mode; never reads chat aloud there
    const anon = new Client(app.url);
    const pv = await anon.get(`/studio/${token}?preview=1&volume=0`);
    assert.match(pv.headers.get('content-security-policy'), /frame-ancestors 'self'/); assert.strictEqual(pv.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(pv.text, /data-chattts="0"/);
    assert.match((await anon.get(`/studio/${token}`)).headers.get('content-security-policy'), /frame-ancestors 'none'/);
  } finally { await app.close(); }
});

test('sidebar rail: toggle remembered per user, rendered server-side', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'railer');
    let d = await U.client.get('/dashboard');
    assert.match(d.text, /<body class="has-nav">/); assert.match(d.text, /class="rail-btn" aria-controls="site-nav" aria-expanded="true"/);
    assert.match(d.text, /data-tip="Dashboard"/);
    assert.strictEqual((await U.client.post('/api/ui/prefs', { json: { nav_rail: 'yes' }, headers: { 'x-csrf-token': U.csrf } })).status, 400);
    assert.strictEqual((await U.client.post('/api/ui/prefs', { json: { nav_rail: true }, headers: { 'x-csrf-token': U.csrf } })).status, 200);
    d = await U.client.get('/settings');
    assert.match(d.text, /<body class="has-nav nav-rail">/); assert.match(d.text, /aria-expanded="false" aria-label="Expand sidebar"/);
  } finally { await app.close(); }
});
