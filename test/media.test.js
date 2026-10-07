'use strict';
// Alert media: video sniffing + duration limits, per-user files under DATA_DIR, Range serving, media library,
// video rules (sound on/off) in the overlay config, GIPHY options hidden without the streamer's own key.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startApp, newUser, overlay, waitFor, Client } = require('../testlib/helpers');
const { sniff, checkUpload, videoDurationMs, KINDS, QUOTA } = require('../src/media');
const { parseRange } = require('../src/routes/media');
const { mp4, webm } = require('../testlib/media-fixtures');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(60, 3)]);
const RULE = { event_type: 'follow', min_amount: '0', name: 'follow clip', template: '{donor} followed!', tts: '', voice: '', duration_ms: '8000',
  text_color: '#ffffff', bg_color: '#101010', accent_color: '#53fc18', font: 'system', image_source: 'upload', enabled: '1' };

test('video sniffing and duration parsing (MP4 mvhd v0/v1, fragmented mehd, WebM Info)', () => {
  assert.strictEqual(sniff(mp4()), 'video/mp4');
  assert.strictEqual(sniff(webm()), 'video/webm');
  assert.strictEqual(sniff(webm({ docType: 'matroska' })), null, 'MKV refused');
  assert.strictEqual(sniff(mp4({ brand: 'qt  ', compat: ['qt  '] })), null, 'QuickTime refused');
  assert.strictEqual(sniff(mp4({ brand: 'heic', compat: ['mif1', 'heic'] })), null, 'HEIC still image refused');
  assert.strictEqual(sniff(mp4({ brand: 'mp42', compat: ['mp42', 'isom'] })), 'video/mp4');
  assert.strictEqual(videoDurationMs('video/mp4', mp4({ durationMs: 5000 })), 5000);
  assert.strictEqual(videoDurationMs('video/mp4', mp4({ durationMs: 12345, timescale: 90000, version: 1 })), 12345);
  assert.strictEqual(videoDurationMs('video/mp4', mp4({ durationMs: 0, fragmentMs: 7000 })), 7000, 'fragmented MP4');
  assert.strictEqual(videoDurationMs('video/mp4', mp4({ durationMs: 0 })), null);
  assert.strictEqual(videoDurationMs('video/webm', webm({ durationMs: 4000 })), 4000);
  assert.strictEqual(videoDurationMs('video/webm', webm({ durationMs: 9000, scale: 1000 })), 9000);
  assert.strictEqual(videoDurationMs('video/webm', webm({ withDuration: false })), null);
  assert.strictEqual(videoDurationMs('video/mp4', Buffer.from('garbage-garbage-garbage')), null, 'never throws');
  assert.strictEqual(videoDurationMs('video/mp4', mp4().subarray(0, 60)), null, 'truncated moov');
});

test('upload checks: types per kind, video size/duration limits', () => {
  assert.deepStrictEqual(checkUpload('image', mp4({ durationMs: 14900 })), { mime: 'video/mp4', durationMs: 14900 });
  assert.strictEqual(checkUpload('image', webm({ durationMs: 3000 })).mime, 'video/webm');
  const long = checkUpload('image', mp4({ durationMs: 15100 }));
  assert.strictEqual(long.status, 413); assert.match(long.error, /too long/);
  const noDur = checkUpload('image', webm({ withDuration: false }));
  assert.strictEqual(noDur.status, 415); assert.match(noDur.error, /duration/);
  assert.strictEqual(checkUpload('avatar', mp4()).status, 415, 'avatars are images only');
  assert.strictEqual(checkUpload('sound', mp4()).status, 415);
  assert.strictEqual(checkUpload('image', Buffer.concat([PNG, Buffer.alloc(KINDS.image.maxByGroup.image)])).status, 413, 'images: 5 MB');
  assert.strictEqual(checkUpload('image', mp4({ pad: 8 * 1024 * 1024 })).mime, 'video/mp4', 'videos may exceed the image limit');
  assert.strictEqual(checkUpload('image', mp4({ pad: KINDS.image.maxByGroup.video })).status, 413, 'videos: 20 MB');
  assert.strictEqual(checkUpload('image', mp4(), { n: 0, bytes: QUOTA.bytes - 10 }).status, 413, 'quota bytes');
  assert.deepStrictEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepStrictEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepStrictEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepStrictEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.strictEqual(parseRange('bytes=100-', 100), 'invalid');
  assert.strictEqual(parseRange('bytes=5-2', 100), 'invalid');
  assert.strictEqual(parseRange('bytes=0-1,5-6', 100), null, 'multi-range ignored -> full 200');
});

