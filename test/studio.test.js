'use strict';
// All-in-one overlay (/studio/<token>): page, state.json (layout, goal progress, recent events), settings, goal reset.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { validateStudio, validateBoxes, DEFAULT_BOXES } = require('../src/studio');

test('studio: validation', () => {
  assert.match(validateStudio({ goal_target: '-1' }).error, /0-1000000/);
  assert.match(validateStudio({ goal_title: 'x'.repeat(61) }).error, /60/);
  const v = validateStudio({ chat_tts: '1', goal_target: '100', goal_title: 'Mic' }).value;
  assert.strictEqual(v.target, 100); assert.strictEqual(v.chat_tts, true);
  // layout boxes: clamped into 1920x1080, unknown widgets dropped, bad shapes rejected
  const b = validateBoxes({ boxes: { chat: { on: true, x: 1900, y: -5, w: 5000, h: 10 } } });
  assert.ok(!b.error); assert.ok(b.value.chat.w <= 1920 && b.value.chat.x + b.value.chat.w <= 1920 && b.value.chat.y >= 0);
  assert.ok(validateBoxes({ boxes: { bogus: { on: true, x: 0, y: 0, w: 9, h: 9 } } }).error); assert.deepStrictEqual(Object.keys(b.value).sort(), Object.keys(DEFAULT_BOXES).sort());
  assert.ok(validateBoxes({ boxes: 'nope' }).error);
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
    assert.deepStrictEqual(st.layout.boxes, DEFAULT_BOXES); assert.strictEqual(st.goal.target, 0); assert.ok(Array.isArray(st.top));
    const s = await U.client.get('/settings');
    assert.match(s.text, /id="studio"/); assert.ok(s.text.includes(`/studio/${token}`));
    assert.strictEqual((await U.settings('/settings/studio', { chat_tts: '1', goal_title: 'New mic', goal_target: '50' })).status, 303);
    const since = require('../src/goal').activeGoal(app.store.getProfile(U.user.id).goal).since;
    const add = (amount, test = 0, cur = 'USD', ts = since + 1) => app.store.db.prepare("INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, is_test) VALUES (?,?,?,?,?,?,?,?)").run(U.user.id, ts, test ? 'test' : 'stripe', 'x', 'Bob', amount, cur, test);
    add(20); add(5, 1); add(7, 0, 'EUR'); add(100, 0, 'USD', since - 10);
    st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.goal.current, 20, 'only real USD tips since the goal started');
    assert.strictEqual(st.goal.pct, 40); assert.strictEqual(st.goal.title, 'New mic');
    assert.strictEqual(st.layout.chat_tts, true); assert.strictEqual(st.recent.length, 4);
    // layout editor lives on the Alerts tab; one overlay URL, old ones under Legacy links
    const al = await U.client.get('/alerts');
    assert.match(al.text, /id="le-canvas"/); assert.match(al.text, /layout-editor\.js/); assert.match(al.text, /Legacy links/);
    assert.ok(al.text.includes(`/studio/${token}`) && al.text.includes(`/overlay/${token}`));
    // save via JSON API: CSRF required, value clamped, kept chat_tts, pushed to the overlay
    const boxes = { ...DEFAULT_BOXES, chat: { on: true, x: 1440, y: 360, w: 440, h: 680 } };
    assert.strictEqual((await U.client.post('/api/studio/layout', { json: { boxes } })).status, 403);
    const r = await U.client.post('/api/studio/layout', { json: { boxes }, headers: { 'x-csrf-token': U.csrf } });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json().boxes.chat, boxes.chat);
    st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.deepStrictEqual(st.layout.boxes.chat, boxes.chat); assert.strictEqual(st.layout.chat_tts, true);
    assert.strictEqual((await U.settings('/settings/goal/reset', {})).status, 303);
    st = (await anon.get(`/studio/${token}/state.json`)).json();
    assert.strictEqual(st.goal.current, 0); assert.strictEqual(st.goal.target, 50);
  } finally { await app.close(); }
});
