'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');

test('pop-out chat: signed-in page, token dock, dashboard button, settings dock note', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'pop');
    const token = U.refresh().overlay_token;
    const anon = new Client(app.url);
    const r = await anon.get('/chat/popout');
    assert.ok([302, 303].includes(r.status), 'login required');
    const p = await U.client.get('/chat/popout');
    assert.strictEqual(p.status, 200); assert.match(p.text, /popout\.js/); assert.match(p.text, /data-token=""/);
    assert.match(p.headers.get('content-security-policy'), /script-src 'self';/);
    const d = await anon.get(`/dock/chat/${token}`);
    assert.strictEqual(d.status, 200); assert.ok(d.text.includes(`data-token="${token}"`)); assert.match(d.text, /id="po-copyall"/);
    assert.strictEqual((await anon.get('/dock/chat/' + 'y'.repeat(30))).status, 404);
    assert.match((await U.client.get('/dashboard')).text, /href="\/chat\/popout"[^>]*data-popout/);
    const s = (await U.client.get('/settings')).text;
    assert.match(s, /Custom Browser Docks/); assert.ok(s.includes(`/dock/chat/${token}`));
  } finally { await app.close(); }
});
