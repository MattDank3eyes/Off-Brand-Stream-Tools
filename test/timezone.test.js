'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const TZ = require('../src/timezone');
const { startApp, newUser } = require('../testlib/helpers');

test('timezone: offsets follow DST; default America/Chicago', () => {
  assert.strictEqual(TZ.offsetMin('America/Chicago', Date.UTC(2026, 9, 25, 12)), -300);
  assert.strictEqual(TZ.offsetMin('America/Chicago', Date.UTC(2026, 0, 15, 12)), -360);
  assert.strictEqual(TZ.offsetMin('UTC', Date.UTC(2026, 0, 15, 12)), 0);
  assert.strictEqual(TZ.offsetMin('Asia/Kolkata', Date.UTC(2026, 0, 15, 12)), 330);
  assert.strictEqual(TZ.zoneOf({ ui_prefs: {} }), 'America/Chicago');
  assert.strictEqual(TZ.zoneOf({ ui_prefs: { timezone: 'Nope/Zone' } }), 'America/Chicago');
});

test('dashboard "Today" uses the channel time zone on first render and on refresh (client tz ignored)', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'tzuser');
    const off = TZ.offsetMin('America/Chicago') * 60e3; const DAY = 864e5;
    const dayStart = Math.floor((Date.now() + off) / DAY) * DAY - off;   // Chicago midnight (UTC ms)
    const ins = app.store.db.prepare("INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, message, is_test) VALUES (?,?,?,?,?,?,'USD','',0)");
    ins.run(A.user.id, dayStart + 60e3, 'stripe', 'seed', 'InToday', 7);
    ins.run(A.user.id, dayStart - 60e3, 'stripe', 'seed', 'Yesterday', 100);
    for (const tz of ['0', '330', '-300']) {
      const j = (await A.client.get('/api/dashboard/stats?period=day&tz=' + tz)).json();
      assert.strictEqual(j.tips.count, 1, 'client tz ' + tz + ' ignored');
    }
    const d = await A.client.get('/dashboard'); assert.match(d.text, /7\.00/); assert.doesNotMatch(d.text, /107\.00/);
    const s = await A.client.get('/settings'); assert.match(s.text, /id="timezone"/); assert.match(s.text, /<option selected>America\/Chicago</);
    assert.strictEqual((await A.settings('/settings/timezone', { timezone: 'Asia/Tokyo' })).status, 303);
    assert.strictEqual(TZ.zoneOf(app.store.getProfile(A.user.id)), 'Asia/Tokyo');
    assert.match((await A.settings('/settings/timezone', { timezone: 'Mars/Base' })).location, /Pick%20a%20time%20zone/);
  } finally { await app.close(); }
});
