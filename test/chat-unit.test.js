'use strict';
// Unit tests: unified model, Kick emote parsing, adapter reconnect/backoff, TTS filter, rate limits, TTS queue.
const { test } = require('node:test');
const assert = require('node:assert');
const { parseKickContent, kickPlainText } = require('../src/chat/emotes');
const { makeMessage, isSubscriber } = require('../src/chat/model');
const { ChatAdapter, backoffDelay, fatal } = require('../src/chat/adapter');
const { prepareSpeech, filterProfanity } = require('../src/chat/tts/filter');
const { TtsRateLimiter } = require('../src/chat/tts/limits');
const { TtsService } = require('../src/chat/tts/service');
const { DEFAULTS, merge, validateChatSettings } = require('../src/chat/settings');

test('Kick emote parsing: [emote:id:name] -> fragments with files.kick.com URLs', () => {
  const content = 'Hello [emote:4148074:HYPERCLAP] [emote:4148074:HYPERCLAP] [emote:37226:KEKW]';
  const f = parseKickContent(content);
  assert.deepStrictEqual(f.map((x) => x.type), ['text', 'emote', 'text', 'emote', 'text', 'emote']);
  assert.deepStrictEqual(f[1], { type: 'emote', name: 'HYPERCLAP', url: 'https://files.kick.com/emotes/4148074/fullsize', id: '4148074' });
  assert.strictEqual(f[0].text, 'Hello ');
  assert.strictEqual(f[5].url, 'https://files.kick.com/emotes/37226/fullsize');
  assert.strictEqual(kickPlainText(content), 'Hello HYPERCLAP HYPERCLAP KEKW');
  // docs example positions: e is inclusive (6..30 for the first token)
  assert.strictEqual(content.slice(6, 31), '[emote:4148074:HYPERCLAP]');
  assert.deepStrictEqual(parseKickContent('no emotes [emote:abc:x] [emote:1:]'), [{ type: 'text', text: 'no emotes [emote:abc:x] [emote:1:]' }]);
  assert.deepStrictEqual(parseKickContent('[emote:1:A][emote:2:B]').map((x) => x.name), ['A', 'B']);
  assert.deepStrictEqual(parseKickContent(''), []);
});

test('unified model: normalizes, caps, rejects unsafe emote URLs and colors', () => {
  const m = makeMessage({ platform: 'kick', id: 'm1', user: 'Bob', displayName: 'Bob', color: 'red;background:url(x)', badges: [{ type: 'subscriber', text: 'Subscriber', count: 3 }, 'junk'], text: 'hi', fragments: [{ type: 'text', text: 'hi ' }, { type: 'emote', name: 'KEKW', url: 'https://evil.example/x.png' }, { type: 'emote', name: 'OK', url: 'https://files.kick.com/emotes/1/fullsize' }], ts: 5 });
  assert.match(m.color, /^#[0-9a-f]{6}$/);
  assert.deepStrictEqual(m.fragments, [{ type: 'text', text: 'hi ' }, { type: 'text', text: 'KEKW' }, { type: 'emote', name: 'OK', url: 'https://files.kick.com/emotes/1/fullsize' }]);
  assert.deepStrictEqual(m.badges[0], { type: 'subscriber', text: 'Subscriber', count: 3 });
  assert.ok(isSubscriber(m));
  assert.strictEqual(makeMessage({ platform: 'myspace', text: 'x' }), null);
  assert.strictEqual(makeMessage({ platform: 'rumble', text: '' }), null);
  const long = makeMessage({ platform: 'rumble', user: 'a', text: 'x'.repeat(5000) + '\u202e' });
  assert.strictEqual(long.text.length, 500);
  for (const k of ['platform', 'id', 'user', 'displayName', 'color', 'badges', 'text', 'fragments', 'ts']) assert.ok(k in long, k);
});

test('backoff: exponential with jitter, capped', () => {
  const mid = () => 0.5;
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 8].map((a) => backoffDelay(a, { minMs: 1000, maxMs: 30000, jitter: 0.2 }, mid)), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.strictEqual(backoffDelay(1, { minMs: 1000, jitter: 0.2 }, () => 0), 800);
  assert.strictEqual(backoffDelay(1, { minMs: 1000, jitter: 0.2 }, () => 1), 1200);
  assert.ok(backoffDelay(50, { maxMs: 60000, jitter: 0.5 }, () => 1) <= 60000);
});

