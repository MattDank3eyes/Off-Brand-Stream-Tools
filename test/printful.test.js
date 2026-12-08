'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createPrintfulClient, imageUrl, CACHE_TTL_MS } = require('../src/printful');

const TOKEN = 'pf_test_token_do_not_leak';

function ok(body) {
  return { ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
}
function fail(status, body = 'nope') {
  return { ok: false, status, async text() { return body; }, async json() { return { code: status }; } };
}

function catalog({ sync = [], templates = [], detail } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (/\/sync\/products\/\d+$/.test(u)) {
      const id = u.slice(u.lastIndexOf('/') + 1);
      const variants = detail ? detail(id) : [{ retail_price: '24.00', currency: 'USD' }];
      return ok({ code: 200, result: { sync_variants: variants } });
    }
    if (u.includes('/sync/products?')) return ok({ code: 200, result: sync, paging: { total: sync.length, offset: 0, limit: 100 } });
    if (u.includes('/product-templates?')) {
      return ok({ code: 200, result: { items: templates }, paging: { total: templates.length, offset: 0, limit: 100 } });
    }
    return fail(404);
  };
  return { calls, fetchImpl };
}

test('printful client: sync products and templates, with price where the detail call has one', async () => {
  const { calls, fetchImpl } = catalog({
    sync: [
      { id: 1, name: 'Shardscape Tee', thumbnail_url: 'https://files.cdn.printful.com/files/tee.png', is_ignored: false },
      { id: 2, name: 'Ignored poster', thumbnail_url: 'https://files.cdn.printful.com/files/x.png', is_ignored: true },
    ],
    templates: [
      { id: 10, title: 'Shardscape Tee', mockup_file_url: 'https://files.cdn.printful.com/files/tee-mock.png' },
      { id: 11, title: 'Shardscape Hoodie', mockup_file_url: 'https://printful-upload.s3-accelerate.amazonaws.com/hoodie.png' },
      { id: 12, title: 'Shardscape Sticker', mockup_file_url: 'javascript:alert(1)' },
      { id: 13, title: 'Shardscape Mug', mockup_file_url: 'https://files.printful.com/mug.png' },
    ],
    detail(id) {
      if (id === '1') return [{ retail_price: '24.00', currency: 'USD' }, { retail_price: '28.00', currency: 'USD' }];
      return [];
    },
  });
  const client = createPrintfulClient({ token: TOKEN, fetchImpl });
  const r = await client.listProducts();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cached, false);
  const names = r.products.map((p) => p.name);
  assert.deepStrictEqual(names, ['Shardscape Tee', 'Shardscape Hoodie', 'Shardscape Sticker', 'Shardscape Mug']);
  const tee = r.products[0];
  assert.strictEqual(tee.price, 'From $24.00');
  assert.strictEqual(tee.image, 'https://files.cdn.printful.com/files/tee.png');
  assert.strictEqual(r.products[1].image, 'https://printful-upload.s3-accelerate.amazonaws.com/hoodie.png');
  assert.strictEqual(r.products[2].image, '');
  assert.ok(r.products[2].price === '');
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  for (const c of calls) {
    assert.ok(!c.url.includes(TOKEN), c.url);
    assert.strictEqual(c.init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.strictEqual(c.init.redirect, 'manual');
    assert.strictEqual(c.init.headers['X-PF-Store-Id'], undefined);
  }
  assert.ok(calls.some((c) => c.url.endsWith('/sync/products/1')));
});

test('printful client: missing token never calls the API', async () => {
  let called = 0;
  const client = createPrintfulClient({ token: '   ', fetchImpl: async () => { called++; return fail(500); } });
  const r = await client.listProducts();
  assert.deepStrictEqual(r, { ok: false, reason: 'missing_token', products: [] });
  assert.strictEqual(called, 0);
  const again = await client.listProducts();
  assert.strictEqual(again.reason, 'missing_token');
  assert.strictEqual(called, 0);
});

