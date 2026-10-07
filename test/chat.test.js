'use strict';
// Chat subsystem integration: overlay endpoints, per-user isolation, Rumble chat + viewers, TTS end to end.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, overlay, sleep, waitFor, newUser } = require('../testlib/helpers');
const { chatSocket } = require('../testlib/chat-helpers');
const { createMockRumble } = require('../scripts/mock-rumble');
const { which } = require('../src/chat/config');

const fakeEngines = () => {
  const calls = [];
  return { calls, list: () => [{ id: 'fake', available: true }], available: () => true, firstAvailable: () => 'fake',
    synthesize: async (id, text) => { calls.push(text); return { mime: 'audio/wav', data: Buffer.from('RIFFfake' + text) }; } };
};
const testMsg = (U, text) => U.client.post('/api/chat/tts', { json: { action: 'test', text }, headers: { 'x-csrf-token': U.csrf } });
const ttsApi = (U, action) => U.client.post('/api/chat/tts', { json: { action }, headers: { 'x-csrf-token': U.csrf } });
const ttsForm = (over = {}) => ({ section: 'tts', mode: 'all', command: '!tts', platform_rumble: '1', platform_kick: '1', platform_test: '1', ignored_users: 'nightbot', blocked_words: '', per_minute: '30', user_cooldown_sec: '0', max_queue: '5', max_chars: '200', profanity: 'mask', links: 'replace', emotes: 'strip', engine: 'browser', server_engine: 'espeak-ng', auto_fallback: '1', voice: '', rate: '1', volume: '1', ...over });

