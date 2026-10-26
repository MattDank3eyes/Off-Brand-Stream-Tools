'use strict';
// Live overlay controls: hide/show, widget toggles, pause (hold) + resume play/discard, skip; dock token routes; roles.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const perms = require('../src/team-perms');

test('overlay controls: visibility, pause/hold/resume, skip, dock token, permissions', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'ctrl');
    const token = U.refresh().overlay_token;
    const post = (p, json, h = { 'x-csrf-token': U.csrf }) => U.client.post(p, { json, headers: h });
    let st = (await U.client.get('/api/overlay/control')).json();
    assert.strictEqual(st.hidden, false); assert.strictEqual(st.paused, false); assert.strictEqual(st.widgets.alerts, true);
    assert.strictEqual((await post('/api/overlay/visibility', { hidden: true }, {})).status, 403, 'CSRF');
    st = (await post('/api/overlay/visibility', { hidden: true })).json(); assert.strictEqual(st.hidden, true);
    st = (await post('/api/overlay/visibility', { widget: 'emotes', on: true })).json(); assert.strictEqual(st.widgets.emotes, true);
    assert.strictEqual((await post('/api/overlay/visibility', { widget: 'nope', on: true })).status, 400);
    let s2 = (await new Client(app.url).get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(s2.layout.live.hidden, true); assert.strictEqual(s2.layout.boxes.emotes.on, true);
    // pause: tips are stored but held
    st = (await post('/api/overlay/alerts', { action: 'pause' })).json(); assert.strictEqual(st.paused, true);
    const r1 = app.hub.publish(U.user.id, { donor: 'A', amount: 5, currency: 'USD', platform: 'test', source: 'x', message: '' });
    app.hub.publish(U.user.id, { donor: 'B', amount: 6, currency: 'USD', platform: 'test', source: 'x', message: '' });
    assert.strictEqual(r1.paused, true); assert.strictEqual(app.hub.heldCount(U.user.id), 2);
    st = (await post('/api/overlay/alerts', { action: 'resume', then: 'discard' })).json();
    assert.strictEqual(st.paused, false); assert.strictEqual(st.discarded, 2); assert.strictEqual(app.hub.heldCount(U.user.id), 0);
    await post('/api/overlay/alerts', { action: 'pause' });
    app.hub.publish(U.user.id, { donor: 'C', amount: 7, currency: 'USD', platform: 'test', source: 'x', message: '' });
    st = (await post('/api/overlay/alerts', { action: 'resume', then: 'play' })).json(); assert.strictEqual(st.released, 1);
    assert.strictEqual(app.hub.pendingCount(U.user.id) >= 1, true, 'released into the offline queue (no overlay connected)');
    assert.strictEqual((await post('/api/overlay/alerts', { action: 'skip' })).status, 200);
    assert.strictEqual((await post('/api/overlay/alerts', { action: 'boom' })).status, 400);
    // the layout editor keeps live state
    await U.client.post('/api/studio/layout', { json: { boxes: s2.layout.boxes }, headers: { 'x-csrf-token': U.csrf } });
    assert.strictEqual((await U.client.get('/api/overlay/control')).json().hidden, true);
    // OBS dock: token routes
    const anon = new Client(app.url);
    assert.strictEqual((await anon.get(`/dock/overlay/${token}`)).json().hidden, true);
    const d = await anon.post(`/dock/overlay/${token}/visibility`, { json: { hidden: false } });
    assert.strictEqual(d.status, 200); assert.strictEqual(d.json().hidden, false);
    assert.strictEqual((await anon.post(`/dock/overlay/${'x'.repeat(30)}/alerts`, { json: { action: 'skip' } })).status, 404);
    const po = await U.client.get('/chat/popout'); assert.match(po.text, /data-ovc data-base="\/api\/overlay"/); assert.match(po.text, /name="csrf"/);
    const dk = await anon.get(`/dock/chat/${token}`); assert.ok(dk.text.includes(`data-base="/dock/overlay/${token}"`));
    assert.match((await U.client.get('/dashboard')).text, /id="ovc"/);
    // roles: editors everything; mods pause/resume/skip only
    assert.ok(perms.allowed('editor', 'POST', '/api/overlay/visibility')); assert.ok(perms.allowed('editor', 'POST', '/api/overlay/alerts'));
    assert.ok(perms.allowed('mod', 'POST', '/api/overlay/alerts')); assert.ok(!perms.allowed('mod', 'POST', '/api/overlay/visibility'));
    assert.ok(perms.allowed('mod', 'GET', '/api/overlay/control'));
  } finally { await app.close(); }
});
