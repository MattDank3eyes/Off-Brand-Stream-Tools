'use strict';
// Reset stats: baselines only (no rows deleted), scopes, RESET confirmation, undo, goal progress, owner/admin only, CSRF.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');
const RS = require('../src/stats-reset');
const perms = require('../src/team-perms');
const { dashboardStats } = require('../src/stats');

test('stats reset: baselines, scopes, confirm, undo, goal, permissions', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'resetter');
    const add = (amount, ts = Date.now() - 1000) => app.store.db.prepare("INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, is_test) VALUES (?,?,?,?,?,?,?,0)").run(U.user.id, ts, 'stripe', 'x', 'Bob', amount, 'USD');
    add(20); add(5);
    const tipsNow = () => dashboardStats(app.store, U.user.id, { period: 'all' }).tips.totals.USD || 0;
    assert.strictEqual(tipsNow(), 25);
    assert.match((await U.client.get('/stats')).text, /id="reset-form"/);
    // CSRF
    assert.strictEqual((await U.client.post('/stats/reset', { form: { scope: 'all', cat_tips: '1', confirm: 'RESET' } })).status, 403);
    // all-time needs RESET typed
    let r = await U.settings('/stats/reset', { scope: 'all', cat_tips: '1', cat_top: '1' });
    assert.strictEqual(r.status, 303); assert.match(r.headers.get('location'), /RESET/); assert.strictEqual(tipsNow(), 25);
    r = await U.settings('/stats/reset', { scope: 'all', cat_tips: '1', cat_top: '1', cat_goal: '1', confirm: 'RESET' });
    assert.match(r.headers.get('location'), /reset=done/);
    assert.strictEqual(tipsNow(), 0, 'all-time totals count from the reset');
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) AS n FROM tips WHERE user_id = ?').get(U.user.id).n, 2, 'nothing deleted');
    assert.deepStrictEqual(app.store.topSupporters(U.user.id, 5), [], 'leaderboard reset');
    add(7, Date.now() + 5);
    assert.strictEqual(dashboardStats(app.store, U.user.id, { period: 'all', now: Date.now() + 10 }).tips.totals.USD, 7);
    // undo restores
    r = await U.settings('/stats/reset/undo', {}); assert.match(r.headers.get('location'), /undone/);
    assert.strictEqual(dashboardStats(app.store, U.user.id, { period: 'all', now: Date.now() + 10 }).tips.totals.USD, 32);
    r = await U.settings('/stats/reset/undo', {}); assert.match(r.headers.get('location'), /Nothing/);
    // scope rules (pure)
    const v = { entries: [{ id: 'a', scope: 'today', cats: ['tips'], at: 1000 }] };
    assert.strictEqual(RS.since(v, 'day', 'tips', { now: 2000, dayStart: 500 }), 1000);
    assert.strictEqual(RS.since(v, 'day', 'tips', { now: 2000, dayStart: 1500 }), 0, 'today reset expires next day');
    assert.strictEqual(RS.since(v, 'all', 'tips', { now: 2000, dayStart: 500 }), 0, 'today does not touch all-time');
    assert.strictEqual(RS.since({ entries: [{ id: 'b', scope: 'stream', cats: ['events'], at: 1000 }] }, 'live', 'events', { now: 2000 }), 1000);
    assert.match(RS.validate({ scope: 'today' }).error, /at least one/);
    // owner / admin only
    assert.ok(perms.allowed('admin', 'POST', '/stats/reset')); assert.ok(!perms.allowed('mod', 'POST', '/stats/reset')); assert.ok(!perms.allowed('editor', 'POST', '/stats/reset/undo'));
  } finally { await app.close(); }
});