test('video alerts: files under DATA_DIR, Range serving, library, rule sound toggle in overlay config, isolation', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const up = (U, kind, body, name) => U.client.post(`/api/media?kind=${kind}`, { body, headers: { 'x-csrf-token': U.csrf, ...(name ? { 'x-file-name': encodeURIComponent(name) } : {}) } });
    const clip = mp4({ durationMs: 6000, pad: 2000 });
    const r = await up(A, 'image', clip, '<b>Follow clip</b>.mp4');
    assert.strictEqual(r.status, 200, r.text);
    const v = r.json();
    assert.deepStrictEqual([v.mime, v.duration_ms, v.size], ['video/mp4', 6000, clip.length]);
    // stored on disk per user, not in SQLite
    const file = path.join(app.dataDir, 'media', `u${A.user.id}`, v.id);
    assert.ok(fs.readFileSync(file).equals(clip));
    assert.strictEqual(app.store.mediaMeta(v.id).name, '<b>Follow clip<b>.mp4', 'slashes/control chars stripped');
    assert.strictEqual((await up(A, 'image', mp4({ durationMs: 20000 }))).status, 413, 'too long');
    assert.strictEqual((await up(A, 'image', webm({ withDuration: false }))).status, 415);
    assert.strictEqual((await A.client.post('/api/media?kind=image', { body: clip })).status, 403, 'CSRF header required');

    // serving: full, range, invalid range, sandboxed
    const full = await fetch(`${app.url}/media/${v.id}`);
    assert.strictEqual(full.status, 200);
    assert.strictEqual(full.headers.get('content-type'), 'video/mp4');
    assert.strictEqual(full.headers.get('accept-ranges'), 'bytes');
    assert.match(full.headers.get('content-security-policy'), /sandbox/);
    assert.ok(Buffer.from(await full.arrayBuffer()).equals(clip));
    const part = await fetch(`${app.url}/media/${v.id}`, { headers: { range: 'bytes=4-11' } });
    assert.strictEqual(part.status, 206);
    assert.strictEqual(part.headers.get('content-range'), `bytes 4-11/${clip.length}`);
    assert.strictEqual(Buffer.from(await part.arrayBuffer()).toString('latin1'), 'ftypisom');
    assert.strictEqual((await fetch(`${app.url}/media/${v.id}`, { headers: { range: `bytes=${clip.length}-` } })).status, 416);

    // rules: video for follow and sub alerts, sound per rule; B can't use A's video
    const o = await overlay(app, A.user.overlay_token);
    await waitFor(() => o.msgs.some((m) => m.type === 'config'), 2000, 'config');
    assert.strictEqual((await B.settings('/settings/alerts', { ...RULE, image_media: v.id })).status, 400, "B can't use A's file");
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, image_media: v.id })).status, 303);
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, event_type: 'sub', name: 'sub clip', image_media: v.id, video_sound: '1' })).status, 303);
    await waitFor(() => o.msgs.filter((m) => m.type === 'config').length >= 3, 2000, 'config pushed');
    const rules = o.msgs.filter((m) => m.type === 'config').pop().rules;
    const follow = rules.find((x) => x.event_type === 'follow'), sub = rules.find((x) => x.event_type === 'sub');
    assert.deepStrictEqual([follow.image_url, follow.image_type, follow.video_sound], [`/media/${v.id}`, 'video', false]);
    assert.deepStrictEqual([sub.image_type, sub.video_sound], ['video', true]);
    const img = (await up(A, 'image', PNG, 'tip.png')).json();
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, event_type: 'tip', name: 'tip img', image_media: img.id })).status, 303);
    await waitFor(() => o.msgs.filter((m) => m.type === 'config').length >= 4, 2000, 'config pushed');
    assert.strictEqual(o.msgs.filter((m) => m.type === 'config').pop().rules.find((x) => x.event_type === 'tip').image_type, 'image');

    // rule editor: library select lists A's files only, with video preview
    const editor = (await A.client.get('/settings/alerts')).text;
    assert.ok(editor.includes(`value="${v.id}"`) && editor.includes('data-library="image"') && editor.includes('&lt;b&gt;Follow clip&lt;b&gt;.mp4'));
    assert.ok(!editor.includes('<b>Follow clip<b>'), 'file name escaped');
    assert.ok(!(await B.client.get('/settings/alerts')).text.includes(v.id));
    const list = (await A.client.get('/api/media?kind=image')).json().items;
    assert.deepStrictEqual(list.map((x) => x.id).sort(), [v.id, img.id].sort());
    assert.deepStrictEqual((await B.client.get('/api/media')).json().items, []);

    // media library: usage, in-use files can't be deleted, other users' files 404, unused delete removes the file
    const lib = await A.client.get('/settings/media');
    assert.strictEqual(lib.status, 200);
    assert.ok(lib.text.includes('Rule &quot;follow clip&quot;') && lib.text.includes('<video'));
    assert.match(lib.text, /of 60 files/);
    const inUse = await A.settings('/settings/media/delete', { id: v.id });
    assert.strictEqual(inUse.status, 409); assert.match(inUse.text, /in use/);
    assert.strictEqual((await B.settings('/settings/media/delete', { id: v.id })).status, 404);
    for (const rule of app.store.listRules(A.user.id)) await A.settings('/settings/alerts/delete', { id: String(rule.id) });
    assert.strictEqual((await A.settings('/settings/media/delete', { id: v.id })).status, 303);
    assert.strictEqual(fs.existsSync(file), false, 'file removed from disk');
    assert.strictEqual((await fetch(`${app.url}/media/${v.id}`)).status, 404);
    assert.strictEqual((await new Client(app.url).get('/settings/media')).status, 302, 'login required');
  } finally { await app.close(); }
});

