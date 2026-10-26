'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');
const G = require('../src/goal');

test('goal kinds: count goals have no currency and round targets', () => {
  const v = G.validateGoal({ goal_title: 'Subs', goal_kind: 'subs', goal_target: '49.6', goal_start: '1.2' });
  assert.strictEqual(v.value.kind, 'subs'); assert.strictEqual(v.value.target, 50); assert.strictEqual(v.value.start, 1);
  assert.ok(G.validateGoal({ goal_kind: 'bogus' }).error);
  const p = G.progress(G.goalItem({ ...v.value, id: 'g1' }), 9, 'USD');
  assert.strictEqual(p.currency, ''); assert.strictEqual(p.current, 10); assert.strictEqual(p.pct, 20);
  assert.strictEqual(G.goalItem({}).kind, 'tips');
});

test('subs/follows goals count events; leaderboard period + size saved and applied', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'goalkind');
    const st = G.goalsOf({}); const g = { ...st.goals[0], kind: 'follows', target: 10, since: Date.now() - 1000 };
    app.ctx.store.updateProfile(A.user.id, { goal: { active: g.id, goals: [g] } });
    const db = app.ctx.store.db; const ins = db.prepare("INSERT INTO tips (user_id, ts, event_type, platform, source, donor, amount, currency, message, gif_id, is_test, qty, fee, fee_covered) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (let i = 0; i < 3; i++) ins.run(A.user.id, Date.now(), 'follow', 'kick', 'kick', 'f' + i, 0, 'USD', '', '', 0, 0, 0, 0);
    ins.run(A.user.id, Date.now(), 'tip', 'antislave', 'stripe', 'Ann', 7, 'USD', '', '', 0, 0, 0, 0);
    ins.run(A.user.id, Date.now() - 40 * 864e5, 'tip', 'antislave', 'stripe', 'Old', 99, 'USD', '', '', 0, 0, 0, 0);
    const gs = app.ctx.studio.goalState(A.user.id); assert.strictEqual(gs.current, 3); assert.strictEqual(gs.currency, '');
    assert.ok(app.ctx.studio.leaderboard(A.user.id).some((t) => t.donor === 'Old'), 'default "this stream" without reset includes everything');
    const r = await A.settings('/settings/goal', { action: 'leaderboard', lb_period: 'month', lb_n: '3' });
    assert.ok([302, 303].includes(r.status));
    const top = app.ctx.studio.leaderboard(A.user.id);
    assert.ok(top.some((t) => t.donor === 'Ann')); assert.ok(!top.some((t) => t.donor === 'Old'));
    assert.strictEqual((await A.settings('/settings/goal', { action: 'leaderboard', lb_period: 'year', lb_n: '3' })).status, 400);
    const page = (await A.client.get('/settings')).text;
    assert.match(page, /id="leaderboard"/); assert.match(page, /name="goal_kind"/);
    assert.match((await A.client.get('/dashboard')).text, /This month/);
  } finally { await app.close(); }
});
