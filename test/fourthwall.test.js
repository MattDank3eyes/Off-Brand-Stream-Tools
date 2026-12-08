'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createFourthwallClient, imageUrl, CACHE_TTL_MS } = require('../src/fourthwall');
const { startApp, Client } = require('../testlib/helpers');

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
  assert.ok(!calls.some((c) => c.url.includes('/collections/all/products')), 'all is not fetched when a named collection has products');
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
  const proxy = 'https://imgproxy.fourthwall.dev/sig_abc-XYZ/w:720/sm:1/enc/AaBb/cc_Dd.png';
  assert.strictEqual(imageUrl(proxy, TOKEN), proxy);
  assert.strictEqual(imageUrl('http://imgproxy.fourthwall.dev/sig/w:720/sm:1/enc/a.png', TOKEN), '');
  assert.strictEqual(imageUrl('https://imgproxy.fourthwall.dev.evil.com/a.png', TOKEN), '');
  assert.strictEqual(imageUrl(proxy + '?storefront_token=' + TOKEN, TOKEN), proxy);
  assert.strictEqual(imageUrl(proxy + TOKEN, TOKEN), '');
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

test('fourthwall client: empty shardscape falls back to all and groups Shardscape products by name', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes('/collections/shardscape/products')) return ok({ results: [], paging: { hasNextPage: false, elementsTotal: 0 } });
    if (u.includes('/collections/all/products')) {
      return ok({
        results: [
          { id: 'sticker1', name: 'Shardscape Sticker', slug: 'shardscape-sticker', variants: [{ unitPrice: { value: 5, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/sticker.png' }] },
          { id: 'hood1', name: 'Shardscape Logo Hoodie', slug: 'shardscape-logo-hoodie', variants: [{ unitPrice: { value: 52, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/hoodie.png' }] },
          { id: 'tee1', name: 'Shardscape Logo Tee', slug: 'shardscape-logo-tee', variants: [{ unitPrice: { value: 28, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/tee.png' }] },
        ],
        paging: { hasNextPage: false, elementsTotal: 3 },
      });
    }
    if (u.includes('/v1/collections?')) {
      return ok({
        results: [
          { id: 'col_shard', name: 'Shardscape', slug: 'shardscape', description: '' },
          { id: 'col_all', name: 'All', slug: 'all', description: '' },
        ],
        paging: { hasNextPage: false },
      });
    }
    return fail(404);
  };
  const r = await createFourthwallClient({ token: TOKEN, fetchImpl }).listCollections();
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.collections.length, 1);
  assert.strictEqual(r.collections[0].slug, 'shardscape');
  assert.strictEqual(r.collections[0].name, 'Shardscape');
  assert.deepStrictEqual(r.collections[0].products.map((p) => p.name), ['Shardscape Sticker', 'Shardscape Logo Hoodie', 'Shardscape Logo Tee']);
  assert.ok(r.collections.every((c) => c.products.length && c.slug !== 'all'));
  assert.ok(calls.some((u) => u.includes('/collections/shardscape/products')));
  assert.ok(calls.some((u) => u.includes('/collections/all/products')));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test('fourthwall client: all-catalog products group by tag when the name does not say the collection', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/collections/shardscape/products') || u.includes('/collections/obst/products')) return ok({ results: [], paging: { hasNextPage: false } });
    if (u.includes('/collections/all/products')) {
      return ok({
        results: [
          { id: 'mug1', name: 'Logo Mug', slug: 'logo-mug', tags: ['OBST'], variants: [{ unitPrice: { value: 16, currency: 'USD' } }] },
          { id: 'pin1', name: 'Enamel Pin', slug: 'enamel-pin', tags: [{ name: 'MattDank3eyes' }], variants: [{ unitPrice: { value: 8, currency: 'USD' } }] },
        ],
        paging: { hasNextPage: false },
      });
    }
    return ok({
      results: [
        { id: 'c1', name: 'Shardscape', slug: 'shardscape', description: '' },
        { id: 'c2', name: 'OBST', slug: 'obst', description: '' },
        { id: 'c3', name: 'All', slug: 'all', description: '' },
      ],
      paging: { hasNextPage: false },
    });
  };
  const r = await createFourthwallClient({ token: TOKEN, fetchImpl }).listCollections();
  assert.deepStrictEqual(r.collections.map((c) => c.slug), ['obst', 'mattdank3eyes']);
  assert.deepStrictEqual(r.collections.map((c) => c.products.map((p) => p.name)), [['Logo Mug'], ['Enamel Pin']]);
});

test('/merch shows the three Shardscape products when only the all collection has them', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    const body = (results) => ({ ok: true, status: 200, async json() { return { results, paging: { hasNextPage: false } }; } });
    if (u.includes('/collections/shardscape/products')) return body([]);
    if (u.includes('/collections/all/products')) {
      return body([
        { id: 'sticker1', name: 'Shardscape Sticker', slug: 'shardscape-sticker', variants: [{ unitPrice: { value: 5, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/sticker.png' }] },
        { id: 'hood1', name: 'Shardscape Logo Hoodie', slug: 'shardscape-logo-hoodie', variants: [{ unitPrice: { value: 52, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/hoodie.png' }] },
        { id: 'tee1', name: 'Shardscape Logo Tee', slug: 'shardscape-logo-tee', variants: [{ unitPrice: { value: 28, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/tee.png' }] },
      ]);
    }
    if (u.includes('/v1/collections?')) return body([{ id: 'col_shard', name: 'Shardscape', slug: 'shardscape' }, { id: 'col_all', name: 'All', slug: 'all' }]);
    return { ok: false, status: 404, async text() { return 'no'; } };
  };
  const app = await startApp({ merch: { fourthwallToken: TOKEN, storeUrl: 'https://mattdanks-store-front-shop.fourthwall.com/' }, fourthwallFetch: fetchImpl });
  try {
    const page = await new Client(app.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /id="mc-col-shardscape"/);
    assert.strictEqual(page.text.match(/id="mc-col-/g).length, 1);
    for (const name of ['Shardscape Sticker', 'Shardscape Logo Hoodie', 'Shardscape Logo Tee']) assert.ok(page.text.includes(name), name);
    assert.ok(page.text.includes('href="https://mattdanks-store-front-shop.fourthwall.com/products/shardscape-sticker"'));
    assert.ok(!page.text.includes('>All<'));
    assert.ok(!page.text.includes(TOKEN));
    assert.match(page.text, /src="https:\/\/cdn\.fourthwall\.com\/sticker\.png"/);
  } finally { await app.close(); }
});

test('/merch keeps a signed imgproxy photo URL and allows it in img-src', async () => {
  const photo = 'https://imgproxy.fourthwall.dev/g6WZw9ZEsARbVzPrN8SNEPdTtEWD-0cLFVy0nRg2m9w/w:720/sm:1/enc/FwsYyxUSa__gjAtu/photo.webp';
  const fetchImpl = async (url) => {
    const u = String(url);
    const body = (results) => ({ ok: true, status: 200, async json() { return { results, paging: { hasNextPage: false } }; } });
    if (u.includes('/collections/shardscape/products')) return body([]);
    if (u.includes('/collections/all/products')) {
      return body([{ id: 'sticker1', name: 'Shardscape Sticker', slug: 'shardscape-sticker', variants: [{ unitPrice: { value: 5, currency: 'USD' } }], images: [{ url: photo, transformedUrl: photo }] }]);
    }
    if (u.includes('/v1/collections?')) return body([{ id: 'col_shard', name: 'Shardscape', slug: 'shardscape' }, { id: 'col_all', name: 'All', slug: 'all' }]);
    return { ok: false, status: 404, async text() { return 'no'; } };
  };
  const app = await startApp({ merch: { fourthwallToken: TOKEN }, fourthwallFetch: fetchImpl });
  try {
    const page = await new Client(app.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('src="' + photo + '"'));
    assert.match(page.text, /referrerpolicy="no-referrer"/);
    assert.match(page.headers.get('content-security-policy') || '', /https:\/\/imgproxy\.fourthwall\.dev/);
    assert.ok(!page.text.includes('class="mc-ph"'), 'photo replaces the letter placeholder');
  } finally { await app.close(); }
});