// fake timers: collect scheduled callbacks and run them by hand
function fakeTimers() {
  const q = [];
  return { q, setTimeout: (fn, ms) => { const t = { fn, ms }; q.push(t); return t; }, clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); }, async runNext() { const t = q.shift(); await t.fn(); await new Promise((r) => setImmediate(r)); return t.ms; } };
}

test('adapter reconnect: retries with growing delays, resets after success, lost() reconnects, fatal stops', async () => {
  const timers = fakeTimers();
  let failures = 2; let connects = 0; let disconnects = 0;
  class Flaky extends ChatAdapter {
    async connect() { connects++; if (failures-- > 0) throw new Error('network down'); }
    async disconnect() { disconnects++; }
  }
  const a = new Flaky({ platform: 'test', userId: 1, timers, random: () => 0.5, backoff: { minMs: 100, maxMs: 1000 } });
  await a.start();
  assert.strictEqual(a.state, 'reconnecting'); assert.strictEqual(a.attempts, 1); assert.match(a.lastError, /network down/);
  assert.strictEqual(timers.q[0].ms, 100);
  assert.strictEqual(await timers.runNext(), 100);
  assert.strictEqual(a.state, 'reconnecting'); assert.strictEqual(timers.q[0].ms, 200, 'second delay doubles');
  await timers.runNext();
  assert.strictEqual(a.state, 'connected'); assert.strictEqual(a.attempts, 0); assert.strictEqual(a.lastError, null); assert.strictEqual(connects, 3);

  // connection drops -> backoff restarts from the minimum
  failures = 1;
  a.lost(new Error('socket closed'));
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.strictEqual(a.state, 'reconnecting'); assert.strictEqual(timers.q[0].ms, 100);
  await timers.runNext();               // fails once more
  assert.strictEqual(timers.q[0].ms, 200);
  await timers.runNext();
  assert.strictEqual(a.state, 'connected');

  // manual reconnect skips the wait; stop() cancels pending retries
  failures = 5;
  await a.reconnect();
  assert.strictEqual(a.state, 'reconnecting'); assert.strictEqual(timers.q.length, 1);
  await a.stop();
  assert.strictEqual(a.state, 'stopped'); assert.strictEqual(timers.q.length, 0, 'no retry after stop');
  assert.ok(disconnects >= 3);

  // fatal error: no retries
  class Fatal extends ChatAdapter { async connect() { throw fatal('Kick not connected', 'not_configured'); } }
  const f = new Fatal({ platform: 'kick', userId: 1, timers });
  await f.start();
  assert.strictEqual(f.state, 'not_configured'); assert.strictEqual(timers.q.length, 0);
  const st = f.status();
  for (const k of ['platform', 'state', 'lastError', 'attempts', 'nextRetryAt', 'viewers']) assert.ok(k in st, k);
});

test('stale attempts are ignored after stop (no zombie connections)', async () => {
  let release; let disconnected = 0;
  class Slow extends ChatAdapter { connect() { return new Promise((r) => { release = r; }); } async disconnect() { disconnected++; } }
  const a = new Slow({ platform: 'test', userId: 1, timers: fakeTimers() });
  const p = a.start();
  await a.stop();
  release(); await p;
  assert.strictEqual(a.state, 'stopped');
  assert.ok(disconnected >= 2, 'late connection was torn down');
});

