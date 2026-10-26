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
  assert.deepStrictEqual(A.validateAppearance(ok, { hasImage: false }).value.page_bg, { kind: 'pattern', pattern: 'dots', color: '#120f1f', scrim: 'medium', fx: 50, fy: 50, zoom: 100, cards: 'glass', bfx: 50, bfy: 50, bzoom: 100, banner: 'full' });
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

test('appearance: custom background is desktop-only (media query), accent applies everywhere', () => {
  const { themeCss, DESKTOP_MIN } = require('../src/appearance');
  const css = themeCss({ accent: '#9b7bff', bg_media: 'abcdefghijklmnop1234', page_bg: { kind: 'image', color: '#120f1f', scrim: 'medium' } });
  const at = css.indexOf(`@media (min-width:${DESKTOP_MIN}px)`);
  assert.ok(at > 0, 'has the desktop media query');
  assert.ok(css.indexOf('--accent:#9b7bff') < at, 'accent outside the query');
  assert.ok(css.indexOf('url("/media/') > at && css.indexOf('body.tip-page{background:') > at, 'image + page colour only inside it');
});

test('appearance: focus point, zoom, solid cards, banner style', () => {
  const A = require('../src/appearance');
  assert.match(A.validateAppearance({ bg_kind: 'pattern', accent: '#53fc18', bg_fy: '140' }, { hasImage: false }).error, /range/);
  assert.match(A.validateAppearance({ bg_kind: 'pattern', accent: '#53fc18', bg_cards: 'mirror' }, { hasImage: false }).error, /card/);
  const v = A.validateAppearance({ bg_kind: 'image', accent: '#53fc18', bg_fx: '30', bg_fy: '85', bg_zoom: '160', bg_cards: 'solid', ban_fy: '70', ban_style: 'subtle' }, { hasImage: true }).value.page_bg;
  assert.strictEqual(v.fy, 85); assert.strictEqual(v.zoom, 160); assert.strictEqual(v.cards, 'solid'); assert.strictEqual(v.banner, 'subtle');
  const css = A.themeCss({ bg_media: 'abcdefghijklmnop1234', page_bg: v });
  const at = css.indexOf('@media');
  assert.ok(css.indexOf('background-position:30% 85%') > at && css.indexOf('scale(1.6)') > at, 'page image focus inside the desktop query');
  assert.ok(css.indexOf('.card,.panel') > at, 'solid cards desktop-only');
  assert.ok(css.indexOf('object-position:50% 70%') < at, 'banner focus applies on every screen');
});