test('overlay endpoints: pages, CSP, unknown tokens, WebSocket roles', async () => {
  const app = await startApp({ ttsEngines: fakeEngines() });
  try {
    const A = await newUser(app, 'alice');
    const t = A.user.overlay_token;
    for (const p of [`/chat/${t}`, `/widget/viewers/${t}`, `/widget/emotes/${t}`]) {
      const r = await fetch(app.url + p);
      assert.strictEqual(r.status, 200, p);
      const csp = r.headers.get('content-security-policy');
      assert.match(csp, /img-src[^;]*https:\/\/files\.kick\.com/); assert.doesNotMatch(csp, /unsafe-inline'[^;]*script|script-src[^;]*unsafe-inline/);
      const html = await r.text();
      assert.ok(!html.includes(t), 'token is read from the URL, not embedded');
      assert.match(html, /<script src="\/static\/chat-/);
    }
    for (const p of ['/chat/' + 'x'.repeat(32), '/widget/viewers/' + 'y'.repeat(32), '/widget/emotes/' + 'z'.repeat(32), '/chat-audio/' + 'x'.repeat(32) + '/abcdefgh12']) {
      assert.strictEqual((await fetch(app.url + p)).status, 404, p);
    }
    for (const f of ['chat-common.js', 'chat-overlay.js', 'chat-viewers.js', 'chat-emotes.js', 'chat-dashboard.js', 'chat-overlay.css', 'chat-panel.css']) {
      assert.strictEqual((await fetch(`${app.url}/static/${f}`)).status, 200, f);
    }
    await assert.rejects(chatSocket(app, 'q'.repeat(40)), (e) => e.status === 404);
    const c = await chatSocket(app, t, { role: 'chat' });
    const v = await chatSocket(app, t, { role: 'viewers' });
    const e = await chatSocket(app, t, { role: 'emotes' });
    await waitFor(() => c.of('config').length && c.of('history').length && v.of('viewers').length && e.of('config').length, 2000, 'initial frames');
    assert.strictEqual(c.of('config')[0].settings.overlay.maxLines, 12);
    assert.deepStrictEqual(v.of('viewers')[0], { type: 'viewers', total: 0, platforms: {} });
    // settings pushed live to open overlays
    await A.settings('/settings/chat', { section: 'overlay', max_lines: '5', font_size: '30', fade: '1', fade_after_sec: '10', show_badges: '1', show_icons: '1', emote_max: '20', emote_size: '48', emote_duration: '5', emote_style: 'bounce' });
    await waitFor(() => c.of('config').some((m) => m.settings.overlay.maxLines === 5 && m.settings.overlay.fontSize === 30), 2000, 'config push');
    await waitFor(() => e.of('config').some((m) => m.settings.emoteWall && m.settings.emoteWall.style === 'bounce'), 2000, 'emote config push');
    // regenerating the overlay token drops chat sockets too
    assert.strictEqual((await A.settings('/settings/regenerate', { which: 'overlay' })).status, 303);
    await waitFor(() => c.ws.readyState === 3 && v.ws.readyState === 3, 3000, 'chat sockets closed');
    assert.strictEqual((await fetch(`${app.url}/chat/${t}`)).status, 404);
  } finally { await app.close(); }
});

test("isolation: A's chat, viewers, emotes and TTS never reach B", async () => {
  const app = await startApp({ ttsEngines: fakeEngines() });
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    await A.settings('/settings/chat', ttsForm());
    await B.settings('/settings/chat', ttsForm());
    const ca = await chatSocket(app, A.user.overlay_token, { voices: 3 }), cb = await chatSocket(app, B.user.overlay_token, { voices: 3 });
    const ea = await chatSocket(app, A.user.overlay_token, { role: 'emotes' }), eb = await chatSocket(app, B.user.overlay_token, { role: 'emotes' });
    await sleep(150);
    assert.strictEqual((await testMsg(A, 'hello from alice')).status, 200);
    app.ctx.chat.ingest(A.user.id, { platform: 'kick', user: 'viewer', text: 'KEKW', fragments: [{ type: 'emote', name: 'KEKW', url: 'https://files.kick.com/emotes/37226/fullsize' }] });
    await waitFor(() => ca.chat().length === 2 && ca.of('tts').length >= 1 && ea.of('emotes').length === 1, 2000, 'A got chat, tts, emotes');
    await sleep(300);
    assert.strictEqual(cb.chat().length, 0); assert.strictEqual(cb.of('tts').length, 0); assert.strictEqual(eb.of('emotes').length, 0);
    assert.strictEqual(ca.chat()[0].text, 'hello from alice');
    // B's SSE/status/history do not contain A's messages
    const sb = (await B.client.get('/api/chat/status')).json();
    assert.strictEqual(sb.tts.queueLength, 0); assert.strictEqual(app.ctx.chat.hub.history(B.user.id).length, 0);
    // B cannot control A's TTS (CSRF bound to session; API acts on the caller only)
    assert.strictEqual((await B.client.post('/api/chat/tts', { json: { action: 'clear' }, headers: { 'x-csrf-token': A.csrf } })).status, 403);
    assert.strictEqual((await ttsApi(B, 'clear')).status, 200);
    assert.ok(app.ctx.chat.ensureUser(A.user.id).tts.playing, "A's TTS still playing after B cleared theirs");
    // B can't load A's audio with B's token
    const audio = await (async () => { await A.settings('/settings/chat', ttsForm({ engine: 'server' })); await testMsg(A, 'server audio please'); return waitFor(() => ca.of('tts').find((m) => m.audioUrl), 3000, 'audio url'); })().catch(() => null);
    if (audio) {
      const id = audio.audioUrl.split('/').pop();
      assert.strictEqual((await fetch(app.url + audio.audioUrl)).status, 200);
      assert.strictEqual((await fetch(`${app.url}/chat-audio/${B.user.overlay_token}/${id}`)).status, 404);
    }
    // unauthenticated API access
    const anon = await fetch(app.url + '/api/chat/status');
    assert.strictEqual(anon.status, 401);
    assert.strictEqual((await fetch(app.url + '/dashboard/chat', { redirect: 'manual' })).status, 302);
    [ca, cb, ea, eb].forEach((s) => s.close());
  } finally { await app.close(); }
});

test('Rumble: chat messages + watching_now feed the chat overlay and viewer widget (first poll skipped, deduped)', async () => {
  const KEY = 'CHATKEY_secret_1234567';
  const m = createMockRumble({ key: KEY });
  await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${m.server.address().port}/-livestream-api/get-data?key=${KEY}`;
  const app = await startApp({ ttsEngines: fakeEngines() });
  try {
    const A = await newUser(app, 'alice');
    const c = await chatSocket(app, A.user.overlay_token);
    const v = await chatSocket(app, A.user.overlay_token, { role: 'viewers' });
    await A.settings('/settings/rumble', { action: 'save', url });
    await waitFor(() => v.of('viewers').some((x) => x.platforms.rumble && x.platforms.rumble.count === 19), 4000, 'rumble viewers');
    const last = v.of('viewers').at(-1);
    assert.strictEqual(last.total, 19); assert.strictEqual(last.platforms.rumble.live, true);
    await sleep(500);
    assert.strictEqual(c.chat().length, 0, 'seeded history not replayed');
    m.addChat('Viewer', 'hello rumble chat');
    m.addChat('Viewer2', 'second');
    await waitFor(() => c.chat().length === 2, 4000, 'rumble chat');
    await sleep(600);
    assert.strictEqual(c.chat().length, 2, 'no duplicates across polls');
    const msg = c.chat()[0];
    assert.deepStrictEqual([msg.platform, msg.user, msg.displayName, msg.text], ['rumble', 'viewer', 'Viewer', 'hello rumble chat']);
    assert.match(msg.color, /^#[0-9a-f]{6}$/);
    const st = (await A.client.get('/api/chat/status')).json();
    assert.strictEqual(st.adapters.rumble.state, 'connected');
    assert.strictEqual(st.adapters.kick.state, 'unavailable', 'no Kick app configured');
    assert.strictEqual(st.adapters.x.state, 'awaiting_approval');
    assert.strictEqual(st.adapters.antislave.state, 'unavailable');
    assert.ok(!JSON.stringify(st).includes(KEY));
    // stream goes offline -> viewers drop out of the total
    await fetch(`http://127.0.0.1:${m.server.address().port}/mock/offline`);
    await waitFor(() => v.of('viewers').at(-1).total === 0, 4000, 'offline total');
    // removing Rumble stops the adapter
    await A.settings('/settings/rumble', { action: 'remove' });
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.rumble.state === 'not_configured', 3000, 'rumble removed');
    c.close(); v.close();
  } finally { await app.close(); m.server.close(); }
});

