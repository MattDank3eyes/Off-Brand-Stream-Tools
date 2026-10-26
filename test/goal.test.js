'use strict';
// Customizable tip goals: validation, legacy shape, several goals with one active, starting amount, tip page + overlay state.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const G = require('../src/goal');

test('goal: validate + legacy + defaults', () => {
  assert.match(G.validateGoal({ goal_title: 'x'.repeat(61) }).error, /60/);
  assert.match(G.validateGoal({ goal_target: '-5' }).error, /0-1000000/);
  assert.match(G.validateGoal({ goal_fill: 'red' }).error, /#rrggbb/);
  assert.match(G.validateGoal({ goal_style: 'wavy' }).error, /style/);
  assert.match(G.validateGoal({ goal_ends: 'tomorrow' }).error, /End date/);
  const v = G.validateGoal({ goal_title: 'Mic', goal_target: '250', goal_start: '40', goal_ends: '2030-01-02T10:00', tz_offset: '300', goal_style: 'chunky', goal_show: 'pct', goal_fill: '#FF0000', goal_celebrate: '1' }).value;
  assert.strictEqual(v.ends, Date.UTC(2030, 0, 2, 15, 0), 'browser local time + offset -> UTC');
  assert.strictEqual(v.fill, '#ff0000'); assert.strictEqual(v.start, 40); assert.strictEqual(v.celebrate, true); assert.strictEqual(v.on_tip, false);
  const legacy = G.goalsOf({ title: 'Old', target: 50, since: 5 });
  assert.strictEqual(legacy.goals.length, 1); assert.strictEqual(legacy.goals[0].title, 'Old'); assert.strictEqual(legacy.active, legacy.goals[0].id);
  const p = G.progress({ ...legacy.goals[0], start: 10 }, 45, 'USD');
  assert.strictEqual(p.current, 55); assert.strictEqual(p.pct, 100); assert.strictEqual(p.reached, true);
});

test('goal: settings card, several goals, active one drives overlay + tip page', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'goaler');
    const token = U.refresh().overlay_token;
    const s = await U.client.get('/settings');
    assert.match(s.text, /id="goal-form"/); assert.match(s.text, /goal-editor\.js/); assert.match(s.text, /goal-bar\.css/);
    const first = G.goalsOf(app.store.getProfile(U.user.id).goal).active;
    let r = await U.settings('/settings/goal', { action: 'save', goal_id: first, goal_title: 'New mic fund', goal_target: '100', goal_start: '30', goal_style: 'slim', goal_show: 'both', goal_fill: '#9b7bff', goal_track: '#17122a', goal_text: '#ffffff', goal_celebrate: '1', goal_on_tip: '1' });
    assert.strictEqual(r.status, 303);
    assert.strictEqual((await U.settings('/settings/goal', { action: 'save', goal_id: first, goal_fill: 'nope' })).status, 400);
    const since = app.store.getProfile(U.user.id).goal.goals[0].since;
    app.store.db.prepare("INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, is_test) VALUES (?,?,?,?,?,?,?,0)").run(U.user.id, since + 1, 'stripe', 'x', 'Bob', 20, 'USD');
    const anon = new Client(app.url);
    let st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.goal.title, 'New mic fund'); assert.strictEqual(st.goal.current, 50); assert.strictEqual(st.goal.pct, 50);
    assert.strictEqual(st.goal.style, 'slim'); assert.strictEqual(st.goal.fill, '#9b7bff');
    // tip page shows the active goal when "show on tip page" is on
    app.store.updateProfile(U.user.id, { tip_enabled: 1, stripe_link: 'https://buy.stripe.com/test_x' });
    let tp = await anon.get('/tip/goaler');
    assert.match(tp.text, /id="tip-goal"/); assert.match(tp.text, /goal-bar\.js/);
    // a second goal, made active
    assert.strictEqual((await U.settings('/settings/goal', { action: 'new' })).status, 303);
    let gs = G.goalsOf(app.store.getProfile(U.user.id).goal);
    assert.strictEqual(gs.goals.length, 2); assert.notStrictEqual(gs.active, first);
    st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.goal.title, 'New goal');
    assert.strictEqual((await U.settings('/settings/goal', { action: 'activate', goal_id: first })).status, 303);
    st = (await anon.get(`/studio/${token}/state.json`)).json(); assert.strictEqual(st.goal.title, 'New mic fund');
    // reset: back to the starting amount
    assert.strictEqual((await U.settings('/settings/goal/reset', {})).status, 303);
    st = (await anon.get(`/studio/${token}/state.json`)).json(); assert.strictEqual(st.goal.current, 30);
    // delete the other one; unknown id refused
    gs = G.goalsOf(app.store.getProfile(U.user.id).goal);
    const other = gs.goals.find((g) => g.id !== first).id;
    assert.strictEqual((await U.settings('/settings/goal', { action: 'delete', goal_id: other })).status, 303);
    assert.strictEqual(G.goalsOf(app.store.getProfile(U.user.id).goal).goals.length, 1);
    assert.strictEqual((await U.settings('/settings/goal', { action: 'activate', goal_id: 'g99' })).status, 400);
    // tip page hides it when switched off
    await U.settings('/settings/goal', { action: 'save', goal_id: first, goal_title: 'New mic fund', goal_target: '100' });
    tp = await anon.get('/tip/goaler'); assert.ok(!tp.text.includes('id="tip-goal"'));
    // layout editor sample uses the goal
    const al = await U.client.get('/alerts'); assert.match(al.text, /data-goal="[^"]*New mic fund/);
  } finally { await app.close(); }
});
