'use strict';
// Tip statistics (periods, sources, top donors, average, daily series), JSON endpoint, page, and the v1 -> v2 migration.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { computeStats, periodStarts, svgChart } = require('../src/stats');
const { openStore, SCHEMA_V1 } = require('../src/store');
const { esc } = require('../src/views');

const DAY = 864e5;
// Wednesday 2026-10-07 15:00 UTC
const NOW = Date.UTC(2026, 9, 7, 15, 0, 0);

test('period boundaries: calendar day, ISO week (Monday), month, in the viewer offset', () => {
  const s = periodStarts(NOW, 0);
  assert.strictEqual(new Date(s.day).toISOString(), '2026-10-07T00:00:00.000Z');
  assert.strictEqual(new Date(s.week).toISOString(), '2026-10-05T00:00:00.000Z');
  assert.strictEqual(new Date(s.month).toISOString(), '2026-10-01T00:00:00.000Z');
  const ct = periodStarts(NOW, -300);   // America/Chicago (CDT, UTC-5): local midnight = 05:00 UTC
  assert.strictEqual(new Date(ct.day).toISOString(), '2026-10-07T05:00:00.000Z');
  assert.strictEqual(new Date(ct.month).toISOString(), '2026-10-01T05:00:00.000Z');
  const early = periodStarts(Date.UTC(2026, 9, 7, 3, 0), -300);   // 22:00 local on Oct 6
  assert.strictEqual(new Date(early.day).toISOString(), '2026-10-06T05:00:00.000Z');
});

test('stats: totals by period and source, top donors, average, daily series; test tips and zero amounts excluded', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const add = (uid, ts, source, donor, amount, extra = {}) => app.store.addAlert(uid, { ts, platform: 'any', source, donor, amount, currency: 'USD', message: '', ...extra });
    add(A.user.id, NOW - 1 * 3600e3, 'stripe', 'Dan', 10);                  // today
    add(A.user.id, NOW - 2 * 3600e3, 'paypal', 'dan', 5);                   // today (same donor, other case)
    add(A.user.id, NOW - 2 * DAY, 'rant', 'Eve', 20, { platform: 'rumble', event_type: 'rant' });   // Monday: this week
    add(A.user.id, NOW - 5 * DAY, 'kick', 'Fay', 3);                        // Oct 2: this month, last week
    add(A.user.id, NOW - 40 * DAY, 'stripe', 'Anonymous', 100);             // August: all time only
    add(A.user.id, NOW - 1000, 'manual', 'Tester', 999, { platform: 'test' });  // test tip: excluded
    add(A.user.id, NOW - 1000, 'kick', 'Follower', 0, { event_type: 'follow' }); // follow: excluded
    add(B.user.id, NOW - 1000, 'stripe', 'Other', 50);                     // other user
    const s = computeStats(app.store, A.user.id, { now: NOW, tz: 0 });
    assert.deepStrictEqual(s.periods.day.totals, { USD: 15 }); assert.strictEqual(s.periods.day.count, 2);
    assert.deepStrictEqual(s.periods.day.bySource, { stripe: { count: 1, totals: { USD: 10 } }, paypal: { count: 1, totals: { USD: 5 } } });
    assert.deepStrictEqual(s.periods.week.totals, { USD: 35 });
    assert.deepStrictEqual(s.periods.month.totals, { USD: 38 }); assert.strictEqual(s.periods.month.bySource.kick.count, 1);
    assert.deepStrictEqual(s.periods.all.totals, { USD: 138 }); assert.strictEqual(s.count, 5);
    assert.deepStrictEqual(s.average, { USD: 27.6 }); assert.deepStrictEqual(s.largest, { USD: 100 });
    assert.deepStrictEqual(s.topDonors.map((d) => [d.donor.toLowerCase(), d.total, d.count]), [['eve', 20, 1], ['dan', 15, 2], ['fay', 3, 1]], 'grouped case-insensitively, Anonymous excluded');
    assert.strictEqual(s.daily.length, 30);
    assert.deepStrictEqual(s.daily[29], { date: '2026-10-07', count: 2, total: 15 });
    assert.deepStrictEqual(s.daily[27], { date: '2026-10-05', count: 1, total: 20 });
    assert.strictEqual(s.daily.reduce((a, d) => a + d.total, 0), 38);
    // viewer at UTC+10:30: it is 01:30 on Oct 8 there, local midnight = 13:30 UTC, so only the 14:00 UTC tip is "today"
    assert.strictEqual(computeStats(app.store, A.user.id, { now: NOW, tz: 630 }).periods.day.count, 1);
    assert.strictEqual(computeStats(app.store, A.user.id, { now: NOW, tz: 99999 }).tz, 0, 'invalid tz ignored');
    // chart: inline SVG, one bar per day, no inline styles
    const svg = svgChart(s.daily, 'USD', esc);
    assert.strictEqual((svg.match(/<rect class="bar"/g) || []).length, 30);
    assert.ok(svg.startsWith('<svg') && !svg.includes('style='));
    // JSON endpoint + page (real clock: the seeded tips are in the past relative to now)
    assert.strictEqual((await new Client(app.url).get('/api/stats')).status, 401);
    const j = (await A.client.get('/api/stats?tz=-300')).json();
    assert.ok([-300, -360].includes(j.tz), 'Chicago offset (CDT or CST, depends on today) ' + j.tz); assert.deepStrictEqual(j.periods.all.totals, { USD: 138 }); assert.ok(Array.isArray(j.topDonors) && j.daily.length === 30);
    assert.deepStrictEqual((await B.client.get('/api/stats')).json().periods.all.totals, { USD: 50 }, 'per user');
    const page = await A.client.get('/stats?tz=-300');
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('<svg class="chart"') && page.text.includes('Top donors') && page.text.includes('138.00 USD'));
    assert.strictEqual((await new Client(app.url).get('/stats')).status, 302);
  } finally { await app.close(); }
});

test('migration v1 -> v2 keeps data: alerts copied into tips, profiles created, idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-mig-'));
  const file = path.join(dir, 'v1.db');
  try {
    const db = new Database(file);
    db.exec(SCHEMA_V1); db.pragma('user_version = 1');
    db.prepare("INSERT INTO users (username, email, password_hash, overlay_token, webhook_token, created_at) VALUES ('old','old@example.com','x',?,?,1)").run('o'.repeat(30), 'w'.repeat(30));
    db.prepare("INSERT INTO user_settings (user_id) VALUES (1)").run();
    db.prepare("INSERT INTO alerts (user_id, ts, platform, source, donor, amount, currency, message) VALUES (1, 1000, 'any', 'stripe', 'Zed', 12.5, 'USD', 'hi'), (1, 2000, 'test', 'manual', 'T', 1, 'USD', '')").run();
    db.close();
    let store = openStore(file);
    assert.strictEqual(store.db.pragma('user_version', { simple: true }), 12);
    const tips = store.db.prepare('SELECT donor, amount, is_test, event_type FROM tips ORDER BY id').all();
    assert.deepStrictEqual(tips.map((t) => ({ ...t })), [{ donor: 'Zed', amount: 12.5, is_test: 0, event_type: 'tip' }, { donor: 'T', amount: 1, is_test: 1, event_type: 'tip' }]);
    assert.strictEqual(store.getProfile(1).tip_enabled, 0);
    assert.strictEqual(store.recentAlerts(1, 5)[0].event_type, 'tip');
    store.close();
    store = openStore(file);   // re-open: no second migration
    assert.strictEqual(store.db.prepare('SELECT COUNT(*) AS n FROM tips').get().n, 2);
    store.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
