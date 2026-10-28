'use strict';
// Viewer count widget: combined total (Off-Brand logo) vs separate platform logos, horizontal/vertical layout.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');
const { validateChatSettings, DEFAULTS, overlaySettings, merge } = require('../src/chat/settings');
const { viewerWidgetPreview } = require('../src/chat/views');

test('viewer widget settings: defaults combined/horizontal, validation, sent to overlays', () => {
  const d = merge(DEFAULTS, {});
  assert.deepStrictEqual(d.viewerWidget, { separate: false, layout: 'horizontal', showTotal: false, logos: { youtube: 'youtube' } });
  const v = validateChatSettings({ separate: '1', layout: 'vertical', show_total: '1' }, d, 'viewers');
  assert.deepStrictEqual(v.value.viewerWidget, { separate: true, layout: 'vertical', showTotal: true, logos: { youtube: 'youtube' } });
  assert.ok(validateChatSettings({ layout: 'diagonal' }, d, 'viewers').error);
  assert.deepStrictEqual(overlaySettings(v.value).viewerWidget, v.value.viewerWidget);
});

test('preview: combined uses the Off-Brand logo; separate lists platform logos A-Z', () => {
  const c = viewerWidgetPreview({ separate: false, layout: 'horizontal' });
  assert.match(c, /vw-horizontal/); assert.match(c, /src="\/static\/icon-192.png"/); assert.doesNotMatch(c, /pi-twitch/);
  const s = viewerWidgetPreview({ separate: true, layout: 'vertical', showTotal: false });
  assert.match(s, /vw-vertical/); assert.doesNotMatch(s, /icon-192/);
  for (const p of ['kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube']) assert.ok(s.includes(`src="/static/brand-${p}.svg"`), p);
  assert.match(s, /pi-antislave/, 'AntiSlave keeps the app icon');
  const order = [...s.matchAll(/(?:pi-|brand-)([a-z]+)(?:\.svg)?"/g)].map((m) => m[1]);
  assert.deepStrictEqual(order, ['antislave', 'kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube']);
  assert.doesNotMatch(s, /vw-total/); assert.match(viewerWidgetPreview({ separate: true, layout: 'horizontal', showTotal: true }), /vw-total/);
});

test('Alerts page: separate-logos + vertical-layout toggles beneath the layout editor, persist per user; Chat & TTS links there', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'vwuser');
    let p = (await A.client.get('/alerts')).text;
    assert.match(p, /id="layout"[\s\S]*id="viewer-widget"/, 'card right after the overlay layout editor');
    assert.match(p, /name="separate" value="1" role="switch">/); assert.match(p, /name="vertical" value="1" role="switch">/);
    assert.doesNotMatch(p, /<select name="layout"/, 'layout is a toggle, not a dropdown'); assert.doesNotMatch(p, /\?separate=|Override per OBS/, 'one plain URL, no param hints'); assert.match(p, new RegExp(`id="vw-url" type="text" value="[^"]*/widget/viewers/${A.user.overlay_token}"`)); assert.match(p, /viewer-widget\.css/);
    const c = (await A.client.get('/settings/chat')).text;
    assert.match(c, /href="\/alerts#viewer-widget"/); assert.doesNotMatch(c, /name="separate"/);
    const r = await A.settings('/settings/chat', { section: 'viewers', separate: '1', vertical: '1', layout_toggle: '1' });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/alerts?saved=viewers#viewer-widget');
    p = (await A.client.get('/alerts?saved=viewers')).text;
    assert.match(p, /Viewer count widget saved/);
    assert.match(p, /name="separate" value="1" role="switch" checked/); assert.match(p, /name="vertical" value="1" role="switch" checked/); assert.match(p, /vw-vertical/);
    await A.settings('/settings/chat', { section: 'viewers', separate: '1', layout_toggle: '1' });
    assert.match((await A.client.get('/alerts')).text, /vw-horizontal/, 'vertical off = horizontal');
    assert.strictEqual((await A.settings('/settings/chat', { section: 'viewers', layout: 'zigzag' })).status, 400);
    const B = await newUser(app, 'vwother');
    assert.doesNotMatch((await B.client.get('/alerts')).text, /name="separate" value="1" role="switch" checked/, 'per user');
    const w = await A.client.get(`/widget/viewers/${A.user.overlay_token}?separate=1&layout=horizontal`);
    assert.strictEqual(w.status, 200); assert.match(w.text, /viewer-widget\.css/);
  } finally { await app.close(); }
});

