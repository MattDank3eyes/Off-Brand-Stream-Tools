'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { prepareSpeech, filterProfanity, normalizeText, deobfuscateLinks, spamReason } = require('../src/chat/tts/filter');
const say = (t, o = {}) => prepareSpeech([{ type: 'text', text: t }], o);

test('look-alike letters, full-width text and invisible characters are folded first', () => {
  assert.strictEqual(normalizeText('ｆｕｃｋ'), 'fuck'); assert.strictEqual(normalizeText('sh\u200bit'), 'shit'); assert.strictEqual(normalizeText('fսck'), 'fuck');
  for (const t of ['ｆｕｃｋ', 'fսck', 'sh\u200bit', '𝐟𝐮𝐜𝐤', 'f\u00adu\u200dck']) assert.deepStrictEqual(say(t), { text: 'beep' }, t);
});
test('split and spaced tricks: "f u ck", "f.u.c.k", "mother fucker"', () => {
  assert.deepStrictEqual(say('f u ck you'), { text: 'beep you' });
  assert.deepStrictEqual(say('f.u.c.k'), { text: 'beep' });
  assert.deepStrictEqual(say('mother fucker'), { text: 'mother beep' });
});
test('slurs in any form skip the whole message', () => {
  for (const t of ['ni gg er', 'n i g g e r', 'nig ger lol', 'ni99er', 'that nigger', 'tranny', 'f@gg0t']) assert.deepStrictEqual(say(t), { skip: 'slur' }, t);
  assert.ok(filterProfanity('ni99er').slurs > 0);
});
test('no false positives on everyday words', () => {
  for (const t of ['hi niger river', 'nigerian food', 'scunthorpe', 'I love my class', 'classic', 'Cummings', 'grape', 'go to the shop', 'assassin', 'spicy chips', 'I am an al chemist']) assert.deepStrictEqual(say(t), { text: t }, t);
});
test('obfuscated links are caught', () => {
  assert.strictEqual(deobfuscateLinks('spam dot com'), 'spam.com'); assert.strictEqual(deobfuscateLinks('spam[.]com'), 'spam.com'); assert.strictEqual(deobfuscateLinks('spam (dot) gg'), 'spam.gg');
  assert.deepStrictEqual(say('visit spam dot com now'), { text: 'visit link now' });
  assert.deepStrictEqual(say('spam[.]com', { links: 'skip' }), { skip: 'link' });
  assert.deepStrictEqual(say('h t t p s : / / evil.ru', { links: 'skip' }), { skip: 'link' });
});
test('spam: giant words, symbol walls, one repeated character; ALL CAPS is lowered, not shouted', () => {
  assert.strictEqual(spamReason('KEKW'.repeat(12)), 'spam'); assert.strictEqual(spamReason('!!!! ???? #### @@@@ ****'), 'spam'); assert.strictEqual(spamReason('a a a a a a a a a a a a a a a a'), 'spam');
  assert.deepStrictEqual(say('THIS STREAM IS AMAZING'), { text: 'this stream is amazing' });
});
test('chat TTS skips copy-paste duplicates and the kill switch silences everything', () => {
  const { TtsService } = require('../src/chat/tts/service'); const { makeMessage } = require('../src/chat/model'); const { DEFAULTS, merge } = require('../src/chat/settings');
  let now = 1000; const sent = []; const timers = { setTimeout: (fn, ms) => ({ fn, ms, unref() {} }), clearTimeout() {} };
  const settings = merge(DEFAULTS, { tts: { mode: 'all', readUsername: false, perMinute: 100, userCooldownSec: 0, intervalSec: 0 } }).tts;
  const svc = new TtsService({ userId: 1, getSettings: () => settings, now: () => now, timers, engines: { available: () => false }, synth: async () => '', sink: { info: () => ({ connected: true, voices: 3 }), send: (m) => { sent.push(m); return true; } } });
  const msg = (text, user) => makeMessage({ platform: 'kick', user: user || 'v' + Math.random().toString(36).slice(2, 6), text });
  assert.ok(svc.consider(msg('buy followers cheap now')).queued);
  assert.deepStrictEqual(svc.consider(msg('BUY followers, cheap now!!')), svc.consider(msg('buy followers cheap now')));
  assert.strictEqual(svc.status().counters.skipped.duplicate >= 1, true);
  svc.consider(msg('second message here')); svc.consider(msg('third message here'));
  const st = svc.kill(); assert.strictEqual(st.paused, true); assert.strictEqual(st.queueLength, 0);
  const before = sent.filter((m) => m.type === 'tts').length; svc.consider(msg('after the kill')); assert.strictEqual(sent.filter((m) => m.type === 'tts').length, before);
  now += 121e3; svc.resume();
});
