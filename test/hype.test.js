'use strict';
const test = require('node:test'); const assert = require('node:assert');
const Database = require('better-sqlite3');
const { createHype, hms } = require('../src/hype');
function mk() { const db = new Database(':memory:'); let t = 1e12; const routes = {}; const h = createHype({ store: { db }, now: () => t, addRoutes: (r) => Object.assign(routes, r) }); h.stop(); return { h, tick: (ms) => { t += ms; }, at: () => t }; }
const chat = (p = 'kick') => ({ platform: p, user: 'u', text: 'hi', kind: 'chat' });

test('hms formats offsets', () => { assert.strictEqual(hms(65e3), '1:05'); assert.strictEqual(hms(3725e3), '1:02:05'); });
test('a chat burst over a calm baseline becomes one merged moment with a timestamp', () => {
  const { h, tick } = mk();
  for (let i = 0; i < 20; i++) { h.onChat(1, chat()); tick(15e3); }            // calm: 2 per 30 s for 5 min
  let m = null; for (let i = 0; i < 12; i++) { m = h.onChat(1, chat('twitch')) || m; tick(1e3); }
  assert.ok(m && m.kind === 'chat', 'spike detected');
  for (let i = 0; i < 12; i++) { h.onChat(1, chat('youtube')); tick(1e3); }      // still hot: merges
  const v = h.sessionView(1); assert.strictEqual(v.moments.length, 1); assert.match(v.moments[0].at, /^5:\d\d$/);
  assert.strictEqual(v.msgs, 44); assert.deepStrictEqual(Object.keys(v.plats).sort(), ['kick', 'twitch', 'youtube']);
});
test('steady chat never triggers; tips, tip trains and gift bombs do; test alerts are ignored', () => {
  const { h, tick } = mk();
  for (let i = 0; i < 60; i++) { assert.strictEqual(h.onChat(1, chat()), null); tick(5e3); }
  assert.ok(h.onAlert(1, { event_type: 'tip', amount: 25, currency: 'USD', donor: 'Maverick' }));
  tick(120e3); assert.strictEqual(h.onAlert(1, { event_type: 'tip', amount: 2, donor: 'a' }), null); h.onAlert(1, { event_type: 'tip', amount: 2, donor: 'b' });
  assert.match(h.onAlert(1, { event_type: 'tip', amount: 2, donor: 'c' }).label, /Tip train: 3 tips/);
  tick(120e3); assert.match(h.onAlert(1, { event_type: 'gift_sub', count: 10, donor: 'Gifter' }).label, /gifted 10 subs/);
  tick(120e3); assert.strictEqual(h.onAlert(1, { event_type: 'tip', amount: 500, source: 'test', donor: 'x' }), null);
  const v = h.sessionView(1); assert.strictEqual(v.moments.length, 3); assert.strictEqual(v.tips, 31);
});
test('30 minutes of silence starts a new stream; recap post is copy-ready and never auto-posts', () => {
  const { h, tick } = mk();
  h.onChat(1, chat()); h.onAlert(1, { event_type: 'tip', amount: 20, currency: 'USD', donor: 'NeoGamer' }); for (let i = 0; i < 12; i++) { tick(16 * 60e3); h.onChat(1, chat()); } h.onChat(1, chat('youtube'));
  const v1 = h.sessionView(1); const post = h.recapPost(v1, 'matt');
  assert.match(post, /^Stream recap: 3h 12m live on Kick, YouTube/); assert.match(post, /\$20 in tips/); assert.match(post, /Huge thanks to NeoGamer/); assert.match(post, /tip\/matt/);
  tick(31 * 60e3); h.onChat(1, chat()); const v2 = h.sessionView(1); assert.notStrictEqual(v2.id, v1.id); assert.strictEqual(v2.msgs, 1);
});