test('vendored brand SVGs: served locally, official colors (black brands as white monochrome), no external refs', async () => {
  const fs = require('fs'); const path = require('path');
  const want = { kick: '#53FC19', rumble: '#85C742', tiktok: '#FFFFFF', twitch: '#9146FF', x: '#FFFFFF', youtube: '#FF0000' };
  for (const [p, hex] of Object.entries(want)) {
    const svg = fs.readFileSync(path.join(__dirname, '..', 'public', 'static', 'brand-' + p + '.svg'), 'utf8');
    assert.ok(svg.includes(`fill="${hex}"`), p); assert.doesNotMatch(svg, /https?:\/\/(?!www\.w3\.org)/, p + ' no external refs'); assert.doesNotMatch(svg, /<script/i);
  }
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'THIRD_PARTY.md'), 'utf8'), /Simple Icons[\s\S]*CC0/);
  const app = await startApp();
  try { const r = await fetch(`${app.url}/static/brand-twitch.svg`); assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-type') || '', /svg/); } finally { await app.close(); }
});

test('YouTube logo variant: default YouTube, pick YouTube Gaming per user, validated, applied to preview', async () => {
  const { LOGO_VARIANTS } = require('../src/chat/settings');
  assert.deepStrictEqual(LOGO_VARIANTS.youtube.map((x) => x[0]), ['youtube', 'youtube-gaming']);
  assert.ok(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'static', 'brand-youtube-gaming.svg'), 'utf8').includes('fill="#FF0000"'));
  const d = merge(DEFAULTS, {}); assert.strictEqual(d.viewerWidget.logos.youtube, 'youtube');
  assert.ok(validateChatSettings({ layout: 'horizontal', logo_youtube: 'youtube-tv' }, d, 'viewers').error);
  const app = await startApp();
  try {
    const A = await newUser(app, 'vwlogo');
    let p = (await A.client.get('/alerts')).text;
    assert.match(p, /name="logo_youtube" value="youtube" checked/); assert.doesNotMatch(p, /name="logo_twitch"/, 'only platforms with >1 option');
    await A.settings('/settings/chat', { section: 'viewers', separate: '1', layout: 'horizontal', logo_youtube: 'youtube-gaming' });
    p = (await A.client.get('/alerts')).text;
    assert.match(p, /name="logo_youtube" value="youtube-gaming" checked/); assert.match(p, /class="vw-brand" src="\/static\/brand-youtube-gaming\.svg(?:\?v=\w+)?" alt="YouTube"/);
    assert.strictEqual((await fetch(`${app.url}/static/brand-youtube-gaming.svg`)).status, 200);
  } finally { await app.close(); }
});

test('Alerts > Widget settings: one panel per widget with its options + OBS URL; old places link here; sections save alone', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'wpanels'); const t = A.user.overlay_token;
    const p = (await A.client.get('/alerts')).text;
    assert.match(p, /id="layout"[\s\S]*id="widgets"/);
    for (const k of ['alerts', 'chat', 'media', 'goal', 'viewers', 'emotes', 'top', 'recent']) { assert.ok(p.includes(`id="w-${k}"`), k); assert.ok(p.includes(`data-wp="${k}"`), 'tab ' + k); }
    for (const id of ['goal', 'leaderboard', 'studio', 'obs-dock', 'viewer-widget']) assert.ok(p.includes(`id="${id}"`), id);
    assert.ok(p.includes(`/chat/${t}`) && p.includes(`/widget/emotes/${t}`) && p.includes(`/dock/chat/${t}`));
    assert.match(p, /name="section" value="chat_overlay"/); assert.match(p, /name="section" value="emote_wall"/); assert.match(p, /widget-panels\.js/);
    const s = (await A.client.get('/settings')).text; assert.match(s, /id="overlay-moved"/); assert.doesNotMatch(s, /id="goal-form"/);
    const c = (await A.client.get('/settings/chat')).text; assert.match(c, /href="\/alerts#w-chat"/); assert.doesNotMatch(c, /name="max_lines"/);
    let r = await A.settings('/settings/chat', { section: 'chat_overlay', max_lines: '7', font_size: '30', fade_after_sec: '15', fade: '1' });
    assert.strictEqual(r.location, '/alerts?saved=chat_overlay#w-chat');
    r = await A.settings('/settings/chat', { section: 'emote_wall', emote_max: '12', emote_size: '48', emote_duration: '5', emote_style: 'bounce' });
    assert.strictEqual(r.location, '/alerts?saved=emote_wall#w-emotes');
    const cs = app.ctx.chat.getSettings(A.user.id);
    assert.strictEqual(cs.overlay.maxLines, 7); assert.strictEqual(cs.emoteWall.maxOnScreen, 12); assert.strictEqual(cs.emoteWall.style, 'bounce');
    assert.match((await A.client.get('/alerts?saved=emote_wall')).text, /Emote wall saved/);
  } finally { await app.close(); }
});


