'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { merchStoreUrl, DEFAULT_MERCH_STORE_URL, merchPage, settingsFromEnv } = require('../src/merch');
const { allowed } = require('../src/team-perms');

const TOKEN = 'pf_route_secret_not_in_html';
const STORE = 'https://shop.example/shardscape';

function ok(body) {
  return { ok: true, status: 200, async json() { return body; } };
}
function catalogFetch() {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const u = String(url);
    if (/\/sync\/products\/7$/.test(u)) return ok({ code: 200, result: { sync_variants: [{ retail_price: '24.00', currency: 'USD' }] } });
    if (u.includes('/sync/products?')) {
      return ok({ code: 200, result: [{ id: 7, name: 'Shardscape Tee', thumbnail_url: 'https://files.cdn.printful.com/files/tee.png', is_ignored: false }], paging: { total: 1, offset: 0, limit: 100 } });
    }
    if (u.includes('/product-templates?')) {
      return ok({
        code: 200,
        result: { items: [
          { id: 1, title: 'Shardscape Tee', mockup_file_url: 'https://files.cdn.printful.com/files/tee.png' },
          { id: 2, title: '<script>alert(1)</script>', mockup_file_url: 'https://files.cdn.printful.com/files/x.png' },
          { id: 3, title: 'Shardscape Hoodie', mockup_file_url: 'https://files.cdn.printful.com/files/hoodie.png' },
        ] },
        paging: { total: 3, offset: 0, limit: 100 },
      });
    }
    return { ok: false, status: 404, async text() { return 'missing'; } };
  };
  return { fetchImpl, hits: () => calls };
}

test('merch store URL: https only, default otherwise', () => {
  assert.strictEqual(settingsFromEnv({}).open, true);
  assert.strictEqual(settingsFromEnv({ MERCH_STORE_OPEN: 'false' }).open, false);
  assert.strictEqual(merchStoreUrl(''), DEFAULT_MERCH_STORE_URL);
  assert.strictEqual(merchStoreUrl('https://mattdanks-store-front-shop.fourthwall.com/extra'), 'https://mattdanks-store-front-shop.fourthwall.com/extra');
  assert.strictEqual(merchStoreUrl('javascript:alert(1)'), DEFAULT_MERCH_STORE_URL);
  assert.strictEqual(merchStoreUrl('http://example.com/shop'), DEFAULT_MERCH_STORE_URL);
  assert.strictEqual(merchStoreUrl('https://user:pass@example.com/shop'), DEFAULT_MERCH_STORE_URL);
});

test('/merch is public, open by default, and linked from the public nav and footers', async () => {
  let called = 0;
  const app = await startApp({ printfulFetch: async () => { called++; throw new Error('should not be called'); } });
  try {
    assert.strictEqual(allowed('editor', 'GET', '/merch'), true);
    assert.strictEqual(allowed('mod', 'GET', '/merch'), true);
    const page = await new Client(app.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /<title>Merch - Off-Brand Stream Tools<\/title>/);
    assert.ok(!page.text.includes('Coming soon'));
    assert.match(page.text, /id="mc-shop-title"/);
    assert.match(page.text, /Shop the store/);
    assert.ok(page.text.includes(`href="${DEFAULT_MERCH_STORE_URL}"`));
    assert.match(page.text, /target="_blank"/);
    assert.match(page.text, /rel="noopener noreferrer"/);
    assert.match(page.text, /class="anon-merch" href="\/merch" aria-current="page"/);
    assert.match(page.text, /<footer class="site-footer[^"]*"[^>]*>[\s\S]*?<a href="\/merch" aria-current="page">Merch<\/a>/);
    assert.ok(!page.text.includes('mc-grid'), 'no product grid without a token');
    assert.ok(!/api error|printful/i.test(page.text));
    assert.strictEqual(called, 0);
    const home = await new Client(app.url).get('/');
    assert.match(home.text, /<footer class="lp-foot">[\s\S]*?<a href="\/merch">Merch<\/a>/);
    assert.match(home.text, /site-footer[\s\S]*href="\/merch"/);
    assert.match(home.text, /class="anon-merch" href="\/merch"/);
    const U = await newUser(app, 'merchfan');
    const dash = await U.client.get('/dashboard');
    const nav = dash.text.match(/<nav id="site-nav"[\s\S]*?<\/nav>/)[0];
    assert.strictEqual(nav.match(/<a href="([^"]+)"/)[1], '/dashboard');
    assert.match(nav, /class="nav-merch" href="\/merch"/);
    assert.match(dash.text, /site-footer[\s\S]*href="\/merch"/);
    const mine = await U.client.get('/merch');
    assert.strictEqual(mine.status, 200);
    assert.match(mine.text, /class="nav-merch on" href="\/merch" aria-current="page"/);
  } finally { await app.close(); }
});

