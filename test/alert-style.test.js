'use strict';
// Alert style: validation, saving, overlay config push (themes, sounds, tiers), uploaded sounds must be the user's own.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, overlay, waitFor } = require('../testlib/helpers');
const S = require('../src/alert-style');

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(60, 3)]);
const BASE = { theme: 'cyber', animation: 'pop', duration_s: '7.5', sound: 'coin', volume: '60' };

test('alert style: validate + normalize', () => {
  const own = () => false;
  const v = S.validateStyle({ ...BASE, tier_min_0: '50', tier_theme_0: 'fire', tier_animation_0: 'zoom', tier_sound_0: 'fanfare', tier_size_0: 'huge', tier_min_1: '10', tier_theme_1: 'royal', tier_animation_1: 'bounce', tier_sound_1: 'bell', tier_size_1: 'big', tier_duration_1: '9' }, { ownsSound: own });
  assert.ifError(v.error);
  assert.strictEqual(v.value.duration_ms, 7500);
  assert.deepStrictEqual(v.value.tiers.map((t) => t.min), [10, 50], 'sorted');
  assert.strictEqual(v.value.tiers[0].duration_ms, 9000);
  assert.match(S.validateStyle({ ...BASE, theme: 'x' }, { ownsSound: own }).error, /theme/);
  assert.match(S.validateStyle({ ...BASE, duration_s: '100' }, { ownsSound: own }).error, /2-30/);
  assert.match(S.validateStyle({ ...BASE, sound: 'media:AAAAAAAAAAAAAAAAAAAA' }, { ownsSound: own }).error, /Sound/);
  assert.match(S.validateStyle({ ...BASE, tier_min_0: '5', tier_theme_0: 'neon', tier_animation_0: 'pop', tier_sound_0: 'none', tier_min_1: '5', tier_theme_1: 'neon', tier_animation_1: 'pop', tier_sound_1: 'none' }, { ownsSound: own }).error, /same amount/);
  assert.deepStrictEqual(S.normalize({}).theme, 'neon');
  assert.strictEqual(S.normalize({ theme: '<x>', sound: 'javascript:1' }).sound, 'none');
});