test('saved viewer settings are the source of truth: widget page, layout preview, vertical box size', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'vwtruth'); const t = A.user.overlay_token;
    await A.settings('/settings/chat', { section: 'viewers', separate: '1', vertical: '1', layout_toggle: '1', show_total: '1', logo_youtube: 'youtube-gaming' });
    // standalone widget without params (also what the all-in-one overlay frames) carries the saved settings
    const w = (await new (require('../testlib/helpers').Client)(app.url).get(`/widget/viewers/${t}`)).text;
    const m = /data-vw="([^"]+)"/.exec(w); assert.ok(m, 'saved settings embedded');
    const vw = JSON.parse(m[1].replace(/&quot;/g, '"'));
    assert.deepStrictEqual(vw, { separate: true, layout: 'vertical', showTotal: true, logos: { youtube: 'youtube-gaming' } });
    // layout editor preview gets the same settings
    const p = (await A.client.get('/alerts')).text; const d = /id="le" data-viewer="([^"]+)"/.exec(p); assert.ok(d);
    assert.strictEqual(JSON.parse(d[1].replace(/&quot;/g, '"')).layout, 'vertical');
    // default-sized box becomes a vertical box; back to horizontal restores it; a hand-sized box is left alone
    let b = app.ctx.studio.layoutOf(app.store.getProfile(A.user.id).overlay_cfg).boxes.viewers;
    assert.deepStrictEqual([b.w, b.h], [200, 420]); assert.strictEqual(b.y + b.h, 1040, 'bottom edge kept');
    await A.settings('/settings/chat', { section: 'viewers', separate: '1', layout_toggle: '1' });
    b = app.ctx.studio.layoutOf(app.store.getProfile(A.user.id).overlay_cfg).boxes.viewers; assert.deepStrictEqual([b.w, b.h], [280, 60]);
    const prof = app.store.getProfile(A.user.id); const l = app.ctx.studio.layoutOf(prof.overlay_cfg);
    // hand-sized tall box: kept
    app.store.updateProfile(A.user.id, { overlay_cfg: { ...l, boxes: { ...l.boxes, viewers: { ...l.boxes.viewers, w: 260, h: 520 } } } });
    await A.settings('/settings/chat', { section: 'viewers', separate: '1', vertical: '1', layout_toggle: '1' });
    b = app.ctx.studio.layoutOf(app.store.getProfile(A.user.id).overlay_cfg).boxes.viewers; assert.deepStrictEqual([b.w, b.h], [260, 520]);
    // short wide strip dragged to the top right (Matt's case), vertical already saved: opening /alerts fixes it
    const l2 = app.ctx.studio.layoutOf(app.store.getProfile(A.user.id).overlay_cfg);
    app.store.updateProfile(A.user.id, { overlay_cfg: { ...l2, boxes: { ...l2.boxes, viewers: { on: true, x: 1500, y: 40, w: 380, h: 70 } } } });
    await A.client.get('/alerts');
    b = app.ctx.studio.layoutOf(app.store.getProfile(A.user.id).overlay_cfg).boxes.viewers;
    assert.deepStrictEqual([b.x, b.y, b.w, b.h], [1500, 40, 200, 420], 'tall box, top kept');
  } finally { await app.close(); }
});

test('all-in-one overlay frames the viewer widget with no layout params (saved settings rule) and fit=1', () => {
  const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'static', 'studio.js'), 'utf8');
  const line = js.split('\n').find((x) => x.includes("'/widget/viewers/'"));
  assert.match(line, /\?fit=1&font=/); assert.doesNotMatch(line, /separate=|layout=|total=|logo_/);
  const w = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'static', 'chat-viewers.js'), 'utf8');
  assert.match(w, /dataset\.vw/);
});
