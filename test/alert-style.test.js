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
    assert.deepStrictEqual(cfgMsg.style.tiers[0], { min: 25, theme: 'royal', animation: 'zoom', sound: 'fanfare', size: 'huge', duration_ms: null });
    assert.ok(app.store.mediaRefs(U.user.id)[mine], 'sound counted as in use');
    ws.ws.close();
  } finally { await app.close(); }
});
