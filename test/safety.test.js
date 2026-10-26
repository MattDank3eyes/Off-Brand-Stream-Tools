'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');
const S = require('../src/safety');

test('safety: masks profanity + own words, removes links, cleans names, hide mode', () => {
  const s = S.safetyOf({ safety: { words: ['rivalguy', 'spoiler alert'] } });
  const { ev } = S.apply(s, { type: 'tip', donor: 'Ann', message: 'you f u c k i n g rock, RivalGuy sucks, see www.scam.xyz SPOILER ALERT' });
  assert.ok(!/rivalguy/i.test(ev.message)); assert.ok(!/spoiler alert/i.test(ev.message)); assert.ok(!/scam\.xyz/.test(ev.message)); assert.match(ev.message, /\*\*\*/); assert.strictEqual(ev.filtered, true);
  assert.strictEqual(S.apply(s, { type: 'tip', donor: 'shithead99', message: 'hi' }).ev.donor, 'Anonymous');
  assert.strictEqual(S.apply(s, { type: 'tip', donor: 'Bob', message: 'nice stream' }).ev.message, 'nice stream');
  const hide = S.safetyOf({ safety: { action: 'hide' } });
  assert.strictEqual(S.apply(hide, { type: 'tip', donor: 'A', message: 'shit' }).ev.message, '');
  const off = S.safetyOf({ safety: { on: false } });
  assert.strictEqual(S.apply(off, { type: 'tip', donor: 'A', message: 'shit' }).ev.message, 'shit');
  assert.deepStrictEqual(S.wordsFrom('a, Foo\nbar baz,,foo'), ['foo', 'bar baz']);
});

test('safety: settings saved and applied to published alerts (stored clean for tip page/stats)', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'safeuser');
    const r = await A.settings('/settings/safety', { safety_on: '1', profanity: '1', names: '1', words: 'badword', action: 'mask', links: 'remove' });
    assert.ok([302, 303].includes(r.status));
    app.ctx.hub.publish(A.user.id, { platform: 'antislave', source: 'stripe', event_type: 'tip', donor: 'Ann', amount: 5, currency: 'USD', message: 'badword here' });
    const row = app.ctx.store.db.prepare('SELECT message FROM tips WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(A.user.id);
    assert.strictEqual(row.message, '*** here');
    assert.match((await A.client.get('/alerts')).text, /id="safety"[\s\S]*badword/);
  } finally { await app.close(); }
});
