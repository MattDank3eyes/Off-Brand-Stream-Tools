'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { supportUrl, DEFAULT_SUPPORT_URL } = require('../src/support');

test('support page: public, links to the configured Stripe link, nav + footer links', async () => {
  assert.strictEqual(supportUrl({}), DEFAULT_SUPPORT_URL);
  assert.strictEqual(supportUrl({ SUPPORT_URL: 'https://buy.stripe.com/test_abc' }), 'https://buy.stripe.com/test_abc');
  assert.strictEqual(supportUrl({ SUPPORT_URL: 'javascript:alert(1)' }), DEFAULT_SUPPORT_URL);
  const app = await startApp();
  try {
    const p = await new Client(app.url).get('/support');
    assert.strictEqual(p.status, 200);
    assert.ok(p.text.includes(`href="${DEFAULT_SUPPORT_URL}"`)); assert.match(p.text, /Support the project/);
    const U = await newUser(app, 'sup');
    const d = (await U.client.get('/dashboard')).text;
    assert.match(d, /class="nav-support" href="\/support"/); assert.match(d, /site-footer[^]*href="\/support"/);
  } finally { await app.close(); }
});