test('GIPHY: per-streamer key on the Alerts tab; GIF options hidden without it; help text', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const tipSettings = (extra) => A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '100', presets: '5', gifs_enabled: '1', giphy_rating: 'g', ...extra });
    assert.strictEqual((await tipSettings({ giphy_key: '' })).status, 303);
    assert.strictEqual((await A.settings('/settings/stripe-checkout', { stripe_link: '', secret_key: 'rk_test_' + 'x'.repeat(24) })).status, 303);
    const prof = (await A.client.get('/settings/profile')).text;
    assert.ok(prof.includes('href="/alerts#giphy"') && !prof.includes('name="giphy_key"'), 'Profile points to the Alerts tab');
    const alertsPage = (await A.client.get('/alerts')).text;
    assert.ok(alertsPage.includes('developers.giphy.com') && alertsPage.includes('Create an API Key') && alertsPage.includes('your own') && alertsPage.includes('action="/settings/giphy"'));
    const noKeyTip = (await new Client(app.url).get('/tip/alice')).text;
    assert.ok(!noKeyTip.includes('giphy-picker') && !noKeyTip.includes('name="gif_id"'), 'no picker without a key, even with GIFs enabled');
    const noKeyAlerts = (await A.client.get('/settings/alerts')).text;
    assert.ok(!noKeyAlerts.includes('value="giphy"') && noKeyAlerts.includes('GIPHY GIFs are hidden'));
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, image_source: 'giphy', giphy_id: 'abc123XYZ' })).status, 400, 'no GIPHY rules without a key');

    assert.strictEqual((await A.settings('/settings/giphy', { giphy_key: 'bad key!', giphy_rating: 'g' })).status, 400);
    assert.strictEqual((await A.settings('/settings/giphy', { giphy_key: 'AliceOwnKey12345', giphy_rating: 'g', gifs_enabled: '1' })).status, 303);
    assert.strictEqual((await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '100', presets: '5' })).status, 303);
    assert.strictEqual(app.store.getProfile(A.user.id).giphy_key, 'AliceOwnKey12345', 'saving the tip box leaves the GIPHY key alone');
    const tip = (await new Client(app.url).get('/tip/alice')).text;
    assert.ok(tip.includes('name="gif_id"') && tip.includes('AliceOwnKey12345'), "the streamer's own key is used on their page");
    assert.ok((await A.client.get('/settings/alerts')).text.includes('value="giphy"'));
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, image_source: 'giphy', giphy_id: 'abc123XYZ' })).status, 303);
    // another streamer never sees alice's key
    const B = await newUser(app, 'bob');
    assert.ok(!(await B.client.get('/settings/alerts')).text.includes('AliceOwnKey12345'));
    assert.ok(!app.logger.lines.join('\n').includes('AliceOwnKey12345'), 'key not logged');
  } finally { await app.close(); }
});
