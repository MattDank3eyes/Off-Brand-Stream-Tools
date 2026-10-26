'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, Client } = require('../testlib/helpers');
test('platform icons stylesheet is linked on every page and served', async () => {
  const app = await startApp();
  try {
    const c = new Client(app.url);
    const page = (await c.get('/login')).text;
    assert.match(page, /\/static\/platform-icons\.css/);
    const css = await c.get('/static/platform-icons.css');
    assert.strictEqual(css.status, 200);
    for (const p of ['kick', 'rumble', 'twitch', 'youtube', 'x']) assert.match(css.text, new RegExp('\\.pi-' + p + '\\b'));
  } finally { await app.close(); }
});
test('chat filter rail: script/css on dashboard, chat page, pop-out and dock; X chip once connected', async () => {
  const { newUser } = require('../testlib/helpers');
  const app = await startApp();
  try {
    const A = await newUser(app, 'railuser');
    for (const p of ['/dashboard', '/dashboard/chat', '/chat/popout']) {
      const r = await A.client.get(p); assert.strictEqual(r.status, 200, p);
      assert.match(r.text, /chip-rail\.js/, p); assert.match(r.text, /chip-rail\.css/, p);
    }
    const tok = app.ctx.store.getUserById ? app.ctx.store.getUserById(A.user.id).overlay_token : A.user.overlay_token;
    const dock = await new Client(app.url).get('/dock/chat/' + tok);
    assert.strictEqual(dock.status, 200); assert.match(dock.text, /chip-rail\.js/);
    // X: not connected -> no chip; connected + waiting -> chip with state
    assert.ok(!app.ctx.chat.chatPlatforms(A.user.id).includes('x'));
    const orig = app.ctx.xAuth.state; app.ctx.xAuth.state = () => ({ state: 'waiting_approval' });
    assert.ok(app.ctx.chat.chatPlatforms(A.user.id).includes('x'));
    assert.match((await A.client.get('/chat/popout')).text, /data-x-state="waiting_approval"/);
    assert.match((await A.client.get('/dashboard')).text, /data-x-state="waiting_approval"/);
    app.ctx.xAuth.state = orig;
  } finally { await app.close(); }
});
test('chat button order is saved to the account and rendered on every page', async () => {
  const { newUser } = require('../testlib/helpers');
  const app = await startApp();
  try {
    const A = await newUser(app, 'orderuser');
    const r = await A.client.post('/api/ui/prefs', { json: { chip_order: ['youtube', 'kick', 'bogus', 'kick'] }, headers: { 'X-CSRF-Token': A.csrf } });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json().chip_order, ['youtube', 'kick']);
    assert.match((await A.client.get('/dashboard')).text, /<meta name="chip-order" content="youtube,kick">/);
    assert.match((await A.client.get('/chat/popout')).text, /<meta name="chip-order" content="youtube,kick">/);
    assert.strictEqual((await A.client.post('/api/ui/prefs', { json: { chip_order: 'x' }, headers: { 'X-CSRF-Token': A.csrf } })).status, 400);
    assert.strictEqual((await A.client.post('/api/ui/prefs', { json: { nav_rail: true }, headers: { 'X-CSRF-Token': A.csrf } })).status, 200);
  } finally { await app.close(); }
});
test('landing page: public at / for visitors, signed-in users go to the dashboard', async () => {
  const { newUser } = require('../testlib/helpers');
  const app = await startApp();
  try {
    const r = await new Client(app.url).get('/');
    assert.strictEqual(r.status, 200); assert.match(r.text, /Every platform\./); assert.match(r.text, /href="\/signup"/); assert.match(r.text, /landing\.css/);
    assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/);
    const A = await newUser(app, 'landuser');
    const d = await A.client.get('/'); assert.strictEqual(d.status, 302); assert.strictEqual(d.location, '/dashboard');
  } finally { await app.close(); }
});
