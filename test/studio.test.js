'use strict';
// All-in-one overlay (/studio/<token>): page, state.json (layout, goal progress, recent events), settings, goal reset.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { validateStudio } = require('../src/studio');

test('studio: validation', () => {
  assert.match(validateStudio({ chat_pos: 'nowhere' }).error, /position/);
  assert.match(validateStudio({ goal_target: '-1' }).error, /0-1000000/);
  assert.match(validateStudio({ goal_title: 'x'.repeat(61) }).error, /60/);
  const v = validateStudio({ alerts_on: '1', alerts_pos: 'center', goal_on: '1', goal_target: '100', goal_title: 'Mic' }).value;
  assert.deepStrictEqual(v.layout.alerts, { on: true, pos: 'center' }); assert.strictEqual(v.layout.chat.on, false); assert.strictEqual(v.target, 100);
});

test('studio: overlay page, state, goal progress from real tips only, reset', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'studio');
    const token = U.refresh().overlay_token;
    const anon = new Client(app.url);
    const page = await anon.get(`/studio/${token}`);
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /id="z-goal"/); assert.match(page.text, /studio\.js/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.strictEqual((await anon.get('/studio/' + 'x'.repeat(30))).status, 404);
    let st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.layout.chat.pos, 'bottom-left'); assert.strictEqual(st.goal.target, 0);
    const s = await U.client.get('/settings');
    assert.match(s.text, /id="studio"/); assert.ok(s.text.includes(`/studio/${token}`));
    assert.strictEqual((await U.settings('/settings/studio', { alerts_on: '1', alerts_pos: 'top-center', chat_on: '1', chat_pos: 'bottom-right', goal_on: '1', goal_pos: 'bottom-center', recent_on: '1', recent_pos: 'top-left', goal_title: 'New mic', goal_target: '50' })).status, 303);
    const since = app.store.getProfile(U.user.id).goal.since;
    const add = (amount, test = 0, cur = 'USD', ts = since + 1) => app.store.db.prepare("INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, is_test) VALUES (?,?,?,?,?,?,?,?)").run(U.user.id, ts, test ? 'test' : 'stripe', 'x', 'Bob', amount, cur, test);
    add(20); add(5, 1); add(7, 0, 'EUR'); add(100, 0, 'USD', since - 10);
    st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.goal.current, 20, 'only real USD tips since the goal started');
    assert.strictEqual(st.goal.pct, 40); assert.strictEqual(st.goal.title, 'New mic');
    assert.strictEqual(st.layout.chat.pos, 'bottom-right'); assert.strictEqual(st.recent.length, 4);
    assert.strictEqual((await U.settings('/settings/goal/reset', {})).status, 303);
    st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.goal.current, 0); assert.strictEqual(st.goal.target, 50);
  } finally { await app.close(); }
});