test('printful client: API error hides products and does not cache the failure', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return fail(500, 'secret ' + TOKEN); };
  const client = createPrintfulClient({ token: TOKEN, fetchImpl });
  const r = await client.listProducts();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'api_error');
  assert.deepStrictEqual(r.products, []);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  const again = await client.listProducts();
  assert.strictEqual(again.reason, 'api_error');
  assert.ok(calls >= 4, 'failure is not cached, both endpoints were retried');
  const thrown = createPrintfulClient({ token: TOKEN, fetchImpl: async () => { throw new Error('boom ' + TOKEN); } });
  const net = await thrown.listProducts();
  assert.strictEqual(net.reason, 'api_error');
  assert.ok(!JSON.stringify(net).includes(TOKEN));
});

test('printful client: a template list still shows when sync products fail', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/sync/products')) return fail(400);
    if (u.includes('/product-templates')) return ok({ code: 200, result: { items: [{ id: 3, title: 'Shardscape Sticker', mockup_file_url: 'https://files.cdn.printful.com/s.png' }] }, paging: { total: 1, offset: 0, limit: 100 } });
    return fail(404);
  };
  const r = await createPrintfulClient({ token: TOKEN, fetchImpl }).listProducts();
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.products.map((p) => p.name), ['Shardscape Sticker']);
  assert.strictEqual(r.products[0].price, '');
});

test('printful client: cache lasts 10 minutes', async () => {
  let now = 1_000_000;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const u = String(url);
    if (u.includes('/sync/products?')) return ok({ code: 200, result: [], paging: { total: 0, offset: 0, limit: 100 } });
    if (u.includes('/product-templates?')) return ok({ code: 200, result: { items: [{ id: 1, title: 'Shardscape Mug', mockup_file_url: 'https://files.printful.com/m.png' }] }, paging: { total: 1, offset: 0, limit: 100 } });
    return fail(404);
  };
  const client = createPrintfulClient({ token: TOKEN, fetchImpl, now: () => now });
  const first = await client.listProducts();
  assert.strictEqual(first.cached, false);
  assert.strictEqual(first.products[0].name, 'Shardscape Mug');
  const mid = calls;
  assert.strictEqual(mid, 2);
  const second = await client.listProducts();
  assert.strictEqual(second.cached, true);
  assert.strictEqual(calls, mid);
  now += CACHE_TTL_MS - 1;
  const still = await client.listProducts();
  assert.strictEqual(still.cached, true);
  assert.strictEqual(calls, mid);
  now += 1;
  const third = await client.listProducts();
  assert.strictEqual(third.cached, false);
  assert.strictEqual(calls, mid + 2);
  assert.strictEqual(CACHE_TTL_MS, 10 * 60 * 1000);
});

test('printful client: store id header is sent only when set, and a failed price lookup still keeps the product', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (/\/sync\/products\/\d+$/.test(u)) return fail(502);
    if (u.includes('/sync/products?')) return ok({ code: 200, result: [{ id: 9, name: 'Shardscape Tee', thumbnail_url: 'https://evil.example/tee.png', is_ignored: false }], paging: { total: 1, offset: 0, limit: 100 } });
    if (u.includes('/product-templates?')) return ok({ code: 200, result: { items: [] }, paging: { total: 0, offset: 0, limit: 100 } });
    return fail(404);
  };
  const r = await createPrintfulClient({ token: TOKEN, storeId: ' 42 ', fetchImpl }).listProducts();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.products.length, 1);
  assert.strictEqual(r.products[0].name, 'Shardscape Tee');
  assert.strictEqual(r.products[0].price, '');
  assert.strictEqual(r.products[0].image, '');
  assert.ok(calls.every((c) => c.init.headers['X-PF-Store-Id'] === '42'));
  assert.strictEqual(imageUrl('http://files.printful.com/a.png'), '');
  assert.strictEqual(imageUrl('https://files.cdn.printful.com/a.png'), 'https://files.cdn.printful.com/a.png');
  assert.strictEqual(imageUrl('https://a.b.printful.com/a.png'), '');
});