test('alert style: save on the Alerts tab, pushed to the overlay, uploaded sound', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'styler');
    const B = await newUser(app, 'other');
    const page = await U.client.get('/alerts');
    assert.match(page.text, /id="style"/); assert.match(page.text, /alert-themes\.css/); assert.match(page.text, /id="st-test"/);
    const ws = await overlay(app, U.refresh().overlay_token);
    const up = await B.client.post('/api/media?kind=sound', { body: MP3, headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': B.csrf } });
    assert.strictEqual((await U.settings('/settings/alert-style', { ...BASE, sound: 'media:' + up.json().id })).status, 400, "someone else's sound");
    const mine = (await U.client.post('/api/media?kind=sound', { body: MP3, headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': U.csrf } })).json().id;
    const r = await U.settings('/settings/alert-style', { ...BASE, sound: 'media:' + mine, tier_min_0: '25', tier_theme_0: 'royal', tier_animation_0: 'zoom', tier_sound_0: 'fanfare', tier_size_0: 'huge' });
    assert.strictEqual(r.status, 303);
    const find = () => ws.msgs.find((m) => m.type === 'config' && m.style && m.style.theme === 'cyber');
    await waitFor(find); const cfgMsg = find();
    assert.strictEqual(cfgMsg.style.sound, `/media/${mine}`);
    assert.deepStrictEqual(cfgMsg.style.tiers[0], { min: 25, theme: 'royal', animation: 'zoom', sound: 'fanfare', visual: null, size: 'huge', duration_ms: null });
    assert.ok(app.store.mediaRefs(U.user.id)[mine], 'sound counted as in use');
    ws.ws.close();
  } finally { await app.close(); }
});

test('alert style: GIF/image visuals (built-in + own uploads), per donation type overrides, tier visual, overlay URLs', () => {
  const S = require('../src/alert-style');
  const own = new Set(['img_aaaaaaaaaaaaaaaa']);
  const base = { theme: 'neon', animation: 'slide', duration_s: '6', sound: 'chime', volume: '70' };
  let v = S.validateStyle({ ...base, visual: 'lib:coins', type_visual_rant: 'lib:hearts', type_sound_rant: 'coin', type_visual_superchat: 'media:img_aaaaaaaaaaaaaaaa', type_sound_bits: '', tier_min_0: '20', tier_theme_0: 'royal', tier_animation_0: 'pop', tier_sound_0: 'fanfare', tier_visual_0: 'lib:fireworks' }, { ownsSound: () => false, ownsImage: (id) => own.has(id) });
  assert.ok(!v.error, v.error);
  assert.strictEqual(v.value.visual, 'lib:coins');
  assert.deepStrictEqual(v.value.types, { rant: { visual: 'lib:hearts', sound: 'coin' }, superchat: { visual: 'media:img_aaaaaaaaaaaaaaaa', sound: '' } });
  assert.strictEqual(v.value.tiers[0].visual, 'lib:fireworks');
  assert.match(S.validateStyle({ ...base, visual: 'media:img_bbbbbbbbbbbbbbbb' }, { ownsSound: () => false, ownsImage: (id) => own.has(id) }).error, /Visual not found/, 'someone else\'s upload');
  assert.match(S.validateStyle({ ...base, visual: 'lib:../../etc' }, { ownsSound: () => false }).error, /Visual not found/);
  // overlay shape: library -> static svg, uploads -> /media/<id> with type
  const store = { getProfile: () => ({ alert_style: v.value }), mediaMeta: (id) => (own.has(id) ? { id, mime: 'image/gif' } : undefined) };
  const o = S.overlayStyle(store, 1);
  assert.deepStrictEqual(o.visual, { url: '/static/alert-media/coins.svg', type: 'image' });
  assert.deepStrictEqual(o.types.superchat.visual, { url: '/media/img_aaaaaaaaaaaaaaaa', type: 'image' });
  assert.strictEqual(o.types.superchat.sound, null);
  assert.strictEqual(o.types.rant.sound, 'coin');
  assert.deepStrictEqual(o.tiers[0].visual, { url: '/static/alert-media/fireworks.svg', type: 'image' });
  // donation type mapping
  assert.strictEqual(S.donType({ event_type: 'tip', platform: 'stripe' }), 'tip');
  assert.strictEqual(S.donType({ event_type: 'tip', platform: 'youtube' }), 'superchat');
  assert.strictEqual(S.donType({ event_type: 'tip', platform: 'twitch', bits: 100 }), 'bits');
  assert.strictEqual(S.donType({ event_type: 'rant' }), 'rant');
  assert.strictEqual(S.donType({ event_type: 'follow' }), null);
  // built-in library files exist
  const fs = require('fs'); const path = require('path');
  for (const k of Object.keys(S.VISUALS).filter((x) => x.startsWith('lib:'))) assert.ok(fs.existsSync(path.join(__dirname, '../public/static/alert-media', k.slice(4) + '.svg')), k);
});

test('alert style: test alert per donation type', async () => {
  const { startApp, newUser } = require('../testlib/helpers');
  const app = await startApp();
  try {
    const U = await newUser(app, 'typetest');
    for (const [tt, check] of [['rant', (e) => e.event_type === 'rant'], ['superchat', (e) => e.platform === 'youtube'], ['bits', (e) => e.bits === 500], ['kicks', (e) => e.event_type === 'kicks']]) {
      const r = await U.testTip({ donor: 'T', amount: 5, currency: 'USD', message: 'x', test_type: tt });
      assert.strictEqual(r.status, 200); assert.ok(check(r.json().event), tt);
    }
    const page = await U.client.get('/alerts');
    assert.match(page.text, /name="type_visual_superchat"/); assert.match(page.text, /id="st-type"/); assert.match(page.text, /alert-media\/coins\.svg/);
  } finally { await app.close(); }
});
