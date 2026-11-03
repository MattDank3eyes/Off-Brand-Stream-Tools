'use strict';
// Alerts tab (/alerts): overlay URL, alert types with per-type tests, defaults, GIPHY and rules in one place; the app
// shell (sidebar nav, phone menu button); Kick card when the server has no Kick app.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, overlay, waitFor } = require('../testlib/helpers');

test('Alerts tab: everything alert-related in one place; forms come back here', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const p = await A.client.get('/alerts');
    assert.strictEqual(p.status, 200);
    assert.match(p.text, /<a href="\/alerts" class="on" aria-current="page"[^>]*>/, 'top-level nav tab, marked current');
    assert.ok(p.text.includes(`/overlay/${A.user.overlay_token}`) && p.text.includes('data-copy="overlay-url"'), 'overlay URL + copy button');
    for (const t of ['tip', 'rant', 'follow', 'sub', 'gift_sub', 'kicks']) assert.ok(p.text.includes(`data-test-alert="${t}"`), 'test button ' + t);
    for (const a of ['/settings/overlay', '/settings/chat', '/settings/giphy', '/settings/alerts', '/settings/regenerate']) assert.ok(p.text.includes(`action="${a}"`), a);
    for (const n of ['kick_alert_follow', 'kick_alert_kicks', 'tts_enabled', 'hold_ms', 'voice', 'giphy_key', 'sound_media', 'duration_ms']) assert.ok(p.text.includes(`name="${n}"`), n);
    assert.strictEqual((await A.client.get('/settings/alerts')).status, 200, 'old address still works');

    // the alert settings left Settings and Chat & TTS
    const s = (await A.client.get('/settings')).text;
    assert.ok(!s.includes('action="/settings/overlay"') && !s.includes('name="hold_ms"') && s.includes('href="/alerts"'));
    assert.ok(!(await A.client.get('/settings/chat')).text.includes('kick_alert_follow'));

    // defaults, alert types, regenerate: saved and back on /alerts
    let r = await A.settings('/settings/overlay', { tts_enabled: '1', max_length: '150', voice: '', hold_ms: '5000' });
    assert.strictEqual(r.status, 303); assert.match(r.location, /^\/alerts\?saved=overlay/);
    assert.strictEqual(app.store.getSettings(A.user.id).hold_ms, 5000);
    assert.strictEqual((await A.settings('/settings/overlay', { max_length: '5000', hold_ms: '5000' })).status, 400);
    r = await A.settings('/settings/chat', { section: 'alerts', kick_alert_follow: '1', kick_alert_kicks: '1' });
    assert.strictEqual(r.status, 303); assert.match(r.location, /^\/alerts\?saved=types/);
    assert.deepStrictEqual(app.ctx.chat.getSettings(A.user.id).kickAlerts, { follow: true, sub: false, gift_sub: false, kicks: true, raid: false });
    await A.settings('/settings/chat', { section: 'overlay', max_lines: '5', font_size: '30', fade_after_sec: '10', emote_max: '20', emote_size: '48', emote_duration: '5', emote_style: 'bounce' });
    assert.strictEqual(app.ctx.chat.getSettings(A.user.id).kickAlerts.follow, true, 'chat overlay form keeps the alert types');
    r = await A.settings('/settings/regenerate', { which: 'overlay' });
    assert.strictEqual(r.status, 303); assert.match(r.location, /^\/alerts\?saved=overlay_token/);
    assert.match((await A.client.get('/alerts?saved=types')).text, /Alert types saved/);
  } finally { await app.close(); }
});

test('Alerts tab: per-type test reaches the overlay, is not stored, needs CSRF', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const t = (type, csrf = A.csrf) => A.client.post('/api/alerts/test', { json: { event_type: type }, headers: { 'x-csrf-token': csrf } });
    let r = await t('follow');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.json().delivered, false, 'no overlay connected');
    const ov = await overlay(app, A.user.overlay_token);
    const before = app.store.recentAlerts(A.user.id, 100).length;
    for (const type of ['tip', 'rant', 'follow', 'sub', 'gift_sub', 'kicks']) {
      r = await t(type);
      assert.strictEqual(r.status, 200, type); assert.strictEqual(r.json().delivered, true, type);
    }
    await waitFor(() => ov.tips().length >= 6, 3000, 'test alerts on the overlay');
    const kicks = ov.tips().find((m) => m.event_type === 'kicks');
    assert.ok(kicks.preview && kicks.count === 500 && kicks.kicks === 500);
    assert.strictEqual(ov.tips().find((m) => m.event_type === 'tip').amount, 5);
    assert.strictEqual(app.store.recentAlerts(A.user.id, 100).length, before, 'tests are never stored');
    assert.strictEqual((await t('bogus')).status, 400);
    assert.strictEqual((await t('tip', 'nope')).status, 403);
    ov.ws.close();
  } finally { await app.close(); }
});

test('app shell: sidebar nav with icons, phone menu button, current page label; Kick not configured message', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const s = await A.client.get('/settings');
    assert.match(s.text, /<button type="button" class="menu-btn" aria-expanded="false" aria-controls="site-nav" aria-label="Open menu">/);
    assert.match(s.text, /<span class="here" aria-hidden="true">Settings<\/span>/);
    assert.match(s.text, /<script src="\/static\/nav\.js(\?v=\w+)?" defer><\/script>/);
    assert.ok((s.text.match(/<svg class="ico"/g) || []).length >= 9, 'icons in the nav');
    assert.ok(!/style="/.test(s.text), 'no inline styles (CSP)');
    // no Kick app on this server: clear message, disabled button, no form that would fail
    assert.match(s.text, /Kick isn(&#39;|')t set up on this server yet/);
    assert.ok(!s.text.includes('action="/settings/kick/connect"'));
    assert.match(s.text, /<button type="button" disabled aria-describedby="kick-not-configured">Connect Kick<\/button>/);
    const forced = await A.settings('/settings/kick/connect', {});
    assert.strictEqual(forced.status, 400); assert.match(forced.text, /Kick isn(&#39;|')t set up on this server yet/);
    const d = await A.client.get('/dashboard');
    assert.match(d.text, /class="setup-banner"/, 'dashboard: only the small setup banner (details live in Settings)');
    const js = await A.client.get('/static/nav.js');
    assert.strictEqual(js.status, 200); assert.match(js.text, /aria-expanded/); assert.match(js.text, /Escape/);
  } finally { await app.close(); }
});