test('TTS filter: leetspeak, repeated chars, spaced letters, allow-list, links, emotes, spam', () => {
  const say = (text, o) => prepareSpeech([{ type: 'text', text }], o);
  assert.deepStrictEqual(say('what the fuuuuuck'), { text: 'what the beep' });
  assert.deepStrictEqual(say('sh1t and $hit and 5h!t'), { text: 'beep and beep and beep' });
  assert.deepStrictEqual(say('f u c k this'), { text: 'beep this' });
  assert.deepStrictEqual(say('f.u.c.k this'), { text: 'beep this' });
  assert.deepStrictEqual(say('a$$hole'), { text: 'beep' });
  assert.deepStrictEqual(say('asssss'), { text: 'beep' });
  assert.deepStrictEqual(say('BITCHES'), { text: 'beep' });
  assert.deepStrictEqual(say('motherfucker'), { text: 'beep' });
  assert.deepStrictEqual(say('f*ck'), { text: 'beep' });
  assert.deepStrictEqual(say('as a class we pass the grass in Scunthorpe, assassin'), { text: 'as a class we pass the grass in Scunthorpe, assassin' });
  assert.deepStrictEqual(say('fuck', { profanity: 'skip' }), { skip: 'profanity' });
  assert.deepStrictEqual(say('fuck', { profanity: 'off' }), { text: 'fuck' });
  assert.deepStrictEqual(say('custom badword here', { blockedWords: ['badword'] }), { text: 'custom beep here' });
  assert.deepStrictEqual(say('go to https://evil.example/x?y=1 now'), { text: 'go to link now' });
  assert.deepStrictEqual(say('visit evil.com/promo'), { text: 'visit link' });
  assert.deepStrictEqual(say('visit evil.com', { links: 'remove' }), { text: 'visit' });
  assert.deepStrictEqual(say('visit evil.com', { links: 'skip' }), { skip: 'link' });
  assert.deepStrictEqual(say('hahahahahahahaha nooooooo!!!!!!!'), { text: 'hahaha nooo!!!' });
  assert.deepStrictEqual(say('🍕🍕🍕'), { skip: 'empty' });
  assert.deepStrictEqual(say('x'.repeat(50) + ' ' + 'y'.repeat(300), { maxChars: 60 }), { skip: 'spam' });   // walls of one giant word are spam
  assert.deepStrictEqual(say('word '.repeat(80), { maxChars: 60 }).text.length <= 60, true);
  const frags = [{ type: 'text', text: 'nice ' }, { type: 'emote', name: 'KEKW', url: 'https://files.kick.com/emotes/1/fullsize' }];
  assert.deepStrictEqual(prepareSpeech(frags, { emotes: 'strip' }), { text: 'nice' });
  assert.deepStrictEqual(prepareSpeech(frags, { emotes: 'read' }), { text: 'nice KEKW' });
  assert.deepStrictEqual(prepareSpeech([{ type: 'emote', name: 'KEKW', url: 'https://files.kick.com/emotes/1/fullsize' }], { emotes: 'strip' }), { skip: 'empty' });
  assert.deepStrictEqual(say('!tts hello', { stripPrefix: '!tts' }), { text: 'hello' });
  assert.strictEqual(filterProfanity('Niger and Nigeria').hits, 0);
});

test('TTS rate limits: global per minute + per-user cooldown', () => {
  let now = 0;
  const rl = new TtsRateLimiter({ perMinute: 3, userCooldownMs: 10000, now: () => now });
  const go = (u) => { const r = rl.check(u); if (r.ok) rl.commit(u); return r.ok ? 'ok' : r.reason; };
  assert.deepStrictEqual(['a', 'a', 'b', 'c', 'd'].map(go), ['ok', 'user_cooldown', 'ok', 'ok', 'rate_limit']);
  now = 10001; assert.strictEqual(go('a'), 'rate_limit', 'window still full');
  now = 60001; assert.strictEqual(go('a'), 'ok');
  assert.strictEqual(go('e'), 'ok');
});

function ttsHarness(over = {}, { voices = 3, serverOk = true } = {}) {
  let now = 1000;
  const sent = []; const timers = fakeTimers();
  const settings = merge(DEFAULTS, { tts: { mode: 'all', readUsername: false, perMinute: 100, userCooldownSec: 0, maxQueue: 3, ...over } }).tts;
  const sink = { connected: true, voices };
  const svc = new TtsService({
    userId: 1, getSettings: () => settings, now: () => now, timers,
    sink: { info: () => (sink.connected ? { connected: true, voices: sink.voices } : { connected: false }), send: (m) => { if (!sink.connected && m.type === 'tts') return false; sent.push(m); return true; } },
    engines: { available: () => serverOk }, synth: async (id, text) => `/chat-audio/tok/${id}-${text.length}`,
  });
  const msg = (text, user = 'v' + Math.random().toString(36).slice(2, 6), extra = {}) => makeMessage({ platform: 'kick', user, text, ...extra });
  return { svc, sent, timers, settings, sink, msg, advance: (ms) => { now += ms; }, tts: () => sent.filter((m) => m.type === 'tts') };
}

test('TTS queue: one at a time, drop-oldest at max length, skip and clear', async () => {
  const h = ttsHarness();
  for (const t of ['one', 'two', 'three', 'four', 'five']) h.svc.consider(h.msg(t));
  assert.deepStrictEqual(h.tts().map((m) => m.text), ['one'], 'only the first is sent');
  assert.deepStrictEqual(h.svc.queue.map((i) => i.text), ['three', 'four', 'five'], 'queue max 3: "two" (oldest) dropped');
  assert.strictEqual(h.svc.counters.dropped, 1);
  h.svc.done(h.tts()[0].id, true);
  assert.deepStrictEqual(h.tts().map((m) => m.text), ['one', 'three']);
  h.svc.skip();
  assert.ok(h.sent.some((m) => m.type === 'tts_cancel'));
  assert.strictEqual(h.tts().at(-1).text, 'four');
  h.svc.clear();
  assert.strictEqual(h.svc.queue.length, 0); assert.strictEqual(h.svc.playing, null);
  assert.strictEqual(h.svc.counters.spoken, 1);
});

