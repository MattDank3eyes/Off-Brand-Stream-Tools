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
