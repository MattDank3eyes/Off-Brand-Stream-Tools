'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');

test('Refresh connection is on each expiring platform and does not require a disconnect', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'connrefresh');
    const settings = await A.client.get('/settings');
    assert.match(settings.text, /connection-refresh\.js/);
    const dash = await A.client.get('/dashboard');
    assert.match(dash.text, /connection-refresh\.js/);
    const status = await A.client.get('/api/connections', { headers: { Accept: 'application/json' } });
    assert.strictEqual(status.status, 200);
    const body = status.json();
    for (const platform of ['kick', 'twitch', 'youtube', 'x', 'rumble']) {
      assert.strictEqual(body.platforms[platform].state, 'not_connected', platform);
      assert.strictEqual(body.platforms[platform].label, 'not connected');
    }
    const refreshed = await A.client.post('/api/connections/refresh', { json: { platform: 'x' }, headers: { 'x-csrf-token': A.csrf } });
    assert.strictEqual(refreshed.status, 200);
    assert.strictEqual(refreshed.json().needsReconnect, false);
    assert.doesNotMatch(refreshed.json().error || '', /disconnect/i);
  } finally { await app.close(); }
});
