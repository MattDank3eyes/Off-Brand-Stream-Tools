'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createFourthwallClient, imageUrl, CACHE_TTL_MS } = require('../src/fourthwall');

const TOKEN = 'ptkn_test_token_do_not_leak';

function ok(body) {
  return { ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
}
function fail(status) {
  return { ok: false, status, async text() { return 'nope ' + TOKEN; }, async json() { return {}; } };
}

test('fourthwall client: collections and products, price, image, no token in the result', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    assert.ok(!u.includes('<'));
    if (u.includes('/collections/shardscape/products')) {
      return ok({
        results: [
          { id: 'tee1', name: 'Shardscape Tee', slug: 'shardscape-tee', variants: [{ unitPrice: { value: 24, currency: 'USD' } }, { unitPrice: { value: 28, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/tee.png?storefront_token=' + TOKEN }] },
          { id: 'hid1', name: 'Secret', slug: 'secret', access: { type: 'ARCHIVED' }, variants: [{ unitPrice: { value: 5, currency: 'USD' } }] },
        ],
        paging: { hasNextPage: false },
      });
    }
    if (u.includes('/collections/obst/products')) return ok({ results: [{ id: 'mug1', name: 'OBST Mug', slug: 'obst-mug', variants: [{ unitPrice: { value: 16, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/mug.png' }] }], paging: { hasNextPage: false } });
    if (u.includes('/v1/collections?')) {
      return ok({
        results: [
          { id: 'c1', name: 'Shardscape', slug: 'shardscape', description: '' },
          { id: 'c2', name: 'OBST', slug: 'obst', description: '' },
          { id: 'c3', name: 'All', slug: 'all', description: '' },
        ],
        paging: { hasNextPage: false },
      });
    }
    return fail(404);
  };
  const client = createFourthwallClient({ token: TOKEN, fetchImpl });
  const r = await client.listCollections();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cached, false);
  assert.deepStrictEqual(r.collections.map((c) => c.slug), ['shardscape', 'obst']);
  assert.strictEqual(r.collections[0].products[0].price, 'From $24.00');
  assert.strictEqual(r.collections[0].products[0].image, 'https://cdn.fourthwall.com/tee.png');
  assert.ok(!r.collections[0].products.some((p) => p.name === 'Secret'));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  for (const c of calls) {
    assert.ok(c.url.includes('storefront_token=' + TOKEN));
    assert.strictEqual(c.init.redirect, 'manual');
    assert.ok(!c.init.headers || !c.init.headers.Authorization);
  }
  assert.strictEqual(imageUrl('http://cdn.fourthwall.com/a.png', TOKEN), '');
  assert.strictEqual(imageUrl('https://evil.example/a.png', TOKEN), '');
});

test('fourthwall client: missing token never calls the API', async () => {
  let called = 0;
  const r = await createFourthwallClient({ token: '  ', fetchImpl: async () => { called++; return fail(500); } }).listCollections();
  assert.deepStrictEqual(r, { ok: false, reason: 'missing_token', collections: [] });
  assert.strictEqual(called, 0);
});

test('fourthwall client: API error is not cached and hides the token', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return fail(500); };
  const client = createFourthwallClient({ token: TOKEN, fetchImpl });
  const r = await client.listCollections();
  assert.strictEqual(r.reason, 'api_error');
  assert.deepStrictEqual(r.collections, []);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  await client.listCollections();
  assert.ok(calls >= 2);
  const thrown = await createFourthwallClient({ token: TOKEN, fetchImpl: async () => { throw new Error('boom ' + TOKEN); } }).listCollections();
  assert.strictEqual(thrown.reason, 'api_error');
  assert.ok(!JSON.stringify(thrown).includes(TOKEN));
});

test('fourthwall client: cache lasts 10 minutes', async () => {
  let now = 5_000;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const u = String(url);
    if (u.includes('/products')) return ok({ results: [{ id: 'st1', name: 'Sticker', slug: 'sticker', variants: [{ unitPrice: { value: 4, currency: 'USD' } }] }], paging: { hasNextPage: false } });
    return ok({ results: [{ id: 'c', name: 'Shardscape', slug: 'shardscape', description: '' }], paging: { hasNextPage: false } });
  };
  const client = createFourthwallClient({ token: TOKEN, fetchImpl, now: () => now });
  const first = await client.listCollections();
  assert.strictEqual(first.cached, false);
  assert.strictEqual(first.collections[0].products[0].name, 'Sticker');
  const mid = calls;
  assert.strictEqual((await client.listCollections()).cached, true);
  assert.strictEqual(calls, mid);
  now += CACHE_TTL_MS;
  assert.strictEqual((await client.listCollections()).cached, false);
  assert.strictEqual(calls, mid * 2);
  assert.strictEqual(CACHE_TTL_MS, 10 * 60 * 1000);
});
