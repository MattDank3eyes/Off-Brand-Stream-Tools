#!/usr/bin/env node
'use strict';
// End-to-end test for the Rumble poller: mock Rumble API (scripts/mock-rumble.js, fake key) ->
// real server.js child process -> WebSocket client (what the overlay sees). Run: npm run test:rumble
const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { createMockRumble } = require('./mock-rumble');
const { cleanChatText, buildRedactor } = require('../src/rumble');

const KEY = 'SECRETTESTKEY_abc123XYZ789';
const STREAM_KEY = 'MOCK_STREAM_KEY_DO_NOT_LOG';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
function check(name, fn) { return Promise.resolve().then(fn).then(() => { passed++; console.log('  ok   ' + name); }, (e) => { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }); }
async function waitFor(fn, ms = 6000, what = 'condition') { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what); await sleep(50); } }

async function startMock() {
  const m = createMockRumble({ key: KEY });
  await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  m.port = m.server.address().port;
  m.call = (p) => fetch(`http://127.0.0.1:${m.port}${p}`).then((r) => r.json());
  return m;
}
async function startServer(mock, port, extraEnv = {}) {
  const env = { PATH: process.env.PATH, PORT: String(port), HOST: '127.0.0.1',
    RUMBLE_API_URL: `http://127.0.0.1:${mock.port}/-livestream-api/get-data?key=${KEY}`, RUMBLE_POLL_INTERVAL_SEC: '0.3', ...extraEnv };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, cwd: path.join(__dirname, '..') });
  let out = ''; child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  await waitFor(() => /listening on/.test(out), 5000, 'server start');
  const api = (p) => fetch(`http://127.0.0.1:${port}${p}`).then((r) => r.json());
  return { child, logs: () => out, api, stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }) };
}
function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`); const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs })); ws.on('error', reject);
  });
}
const tips = (c) => c.msgs.filter((m) => m.type === 'tip');
const chats = (c) => c.msgs.filter((m) => m.type === 'chat');
const enc = encodeURIComponent;

(async () => {
  console.log('unit: helpers');
  await check('cleanChatText masks profanity (incl. leetspeak), replaces URLs, truncates', () => {
    assert.strictEqual(cleanChatText('what the f\u0075ck http://x.io/a b', 50), 'what the **** link b');
    assert.strictEqual(cleanChatText('sh1t damn', 50), '**** ****');
    assert.strictEqual(cleanChatText('x'.repeat(300), 200).length, 200);
    assert.strictEqual(cleanChatText('fuck', 50, false), 'fuck');
  });
  await check('redactor strips key from URL, query strings, stream_key', () => {
    const r = buildRedactor(`https://rumble.com/-livestream-api/get-data?key=${KEY}`);
    const s = r(`fail https://rumble.com/-livestream-api/get-data?key=${KEY} again ${KEY} "stream_key": "ABCDEF" ?key=other12345`);
    assert.ok(!s.includes(KEY) && !s.includes('ABCDEF') && !s.includes('other12345'), s);
  });

  // ---------- Phase A: chat TTS on, command mode ----------
  console.log('phase A: rants + chat (command mode), dedupe, first-poll skip, not-live, errors');
  const mock = await startMock();
  const PORT = 3199;
  const srv = await startServer(mock, PORT, { RUMBLE_CHAT_TTS: 'on', RUMBLE_CHAT_MODE: 'command', RUMBLE_CHAT_USER_COOLDOWN_SEC: '2', RUMBLE_CHAT_RATE_PER_MIN: '4', RUMBLE_CHAT_MAX_LEN: '120' });
  const c = await connectWs(PORT);
  await waitFor(async () => (await srv.api('/api/rumble/status')).baselined, 5000, 'baseline');
  await sleep(1200);   // several more polls
  await check('first poll skips seeded history (3 old items, none emitted)', async () => {
    const st = await srv.api('/api/rumble/status');
    assert.strictEqual(c.msgs.length, 0, JSON.stringify(c.msgs));
    assert.strictEqual(st.state, 'live'); assert.strictEqual(st.live, true); assert.ok(st.polls >= 3);
    assert.strictEqual(st.streams[0].watchingNow, 19);
  });

  mock.addRant('Alice', 500, 'Great stream!');
  await waitFor(() => tips(c).length >= 1, 4000, 'rant tip');
  await sleep(1200);
  await check('rant becomes a tip event {platform rumble, source rant, donor, amount, message}, exactly once', () => {
    assert.strictEqual(tips(c).length, 1);
    const t = tips(c)[0];
    assert.deepStrictEqual([t.platform, t.source, t.donor, t.amount, t.currency, t.message], ['rumble', 'rant', 'Alice', 5, 'USD', 'Great stream!']);
  });

  mock.addRant('Bob', 250, 'same'); mock.addRant('Bob', 250, 'same');   // identical items in the same second = two real rants
  await waitFor(() => tips(c).length >= 3, 4000, 'two identical rants');
  await sleep(1000);
  await check('two identical rants in one window both emitted (multiset), still no repeats', () => {
    assert.strictEqual(tips(c).length, 3);
    assert.deepStrictEqual(tips(c).slice(1).map((t) => t.amount), [2.5, 2.5]);
  });

  mock.addChat('Alice', '!tts hello world');
  mock.addChat('Alice', '!tts again too soon');                          // per-user cooldown
  mock.addChat('Bob', 'just chatting, no command');                      // not a command
  mock.addChat('Bob', '!tts what the f\u0075ck http://evil.example/x');  // filtered
  mock.addChat('Carol', '!tts ' + 'long '.repeat(80));                   // truncated
  await waitFor(() => chats(c).length >= 3, 4000, 'chat events');
  mock.addChat('Dave', '!tts four'); mock.addChat('Erin', '!tts five');   // 4th ok, 5th over 4/min
  await waitFor(() => chats(c).length >= 4, 4000, 'fourth chat'); await sleep(1200);
  await check('chat: only !tts messages, prefix stripped, profanity masked, URL->link, truncated', () => {
    const m = chats(c).map((x) => x.message);
    assert.strictEqual(m[0], 'hello world');
    assert.strictEqual(m[1], 'what the **** link');
    assert.ok(m[2].length <= 120 && m[2].endsWith('\u2026'), m[2]);
    assert.strictEqual(m[3], 'four');
    const e = chats(c)[0];
    assert.deepStrictEqual([e.platform, e.source, e.user], ['rumble', 'chat', 'Alice']);
  });
  await check('chat: per-user cooldown, no-command skip, global rate limit counted; nothing emitted twice', async () => {
    const st = await srv.api('/api/rumble/status');
    assert.strictEqual(chats(c).length, 4);
    assert.strictEqual(st.counters.chatSkipped.userCooldown, 1);
    assert.strictEqual(st.counters.chatSkipped.noCommand >= 1, true);
    assert.strictEqual(st.counters.chatSkipped.rateLimit, 1);
    assert.strictEqual(st.counters.chatEmitted, 4); assert.strictEqual(st.counters.rantsEmitted, 3);
  });

  // overlay disconnected: rant queued & delivered on reconnect; chat dropped
  c.ws.close(); await sleep(300);
  mock.addRant('Zed', 1200, 'while overlay was closed'); mock.addChat('Frank', '!tts dropped while closed');
  await sleep(1200);
  const c2 = await connectWs(PORT); await sleep(600);
  await check('tip queued while overlay closed is delivered on reconnect; chat TTS is not replayed', () => {
    assert.deepStrictEqual(tips(c2).map((t) => t.donor), ['Zed']); assert.strictEqual(chats(c2).length, 0);
  });

  // not live
  await mock.call('/mock/offline'); await waitFor(async () => (await srv.api('/api/rumble/status')).state === 'not_live', 4000, 'not_live');
  await sleep(700);
  await check('not-live ("livestreams": []) handled: state not_live, nothing emitted, no error', async () => {
    const st = await srv.api('/api/rumble/status');
    assert.strictEqual(st.live, false); assert.strictEqual(st.consecutiveErrors, 0); assert.strictEqual(c2.msgs.length, 1);
  });
  await mock.call('/mock/live'); await sleep(1000);
  await check('stream flickering offline->online does not replay items', () => assert.strictEqual(c2.msgs.length, 1));

  // errors + backoff + recovery
  await mock.call('/mock/fail?code=500&n=3');
  const hits0 = (await mock.call('/mock/hits')).hits;
  mock.addRant('Yan', 300, 'added during outage');
  await waitFor(async () => (await srv.api('/api/rumble/status')).state === 'error', 4000, 'error state');
  const stErr = await srv.api('/api/rumble/status');
  await check('HTTP 500 -> state error, lastError set (no key in it)', () => { assert.ok(/HTTP 500/.test(stErr.lastError)); assert.ok(!JSON.stringify(stErr).includes(KEY)); });
  await waitFor(async () => (await srv.api('/api/rumble/status')).state === 'live', 12000, 'recovery');
  const hits1 = (await mock.call('/mock/hits')).hits;
  await sleep(500);
  await check('backs off (3 failures took far fewer than the ~13 polls plain 0.3s polling would make) and recovers', () => {
    assert.ok(hits1 - hits0 < 8, `hits during outage+recovery: ${hits1 - hits0}`);
  });
  await check('rant added during outage emitted once after recovery', () => assert.deepStrictEqual(tips(c2).map((t) => t.donor), ['Zed', 'Yan']));
  await mock.call('/mock/fail?code=429&n=1'); await sleep(2500);
  await check('HTTP 429 handled without crash', async () => assert.strictEqual((await srv.api('/health')).ok, true));

  // 50-item window cap: push 60 rants; mock keeps last 50, all 50 new ones must come through once
  const before = tips(c2).length;
  for (let i = 0; i < 60; i++) mock.addRant('Bulk', 100 + i, `bulk ${i}`);
  await sleep(2500);
  await check('window cap (50): 50 retained bulk rants emitted exactly once each', () => assert.strictEqual(tips(c2).length - before, 50));

  const logs = srv.logs(); const statusJson = JSON.stringify(await srv.api('/api/rumble/status'));
  await check('key never appears in server logs or /api/rumble/status; stream_key never logged', () => {
    assert.ok(!logs.includes(KEY), 'key in logs'); assert.ok(!statusJson.includes(KEY), 'key in status');
    assert.ok(!logs.includes(STREAM_KEY) && !statusJson.includes(STREAM_KEY));
    assert.ok(/\[rumble\] polling http:\/\/127\.0\.0\.1:\d+\/-livestream-api\/get-data\?key=\[redacted\]/.test(logs), logs);
  });
  c2.ws.close(); await srv.stop();

  // ---------- Phase B: wrong key ----------
  console.log('phase B: wrong key (403)');
  const bad = await startServer(mock, 3198, { RUMBLE_API_URL: `http://127.0.0.1:${mock.port}/-livestream-api/get-data?key=WRONGKEY_secret999` });
  await waitFor(async () => (await bad.api('/api/rumble/status')).state === 'error', 4000, 'error');
  await check('403 reported as key rejected; wrong key not logged', async () => {
    const st = await bad.api('/api/rumble/status');
    assert.ok(/HTTP 403/.test(st.lastError)); assert.ok(!bad.logs().includes('WRONGKEY_secret999')); assert.ok(!JSON.stringify(st).includes('WRONGKEY'));
  });
  await bad.stop();

  // ---------- Phase C: chat TTS default off ----------
  console.log('phase C: chat TTS off by default (rants still flow)');
  await mock.call('/mock/ok');
  const off = await startServer(mock, 3197);
  const c3 = await connectWs(3197);
  await waitFor(async () => (await off.api('/api/rumble/status')).baselined, 4000, 'baseline');
  mock.addChat('Gina', '!tts should be ignored'); mock.addRant('Hal', 700, 'rant still works');
  await waitFor(() => tips(c3).length >= 1, 4000, 'rant'); await sleep(800);
  await check('RUMBLE_CHAT_TTS unset => no chat events, rant delivered', async () => {
    assert.strictEqual(chats(c3).length, 0); assert.strictEqual(tips(c3)[0].donor, 'Hal');
    const st = await off.api('/api/rumble/status'); assert.strictEqual(st.chat.enabled, false);
  });
  c3.ws.close(); await off.stop();

  // ---------- Phase D: all-messages mode ----------
  console.log('phase D: all-messages mode');
  const all = await startServer(mock, 3196, { RUMBLE_CHAT_TTS: 'on', RUMBLE_CHAT_MODE: 'all', RUMBLE_CHAT_IGNORE_USERS: 'Nightbot' });
  const c4 = await connectWs(3196);
  await waitFor(async () => (await all.api('/api/rumble/status')).baselined, 4000, 'baseline');
  mock.addChat('Ivy', 'any message works'); mock.addChat('Nightbot', 'ignored bot'); mock.addChat('Jo', '!tts prefix is not stripped in all mode');
  await waitFor(() => chats(c4).length >= 2, 4000, 'chats'); await sleep(800);
  await check('all mode: every message (minus ignored users) is spoken', () => {
    assert.deepStrictEqual(chats(c4).map((x) => x.user), ['Ivy', 'Jo']);
  });
  c4.ws.close(); await all.stop();

  // ---------- Phase E: poller disabled without URL ----------
  const none = await startServer(mock, 3195, { RUMBLE_API_URL: '' });
  await check('no RUMBLE_API_URL => poller disabled, status endpoint still answers', async () => {
    const st = await none.api('/api/rumble/status'); assert.strictEqual(st.state, 'disabled'); assert.strictEqual(st.enabled, false);
  });
  await none.stop();

  mock.server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('test harness error:', e); process.exit(2); });