test('/merch: open flag, custom store URL, and a bad URL falls back', async () => {
  const open = await startApp({ merch: { open: true } });
  try {
    const page = await new Client(open.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('Coming soon'));
    assert.ok(page.text.includes(`href="${DEFAULT_MERCH_STORE_URL}"`));
    assert.match(page.text, /Shop the store/);
  } finally { await open.close(); }
  const custom = await startApp({ merch: { storeUrl: STORE, open: false } });
  try {
    const page = await new Client(custom.url).get('/merch');
    assert.match(page.text, /Coming soon/);
    assert.ok(page.text.includes(`href="${STORE}"`));
    assert.ok(!page.text.includes(DEFAULT_MERCH_STORE_URL));
  } finally { await custom.close(); }
  const bad = await startApp({ merch: { storeUrl: 'javascript:alert(1)' } });
  try {
    const page = await new Client(bad.url).get('/merch');
    assert.ok(page.text.includes(`href="${DEFAULT_MERCH_STORE_URL}"`));
    assert.ok(!page.text.includes('javascript:'));
  } finally { await bad.close(); }
});

test('/merch renders the Printful grid and keeps the token off the page', async () => {
  const api = catalogFetch();
  const app = await startApp({
    merch: { printfulToken: TOKEN, storeUrl: STORE, open: false },
    printfulFetch: api.fetchImpl,
  });
  try {
    const page = await new Client(app.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /Coming soon/);
    assert.match(page.text, /id="mc-print"/);
    assert.match(page.text, /Shardscape Tee/);
    assert.match(page.text, /Shardscape Hoodie/);
    assert.ok(page.text.includes('From $24.00') || page.text.includes('$24.00'));
    assert.match(page.text, /src="https:\/\/files\.cdn\.printful\.com\/files\/tee\.png"/);
    assert.ok(page.text.includes(`href="${STORE}"`));
    assert.match(page.text, /aria-label="Shop Shardscape Tee"/);
    assert.ok(page.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!page.text.includes('<script>alert(1)</script>'));
    assert.ok(!page.text.includes(TOKEN));
    assert.match(page.headers.get('content-security-policy'), /img-src[^;]*files\.cdn\.printful\.com/);
    const hits = api.hits();
    const again = await new Client(app.url).get('/merch');
    assert.strictEqual(again.status, 200);
    assert.strictEqual(api.hits(), hits, 'second view uses the 10 minute cache');
    assert.ok(!again.text.includes(TOKEN));
  } finally { await app.close(); }
});

test('/merch stays quiet when Printful fails', async () => {
  const app = await startApp({
    merch: { printfulToken: TOKEN },
    printfulFetch: async () => ({ ok: false, status: 503, async text() { return TOKEN; } }),
  });
  try {
    const page = await new Client(app.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('Coming soon'));
    assert.match(page.text, /Shop the store/);
    assert.ok(!page.text.includes('mc-grid'));
    assert.ok(!page.text.includes(TOKEN));
    assert.ok(!/api error|internal error/i.test(page.text));
    assert.ok(!/printful/i.test(page.headers.get('content-security-policy')));
  } finally { await app.close(); }
});

test('merch page escapes a hostile product and drops a non-Printful image', () => {
  const html = merchPage({
    user: null, csrf: '', open: false, storeUrl: STORE,
    printful: [{ name: '<img src=x onerror=alert(1)>', image: 'https://evil.example/a.png', price: '<b>1</b>', url: STORE }],
  });
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('evil.example'));
  assert.ok(!html.includes('<b>1</b>'));
  assert.ok(html.includes(`href="${STORE}"`));
});
