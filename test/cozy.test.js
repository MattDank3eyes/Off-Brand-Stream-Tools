'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');

test('chat density toggle is saved per user and renders on dashboard + chat page; side panel is collapsible', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'cozyuser'); const B = await newUser(app, 'cozyother');
    let c = (await A.client.get('/dashboard/chat')).text;
    assert.match(c, /class="chat-page"/); assert.match(c, /data-side-toggle/); assert.match(c, /density-cozy/); assert.match(c, /cozy\.js/);
    const csrf = /name="csrf" content="([^"]+)"/.exec(c)[1];
    const r = await A.client.post('/api/prefs/density', { json: { density: 'compact' }, headers: { 'X-CSRF-Token': csrf } });
    assert.strictEqual(r.status, 200);
    assert.match((await A.client.get('/dashboard/chat')).text, /chat-log mc-log density-compact/);
    assert.match((await A.client.get('/dashboard')).text, /dash-chat density-compact/);
    assert.match((await B.client.get('/dashboard')).text, /dash-chat density-cozy/, 'per user');
    const bad = await A.client.post('/api/prefs/density', { json: { density: 'cozy' } }); assert.notStrictEqual(bad.status, 200, 'CSRF required');
  } finally { await app.close(); }
});