test('TTS end to end: single sink, tip alerts take priority, skip/clear, settings', async () => {
  const app = await startApp({ ttsEngines: fakeEngines() });
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/overlay', { tts_enabled: '1', max_length: '200', voice: '', hold_ms: '2000' });
    const bad = await A.settings('/settings/chat', ttsForm({ mode: 'yell' }));
    assert.strictEqual(bad.status, 400);
    assert.strictEqual((await A.settings('/settings/chat', ttsForm())).status, 303);
    const page = await A.client.get('/settings/chat');
    assert.strictEqual(page.status, 200); assert.match(page.text, /Chat text-to-speech/); assert.match(page.text, /value="all" selected/);

    const s1 = await chatSocket(app, A.user.overlay_token, { voices: 2 });
    const s2 = await chatSocket(app, A.user.overlay_token, { voices: 2 });   // second overlay: must not double-speak
    const tipOverlay = await overlay(app, A.user.overlay_token);
    await sleep(100);
    await testMsg(A, 'first message');
    await testMsg(A, 'second message');
    await waitFor(() => s1.of('tts').length === 1, 2000, 'first tts');
    await sleep(200);
    assert.strictEqual(s1.of('tts').length + s2.of('tts').length, 1, 'only one sink speaks, one item at a time');
    const first = s1.of('tts')[0];
    assert.strictEqual(first.text, 'first message');

    // tip arrives while chat is being read: chat is cut, tip plays, chat resumes after the hold
    assert.strictEqual((await A.testTip({ donor: 'BigTipper', amount: 5, message: 'tip!' })).status, 200);
    await waitFor(() => tipOverlay.tips().length === 1, 2000, 'tip delivered');
    await waitFor(() => s1.of('tts_cancel').some((m) => m.id === first.id), 2000, 'chat tts interrupted');
    const before = s1.of('tts').length;
    await sleep(800);
    assert.strictEqual(s1.of('tts').length, before, 'no chat TTS during the tip');
    await waitFor(() => s1.of('tts').length > before, 8000, 'chat TTS resumes after tip');
    assert.strictEqual(s1.of('tts').at(-1).id, first.id, 'interrupted message is replayed first');
    s1.send({ type: 'tts_done', id: first.id, ok: true });
    await waitFor(() => s1.of('tts').some((m) => m.text === 'second message'), 2000, 'queue continues');

    // donors count for subs_donors mode
    await A.settings('/settings/chat', ttsForm({ mode: 'subs_donors' }));
    await ttsApi(A, 'clear');
    const n = s1.of('tts').length;
    app.ctx.chat.ingest(A.user.id, { platform: 'kick', user: 'bigtipper', text: 'thanks for reading me' });
    app.ctx.chat.ingest(A.user.id, { platform: 'kick', user: 'randomviewer', text: 'not me' });
    await waitFor(() => s1.of('tts').length === n + 1, 2000, 'donor read');
    assert.match(s1.of('tts').at(-1).text, /thanks for reading me/);

    // skip / clear from the dashboard API
    await A.settings('/settings/chat', ttsForm({ mode: 'all' }));
    for (const t of ['q1', 'q2', 'q3']) app.ctx.chat.ingest(A.user.id, { platform: 'test', user: 'u' + t, text: t });
    let st = (await A.client.get('/api/chat/status')).json();
    assert.ok(st.tts.queueLength >= 2);
    assert.strictEqual((await ttsApi(A, 'skip')).status, 200);
    assert.strictEqual((await ttsApi(A, 'clear')).status, 200);
    st = (await A.client.get('/api/chat/status')).json();
    assert.strictEqual(st.tts.queueLength, 0); assert.strictEqual(st.tts.playing, null);
    assert.strictEqual((await ttsApi(A, 'explode')).status, 400);
    assert.strictEqual((await A.client.post('/api/chat/tts', { json: { action: 'skip' } })).status, 403, 'CSRF required');

    // closing the sink hands the queue to the other overlay
    app.ctx.chat.ingest(A.user.id, { platform: 'test', user: 'zed', text: 'handover' });
    await waitFor(() => s1.of('tts').some((m) => m.text === 'handover'), 2000);
    s1.close();
    await waitFor(() => s2.of('tts').some((m) => m.text === 'handover'), 3000, 'second overlay takes over');
    s2.close(); tipOverlay.ws.close();
  } finally { await app.close(); }
});