test('TTS modes, platform toggles, ignored users, !commands, subs/donors', () => {
  let h = ttsHarness({ mode: 'command' });
  assert.deepStrictEqual(h.svc.consider(h.msg('hello')), { skipped: 'no_command' });
  assert.ok(h.svc.consider(h.msg('!tts hello')).queued);
  assert.strictEqual(h.tts()[0].text, 'hello');
  assert.deepStrictEqual(h.svc.consider(h.msg('!ttsfoo hi')), { skipped: 'no_command' });
  h = ttsHarness({ mode: 'all' });
  assert.deepStrictEqual(h.svc.consider(h.msg('!points')), { skipped: 'bot_command' });
  assert.deepStrictEqual(h.svc.consider(h.msg('hi', 'botrix')), { skipped: 'ignored_user' });
  h.settings.platforms.kick = false;
  assert.deepStrictEqual(h.svc.consider(h.msg('hi')), { skipped: 'platform_off' });
  h = ttsHarness({ mode: 'subs_donors' });
  assert.deepStrictEqual(h.svc.consider(h.msg('hi', 'pleb')), { skipped: 'not_sub_or_donor' });
  assert.ok(h.svc.consider(h.msg('hi', 'subby', { badges: [{ type: 'subscriber', text: 'Sub' }] })).queued);
  h.svc.isDonor = (m) => m.user === 'tipper';
  assert.ok(h.svc.consider(h.msg('hi', 'tipper')).queued);
  h = ttsHarness({ mode: 'off' });
  assert.deepStrictEqual(h.svc.consider(h.msg('hi')), { skipped: 'off' });
  h = ttsHarness({ readUsername: true });
  h.svc.consider(h.msg('hello', 'cool_guy99'));
  assert.strictEqual(h.tts()[0].text, 'cool guy says: hello');
  h = ttsHarness({ perMinute: 2, userCooldownSec: 30 });
  assert.ok(h.svc.consider(h.msg('a', 'x')).queued);
  assert.deepStrictEqual(h.svc.consider(h.msg('b', 'x')), { skipped: 'user_cooldown' });
  assert.ok(h.svc.consider(h.msg('c', 'y')).queued);
  assert.deepStrictEqual(h.svc.consider(h.msg('d', 'z')), { skipped: 'rate_limit' });
});

