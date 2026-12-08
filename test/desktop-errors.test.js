'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client } = require('../testlib/helpers');

test('a signed-in account can store a desktop error and read it, and a stranger cannot', async () => {
  const app = await startApp();
  try {
    const owner = new Client(app.url);
    const signed = await owner.signup('deskowner', 'deskowner@example.com');
    assert.ok(signed.status === 302 || signed.status === 303);
    const csrf = await owner.csrf('/dashboard');
    const posted = await owner.post('/api/desktop/errors', {
      headers: { 'x-csrf-token': csrf },
      json: { events: [{ source: 'renderer', message: 'buttons dead', stack: 'rtmp://live.example/app/secretKey', at: Date.now() }] },
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json().stored, 1);
    const page = await owner.get('/admin/desktop-errors');
    assert.equal(page.status, 200);
    assert.match(page.text, /buttons dead/);
    assert.doesNotMatch(page.text, /secretKey/);
    const stranger = new Client(app.url);
    assert.equal((await stranger.post('/api/desktop/errors', { json: { events: [] } })).status, 401);
    assert.ok([302, 303].includes((await stranger.get('/admin/desktop-errors')).status));
  } finally { await app.close(); }
});
