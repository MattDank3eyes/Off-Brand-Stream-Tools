'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { validate, applyCatalog, tokenOk } = require('../src/store-config');

const TOKEN = 'store_manager_token_value_not_in_pages';
const FW = 'ptkn_page_secret_not_in_html';

function auth(token) {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
}
function fwFetch() {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const u = String(url);
    const ok = (body) => ({ ok: true, status: 200, async json() { return body; } });
    if (u.includes('/collections/shardscape/products')) {
      return ok({
        results: [
          { id: 'tee1', name: 'Shardscape Tee', slug: 'shardscape-tee', variants: [{ unitPrice: { value: 24, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/tee.png' }] },
          { id: 'hood1', name: '<script>alert(1)</script>', slug: 'hood', variants: [{ unitPrice: { value: 40, currency: 'USD' } }], images: [{ url: 'https://cdn.fourthwall.com/hood.png' }] },
        ],
        paging: { hasNextPage: false },
      });
    }
    if (u.includes('/v1/collections?')) return ok({ results: [{ id: 'c1', name: 'Shardscape', slug: 'shardscape', description: '' }], paging: { hasNextPage: false } });
    return { ok: false, status: 404, async text() { return 'no'; } };
  };
  return { fetchImpl, hits: () => calls };
}

test('store config validation rejects HTML and non-http URLs', () => {
  assert.strictEqual(tokenOk('abc', 'abc'), true);
  assert.strictEqual(tokenOk('abc', 'abd'), false);
  assert.strictEqual(tokenOk('', ''), false);
  const badTitle = validate({ hero: { title: '<script>alert(1)</script>', ctaLabel: 'Shop' } });
  assert.strictEqual(badTitle.error.includes('plain text'), true);
  const badUrl = validate({ hero: { title: 'Hi', ctaLabel: 'Shop', image: 'javascript:alert(1)' } });
  assert.match(badUrl.error, /hero image/);
  const badFeatured = validate({ hero: { title: 'Hi', ctaLabel: 'Shop' }, featured: ['javascript:alert(1)'] });
  assert.match(badFeatured.error, /featured/);
  const good = validate({
    open: false,
    announcement: 'Shardscape is live',
    hero: { title: 'Wear it', subtitle: 'Printed for you', image: 'https://cdn.example.com/banner.jpg', ctaLabel: 'Shop the store', ctaUrl: 'http://shop.example/x' },
    featured: ['tee1', 'https://shop.example/products/shardscape-tee'],
    products: { tee1: { hidden: false, badge: 'New', sort: 1 } },
  });
  assert.strictEqual(good.error, undefined);
  assert.strictEqual(good.value.open, false);
  assert.strictEqual(good.value.hero.image, 'https://cdn.example.com/banner.jpg');
  assert.strictEqual(good.value.products.tee1.badge, 'New');
});

test('applyCatalog: collection order, hidden products, badges, featured urls', () => {
  const catalog = {
    collections: [
      { name: 'OBST', slug: 'obst', products: [{ id: 'o1', slug: 'obst-mug', name: 'OBST Mug', image: '', price: '$12.00' }] },
      { name: 'Shardscape', slug: 'shardscape', products: [
        { id: 'tee1', slug: 'shardscape-tee', name: 'Tee', image: '', price: '$24.00' },
        { id: 'st1', slug: 'sticker', name: 'Sticker', image: '', price: '$4.00' },
      ] },
    ],
  };
  const config = validate({
    hero: { title: 'Shop', ctaLabel: 'Shop the store' },
    collections: { shardscape: { visible: true, order: 0 }, obst: { visible: false, order: 1 }, mattdank3eyes: { visible: true, order: 2 } },
    products: { st1: { hidden: true, badge: '', sort: 0 }, tee1: { hidden: false, badge: 'Limited', sort: 0 } },
    featured: ['https://mattdanks-store-front-shop.fourthwall.com/products/shardscape-tee'],
  }).value;
  const view = applyCatalog(catalog, config, 'https://mattdanks-store-front-shop.fourthwall.com/');
  assert.deepStrictEqual(view.collections.map((c) => c.key), ['shardscape']);
  assert.strictEqual(view.collections[0].products[0].badge, 'Limited');
  assert.ok(!view.collections[0].products.some((p) => p.name === 'Sticker'));
  assert.strictEqual(view.featured[0].url, 'https://mattdanks-store-front-shop.fourthwall.com/products/shardscape-tee');
  assert.ok(view.later.includes('OBST'));
  assert.ok(view.later.includes('MattDank3eyes'));
});

test('store API: no token, wrong token, right token, validation, audit, revert', async () => {
  const app = await startApp({ storeManagerToken: TOKEN, storeAdmins: ['alice'] });
  try {
    const anon = new Client(app.url);
    assert.strictEqual((await anon.get('/api/store/config')).status, 403);
    assert.strictEqual((await anon.req('PUT', '/api/store/config', { json: { announcement: 'x' }, headers: auth('nope') })).status, 403);
    const wrong = await anon.get('/api/store/audit', { headers: { authorization: 'Bearer wrong-token' } });
    assert.strictEqual(wrong.status, 403);
    assert.ok(!wrong.text.includes(TOKEN));
    const put = await anon.req('PUT', '/api/store/config', { json: { announcement: 'Hello from Eko', hero: { title: 'Shardscape', subtitle: 'Open', ctaLabel: 'Shop the store' } }, headers: auth(TOKEN) });
    assert.strictEqual(put.status, 200, put.text);
    assert.strictEqual(put.json().announcement, 'Hello from Eko');
    assert.strictEqual(put.json().version, 1);
    const injected = await anon.req('PUT', '/api/store/config', { json: { announcement: '<b>nope</b>', hero: { title: 'X', ctaLabel: 'Shop' } }, headers: auth(TOKEN) });
    assert.strictEqual(injected.status, 400);
    assert.match(injected.text, /plain text/);
    const jsUrl = await anon.req('PUT', '/api/store/config', { json: { hero: { title: 'X', ctaLabel: 'Shop', ctaUrl: 'javascript:alert(1)' } }, headers: auth(TOKEN) });
    assert.strictEqual(jsUrl.status, 400);
    const still = await anon.get('/api/store/config', { headers: auth(TOKEN) });
    assert.strictEqual(still.json().announcement, 'Hello from Eko');
    const patch = await anon.req('PATCH', '/api/store/products/tee1', { json: { badge: 'New', sort: 2 }, headers: auth(TOKEN) });
    assert.strictEqual(patch.status, 200, patch.text);
    assert.strictEqual(patch.json().product.badge, 'New');
    const badPatch = await anon.req('PATCH', '/api/store/products/tee1', { json: { badge: '<i>x</i>' }, headers: auth(TOKEN) });
    assert.strictEqual(badPatch.status, 400);
    assert.strictEqual((await anon.get('/api/store/config', { headers: auth(TOKEN) })).json().products.tee1.badge, 'New');
    await anon.req('PUT', '/api/store/config', { json: { announcement: 'Second', hero: { title: 'Shardscape', subtitle: 'Open', ctaLabel: 'Shop the store' }, products: { tee1: { hidden: false, badge: 'New', sort: 2 } } }, headers: auth(TOKEN) });
    const audit = await anon.get('/api/store/audit', { headers: auth(TOKEN) });
    assert.strictEqual(audit.status, 200);
    const entries = audit.json().entries;
    assert.ok(entries.length >= 2);
    assert.ok(entries.every((e) => e.actor === 'token' && e.ts && e.diff));
    assert.ok(!audit.text.includes(TOKEN));
    const back = await anon.req('POST', '/api/store/revert', { json: { version: 1 }, headers: auth(TOKEN) });
    assert.strictEqual(back.status, 200, back.text);
    assert.strictEqual(back.json().announcement, 'Hello from Eko');
    assert.ok(back.json().version > 2);
    const missing = await anon.req('POST', '/api/store/revert', { json: { version: 99 }, headers: auth(TOKEN) });
    assert.strictEqual(missing.status, 404);
    const after = await anon.get('/api/store/audit', { headers: auth(TOKEN) });
    assert.ok(after.json().entries.some((e) => e.action === 'revert'));
  } finally { await app.close(); }
});

test('/merch uses Fourthwall collections, and /admin/store is session admin only', async () => {
  const api = fwFetch();
  const app = await startApp({
    storeAdmins: ['alice'],
    storeManagerToken: TOKEN,
    merch: { fourthwallToken: FW, storeUrl: 'https://shop.example/shardscape' },
    fourthwallFetch: api.fetchImpl,
  });
  try {
    const anon = new Client(app.url);
    const page = await anon.get('/merch');
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('Coming soon'));
    assert.match(page.text, /id="mc-col-shardscape"/);
    assert.match(page.text, /Shardscape Tee/);
    assert.ok(page.text.includes('href="https://shop.example/products/shardscape-tee"'));
    assert.ok(page.text.includes('$24.00'));
    assert.ok(page.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!page.text.includes('<script>alert(1)</script>'));
    assert.ok(!page.text.includes(FW));
    assert.ok(!page.text.includes('<iframe'));
    assert.match(page.text, /OBST and MattDank3eyes are coming later/);
    assert.match(page.headers.get('content-security-policy') || '', /cdn\.fourthwall\.com/);
    const hits = api.hits();
    assert.strictEqual((await anon.get('/merch')).status, 200);
    assert.strictEqual(api.hits(), hits);
    assert.strictEqual((await anon.get('/admin/store')).status, 302);
    assert.strictEqual((await anon.get('/admin/store')).location, '/login');
    const bob = await newUser(app, 'bob');
    assert.strictEqual((await bob.client.get('/admin/store')).status, 403);
    const alice = await newUser(app, 'alice');
    const admin = await alice.client.get('/admin/store');
    assert.strictEqual(admin.status, 200, admin.text.slice(0, 200));
    assert.match(admin.text, /id="store-form"/);
    assert.match(admin.text, /data-pv="title"/);
    assert.match(admin.text, /store-admin\.js/);
    assert.match(admin.text, /Shardscape/);
    assert.match(admin.text, /OBST/);
    assert.match(admin.text, /MattDank3eyes/);
    const csrf = await alice.client.csrf('/admin/store');
    const saved = await alice.client.post('/admin/store', { form: { _csrf: csrf, open: 'on', hero_title: 'Desk title', hero_subtitle: 'From the desk', hero_cta_label: 'Shop the store', announcement: 'New drop', col_shardscape_visible: 'on', col_shardscape_order: '0', col_obst_visible: 'on', col_obst_order: '1', col_mattdank3eyes_visible: 'on', col_mattdank3eyes_order: '2' } });
    assert.strictEqual(saved.status, 303, saved.text);
    const again = await alice.client.get('/admin/store?saved=1');
    assert.match(again.text, /Saved/);
    assert.match(again.text, /value="Desk title"/);
    const live = await anon.get('/merch');
    assert.match(live.text, /Desk title/);
    assert.match(live.text, /New drop/);
    assert.ok(!live.text.includes('Edit store'));
    const asAlice = await alice.client.get('/merch');
    assert.match(asAlice.text, /href="\/admin\/store"/);
    await anon.req('PATCH', '/api/store/products/hood1', { json: { hidden: true }, headers: auth(TOKEN) });
    const hidden = await anon.get('/merch');
    assert.ok(!hidden.text.includes('alert(1)'));
    assert.match(hidden.text, /Shardscape Tee/);
  } finally { await app.close(); }
});

test('/merch stays a shop link when Fourthwall fails', async () => {
  const app = await startApp({
    merch: { fourthwallToken: FW },
    fourthwallFetch: async () => ({ ok: false, status: 503, async text() { return FW; } }),
  });
  try {
    const page = await new Client(app.url).get('/merch');
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('Coming soon'));
    assert.match(page.text, /Shop the store/);
    assert.match(page.text, /id="mc-shop-title"/);
    assert.ok(!page.text.includes('mc-grid'));
    assert.ok(!page.text.includes('<iframe'));
    assert.ok(!page.text.includes(FW));
    assert.ok(!/api error|internal error/i.test(page.text));
  } finally { await app.close(); }
});