test('TTS: tip alerts take priority (hold + interrupt + requeue), sink timeouts, no-voices fallback, offline sink', async () => {
  const h = ttsHarness();
  h.svc.consider(h.msg('chat one'));
  const first = h.tts()[0];
  h.svc.tipStarted(5000);
  assert.ok(h.sent.some((m) => m.type === 'tts_cancel' && m.id === first.id), 'current chat cut off');
  assert.strictEqual(h.svc.playing, null);
  assert.strictEqual(h.svc.queue[0].id, first.id, 'interrupted item re-queued at the front');
  h.svc.consider(h.msg('chat two'));
  assert.strictEqual(h.tts().length, 1, 'nothing plays during the tip hold');
  h.advance(5100);
  const pump = h.timers.q.find((t) => t.ms > 4000);
  await pump.fn();
  assert.strictEqual(h.tts().at(-1).id, first.id, 'resumes with the interrupted item after the hold');

  // sink never answers -> timeout frees the queue
  const t = h.timers.q.find((x) => x.ms >= 8000);
  await t.fn();
  assert.strictEqual(h.svc.counters.timeouts, 1);
  assert.strictEqual(h.tts().at(-1).text, 'chat two');

  // overlay without voices -> server audio
  const v = ttsHarness({ autoFallback: true }, { voices: 0 });
  v.svc.consider(v.msg('needs audio'));
  await new Promise((r) => setImmediate(r));
  assert.match(v.tts()[0].audioUrl, /^\/chat-audio\//);
  // overlay claims voices but then reports none -> re-sent with audio
  const w = ttsHarness({ autoFallback: true }, { voices: 2 });
  w.svc.consider(w.msg('try browser'));
  assert.strictEqual(w.tts()[0].audioUrl, undefined);
  w.svc.done(w.tts()[0].id, false, 'no_voices');
  await new Promise((r) => setImmediate(r));
  assert.match(w.tts()[1].audioUrl, /^\/chat-audio\//);
  assert.strictEqual(w.svc.counters.fallbacks, 1);
  // engine=server always uses audio
  const s = ttsHarness({ engine: 'server' });
  s.svc.consider(s.msg('server'));
  await new Promise((r) => setImmediate(r));
  assert.ok(s.tts()[0].audioUrl);
  // no overlay connected: queued, played when one connects
  const o = ttsHarness();
  o.sink.connected = false;
  o.svc.consider(o.msg('later'));
  assert.strictEqual(o.tts().length, 0); assert.strictEqual(o.svc.queue.length, 1);
  o.sink.connected = true; o.svc.sinkChanged();
  assert.strictEqual(o.tts()[0].text, 'later');
  // pause/resume
  const p = ttsHarness();
  p.svc.pause(); p.svc.consider(p.msg('held'));
  assert.strictEqual(p.tts().length, 0);
  p.svc.resume(); assert.strictEqual(p.tts().length, 1);
});

test('settings validation', () => {
  const cur = merge(DEFAULTS, {});
  const ok = validateChatSettings({ mode: 'command', command: '!say', platform_kick: '1', ignored_users: 'Nightbot, @SomeBot  other', blocked_words: '', read_username: '1', per_minute: '5', user_cooldown_sec: '10', max_queue: '4', max_chars: '150', profanity: 'mask', links: 'replace', emotes: 'read', engine: 'server', server_engine: 'espeak-ng', auto_fallback: '1', voice: 'en-us', rate: '1.2', volume: '0.8' }, cur, 'tts');
  assert.ok(ok.value, ok.error);
  assert.deepStrictEqual(ok.value.tts.ignoredUsers, ['nightbot', 'somebot', 'other']);
  assert.strictEqual(ok.value.tts.platforms.rumble, false);
  assert.match(validateChatSettings({ ...ok, mode: 'shout' }, cur, 'tts').error, /mode/);
  assert.match(validateChatSettings({ mode: 'all', command: '!tts', per_minute: '0' }, cur, 'tts').error, /per minute/);
  assert.ok(validateChatSettings({ kick_alert_follow: '1' }, cur, 'alerts').value.kickAlerts.follow);
  assert.strictEqual(validateChatSettings({ max_lines: '10', font_size: '20', fade_after_sec: '15', emote_max: '30', emote_size: '48', emote_duration: '6', emote_style: 'bounce' }, cur, 'overlay').value.kickAlerts.sub, cur.kickAlerts.sub, 'chat overlay form leaves the alert types alone');
});

test('server TTS engines: availability, espeak-ng/piper argument safety, Google request shape (mocked)', async () => {
  const { createEngines } = require('../src/chat/tts/engines');
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push({ url, o }); return { ok: true, status: 200, json: async () => ({ audioContent: Buffer.from('ID3fake').toString('base64') }) }; };
  const e = createEngines({ espeakBin: null, piperBin: null, piperModel: '', googleKey: 'test-key', maxConcurrent: 1 }, { fetchImpl });
  assert.deepStrictEqual(e.list().map((x) => [x.id, x.available]), [['espeak-ng', false], ['piper', false], ['google', true]]);
  assert.strictEqual(e.firstAvailable(), 'google');
  const r = await e.synthesize('google', 'hello there', { voice: 'en-US-Neural2-C', rate: 1.2 });
  assert.strictEqual(r.mime, 'audio/mpeg'); assert.strictEqual(r.data.toString(), 'ID3fake');
  assert.strictEqual(calls[0].url, 'https://texttospeech.googleapis.com/v1/text:synthesize');
  assert.strictEqual(calls[0].o.headers['X-Goog-Api-Key'], 'test-key');
  const body = JSON.parse(calls[0].o.body);
  assert.deepStrictEqual(body.voice, { languageCode: 'en-US', name: 'en-US-Neural2-C' });
  assert.strictEqual(body.input.text, 'hello there');
  await assert.rejects(e.synthesize('espeak-ng', 'x'), /not available|unavailable/i);
  const none = createEngines({ disabled: true, espeakBin: '/usr/bin/espeak-ng', googleKey: 'k' }, { fetchImpl });
  assert.strictEqual(none.available(), false, 'TTS_SERVER_DISABLED turns every engine off');
});