test('dashboard chat panel + SSE stream', async () => {
  const app = await startApp({ ttsEngines: fakeEngines() });
  try {
    const A = await newUser(app, 'alice');
    const page = await A.client.get('/dashboard/chat');
    assert.strictEqual(page.status, 200); assert.match(page.text, /chat-dashboard\.js/);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    const res = await fetch(app.url + '/api/chat/stream', { headers: { cookie: A.client.cookieHeader() } });
    assert.strictEqual(res.status, 200); assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader(); let buf = '';
    const until = async (re) => { const t0 = Date.now(); while (!re.test(buf)) { if (Date.now() - t0 > 3000) throw new Error('sse timeout: ' + buf); const { value, done } = await reader.read(); if (done) break; buf += Buffer.from(value).toString(); } };
    await until(/event: history/);
    await testMsg(A, 'into the dashboard');
    await until(/into the dashboard/);
    assert.match(buf, /event: msg/);
    await reader.cancel();
    const dash = await A.client.get('/dashboard');
    assert.match(dash.text, /\/dashboard\/chat/); assert.match(dash.text, /Kick/);
  } finally { await app.close(); }
});

test('server TTS: espeak-ng produces real WAV audio served at /chat-audio/<token>/<id>', { skip: !which('espeak-ng') && 'espeak-ng not installed' }, async () => {
  const app = await startApp({});
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/chat', ttsForm({ engine: 'server', server_engine: 'espeak-ng' }));
    const s = await chatSocket(app, A.user.overlay_token, { voices: 0 });
    await sleep(100);
    await testMsg(A, 'hello from the server voice');
    const m = await waitFor(() => s.of('tts').find((x) => x.audioUrl), 8000, 'audio url');
    const r = await fetch(app.url + m.audioUrl);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.headers.get('content-type'), 'audio/wav');
    const buf = Buffer.from(await r.arrayBuffer());
    assert.strictEqual(buf.slice(0, 4).toString(), 'RIFF'); assert.ok(buf.length > 5000);
    const st = (await A.client.get('/api/chat/status')).json();
    assert.ok(st.engines.some((e) => e.id === 'espeak-ng' && e.available));
    s.close();
  } finally { await app.close(); }
});

test('migration: the retired Rumble-only chat TTS setting moves into the unified chat TTS settings', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-mig-'));
  const dbPath = path.join(dir, 'db.sqlite');
  try {
    let app = await startApp({ dataDir: dir, dbPath });
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob'), C = await newUser(app, 'carol');
    // simulate an old database: legacy column set, no chat settings yet (C already chose a mode on Chat & TTS)
    app.store.db.prepare("UPDATE user_settings SET chat_tts_mode = 'command', max_length = 120 WHERE user_id = ?").run(A.user.id);
    app.store.db.prepare("UPDATE user_settings SET chat_tts_mode = 'all' WHERE user_id = ?").run(C.user.id);
    await C.settings('/settings/chat', ttsForm({ mode: 'subs_donors' }));
    await app.close();
    app = await startApp({ dataDir: dir, dbPath });
    const s = (u) => app.ctx.chat.getSettings(u.user.id).tts;
    assert.deepStrictEqual([s(A).mode, s(A).command, s(A).maxChars, s(A).readUsername], ['command', '!tts', 120, true]);
    assert.strictEqual(s(B).mode, 'off');
    assert.strictEqual(s(C).mode, 'subs_donors', 'an explicit new setting wins');
    for (const u of [A, B, C]) assert.strictEqual(app.store.getSettings(u.user.id).chat_tts_mode, 'off');
    // the old form field is gone and ignored
    const c2 = new (require('../testlib/helpers').Client)(app.url); await c2.login('alice');
    const page = await c2.get('/settings');
    assert.ok(!page.text.includes('name="chat_tts_mode"')); assert.match(page.text, /\/settings\/chat/);
    await app.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
