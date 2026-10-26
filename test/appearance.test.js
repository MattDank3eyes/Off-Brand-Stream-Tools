'use strict';
// Custom tip/profile page background: patterns, uploaded image, colors, readability guards, theme.css output.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const A = require('../src/appearance');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const upload = (U, kind, body) => U.client.post(`/api/media?kind=${kind}`, { body, headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': U.csrf } });

test('appearance: validation guards readability', () => {
  const ok = { bg_kind: 'pattern', bg_pattern: 'dots', bg_color: '#120f1f', accent: '#9b7bff', bg_scrim: 'medium' };
  assert.deepStrictEqual(A.validateAppearance(ok, { hasImage: false }).value.page_bg, { kind: 'pattern', pattern: 'dots', color: '#120f1f', scrim: 'medium' });
  assert.match(A.validateAppearance({ ...ok, bg_color: '#ffffff' }, {}).error, /too light/);
  assert.match(A.validateAppearance({ ...ok, accent: '#050505' }, {}).error, /too dark/);
  assert.match(A.validateAppearance({ ...ok, bg_pattern: 'x;}body{' }, {}).error, /pattern/);
  assert.match(A.validateAppearance({ ...ok, bg_kind: 'image' }, { hasImage: false }).error, /Upload/);
  assert.match(A.validateAppearance({ ...ok, bg_color: 'red' }, {}).error, /#rrggbb/);
  for (const k of Object.keys(A.PATTERNS)) assert.ok(!/[<>"]|url\(/.test(A.PATTERNS[k].css), k);
});

test('appearance: settings save, image upload, theme.css, remove', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'bgal');
    const page = await U.client.get('/settings/profile');
    assert.match(page.text, /id="appearance"/); assert.match(page.text, /bgp-aurora/);
    let r = await U.settings('/settings/appearance', { bg_kind: 'pattern', bg_pattern: 'waves', bg_color: '#0b1520', accent: '#22c7ff', bg_scrim: 'medium' });
    assert.strictEqual(r.status, 303);
    const css = async () => (await new Client(app.url).get('/tip/bgal/theme.css')).text;
    let c = await css();
    assert.match(c, /--accent:#22c7ff/); assert.match(c, /--bg:#0b1520/); assert.match(c, /radial-gradient\(circle at 100% 50%/);
    assert.strictEqual((await U.settings('/settings/appearance', { bg_kind: 'image', bg_pattern: 'grid', bg_color: '#0b1520', accent: '#22c7ff', bg_scrim: 'strong' })).status, 400, 'no image yet');
    assert.strictEqual((await upload(U, 'bg', Buffer.from('<svg></svg>'))).status, 415);
    assert.strictEqual((await upload(U, 'bg', Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]))).status, 413);
    const up = await upload(U, 'bg', PNG); assert.strictEqual(up.status, 200);
    const id = up.json().id;
    assert.strictEqual(app.store.getProfile(U.user.id).bg_media, id);
    r = await U.settings('/settings/appearance', { bg_kind: 'image', bg_pattern: 'grid', bg_color: '#0b1520', accent: '#22c7ff', bg_scrim: 'strong' });
    assert.strictEqual(r.status, 303);
    c = await css();
    assert.ok(c.includes(`url("/media/${id}")`)); assert.match(c, /rgba\(10,11,16,0\.82\)/, 'scrim');
    const img = await new Client(app.url).get(`/media/${id}`); assert.strictEqual(img.status, 200, 'served same-origin');
    assert.ok(app.store.mediaRefs(U.user.id)[id].includes('Page background'));
    assert.strictEqual((await U.settings('/settings/media/remove', { which: 'bg' })).status, 303);
    assert.strictEqual(app.store.getProfile(U.user.id).bg_media, null);
    assert.ok(!(await css()).includes('url('), 'falls back when the image is gone');
    // profile form without accent keeps the accent
    assert.strictEqual(app.store.getProfile(U.user.id).accent, '#22c7ff');
  } finally { await app.close(); }
});
