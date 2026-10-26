'use strict';
// Per-user Rumble pollers against the local mock API (scripts/mock-rumble.js; fake keys, no network).
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, overlay, sleep, waitFor, newUser } = require('../testlib/helpers');
const { chatSocket } = require('../testlib/chat-helpers');
const { createMockRumble } = require('../scripts/mock-rumble');
const { cleanChatText, buildRedactor } = require('../src/rumble');

async function mock(key) {
  const m = createMockRumble({ key });
  await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  m.url = `http://127.0.0.1:${m.server.address().port}/-livestream-api/get-data?key=${key}`;
  m.ctl = (p) => fetch(`http://127.0.0.1:${m.server.address().port}${p}`);
  return m;
}

test('helpers: chat cleaning and key redaction', () => {
  assert.strictEqual(cleanChatText('what the f\u0075ck http://x.io/a b', 50), 'what the **** link b');
  assert.strictEqual(cleanChatText('x'.repeat(300), 200).length, 200);
  const r = buildRedactor('https://rumble.com/-livestream-api/get-data?key=SECRETKEY123');
  assert.ok(!r('fail https://rumble.com/-livestream-api/get-data?key=SECRETKEY123 SECRETKEY123 "stream_key": "ABCDEF"').match(/SECRETKEY123|ABCDEF/));
});

test('each user has an independent poller; rants/chat go only to that user', async () => {
  const KA = 'ALICEKEY_secret_1234567', KB = 'BOBKEY_secret_7654321';
  const ma = await mock(KA), mb = await mock(KB);
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    assert.strictEqual((await A.settings('/settings/rumble', { action: 'save', url: ma.url })).status, 303);
    assert.strictEqual((await B.settings('/settings/rumble', { action: 'save', url: mb.url })).status, 303);
    await A.settings('/settings/overlay', { max_length: '200', voice: '', hold_ms: '1000' });   // short tip hold: chat TTS waits for tips
    // chat TTS (unified, Chat & TTS page): A reads !tts messages, B has it off (default)
    await A.settings('/settings/chat', { section: 'tts', mode: 'command', command: '!tts', platform_rumble: '1', ignored_users: '', blocked_words: '', read_username: '1', per_minute: '6', user_cooldown_sec: '30', max_queue: '10', max_chars: '200', profanity: 'mask', links: 'replace', emotes: 'strip', engine: 'browser', server_engine: 'espeak-ng', voice: '', rate: '1', volume: '1' });
    assert.strictEqual(app.pollers.count(), 2);
    const oa = await overlay(app, A.user.overlay_token), ob = await overlay(app, B.user.overlay_token);
    const ca = await chatSocket(app, A.user.overlay_token, { voices: 3 }), cb = await chatSocket(app, B.user.overlay_token, { voices: 3 });
    await waitFor(() => app.pollers.status(A.user.id).state === 'live' && app.pollers.status(B.user.id).state === 'live', 10000, 'both live');
    await sleep(500);
    assert.strictEqual(oa.tips().length + ob.tips().length, 0, 'seeded history is not replayed');

    ma.addRant('RantFan', 500, 'rant for alice');
    ma.addChat('Viewer', '!tts hello alice');
    mb.addChat('Viewer', '!tts hello bob');         // B has chat TTS off (default)
    await waitFor(() => oa.tips().length === 1 && ca.of('tts').length === 1, 10000, 'A rant + chat TTS');
    await sleep(600);
    assert.deepStrictEqual([oa.tips()[0].platform, oa.tips()[0].source, oa.tips()[0].donor, oa.tips()[0].amount], ['rumble', 'rant', 'RantFan', 5]);
    assert.strictEqual(ca.of('tts')[0].text, 'Viewer says: hello alice');
    assert.strictEqual(oa.chats().length, 0, 'chat TTS is no longer sent to the alert overlay');
    assert.strictEqual(cb.chat().length, 1, "B sees B's own chat"); assert.strictEqual(cb.chat()[0].text, '!tts hello bob');
    assert.strictEqual(ob.tips().length, 0); assert.strictEqual(cb.of('tts').length, 0, "B's chat TTS is off; nothing from A");

    mb.addRant('BobFan', 300, 'rant for bob');
    await waitFor(() => ob.tips().length === 1, 10000, 'B rant');
    await sleep(300);
    assert.strictEqual(oa.tips().length, 1);

    // errors in one user's poller do not affect the other; status never contains the key
    await ma.ctl('/mock/fail?code=500');
    await waitFor(() => app.pollers.status(A.user.id).state === 'error', 10000, 'A error');
    assert.strictEqual(app.pollers.status(B.user.id).state, 'live');
    const st = JSON.stringify((await A.client.get('/api/status')).json());
    assert.ok(!st.includes(KA) && !st.includes('MOCK_STREAM_KEY'));
    const logs = app.logger.lines.join('\n');
    assert.ok(!logs.includes(KA) && !logs.includes(KB) && !logs.includes('MOCK_STREAM_KEY_DO_NOT_LOG'));
    assert.ok(/\[user \d+\] \[rumble\] polling http:\/\/127\.0\.0\.1:\d+\/-livestream-api\/get-data\?key=\[redacted\]/.test(logs), logs);

    // removing the connection stops the poller
    await A.settings('/settings/rumble', { action: 'remove' });
    assert.strictEqual(app.pollers.status(A.user.id).state, 'not_configured');
    assert.strictEqual(app.pollers.count(), 1);
    oa.ws.close(); ob.ws.close(); ca.close(); cb.close();
  } finally { await app.close(); ma.server.close(); mb.server.close(); }
});

test('global poller limit is enforced and reported', async () => {
  const m = await mock('LIMITKEY_123456789');
  const app = await startApp({ maxPollers: 1 });
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    await A.settings('/settings/rumble', { action: 'save', url: m.url });
    await B.settings('/settings/rumble', { action: 'save', url: m.url });
    assert.strictEqual(app.pollers.count(), 1);
    assert.match(app.pollers.status(B.user.id).lastError, /limit/);
  } finally { await app.close(); m.server.close(); }
});

test('pollers resume after restart from the encrypted DB (file-backed)', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const m = await mock('RESTARTKEY_123456789');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-restart-'));
  const dbPath = path.join(dir, 'db.sqlite');
  let app = await startApp({ dbPath });
  const A = await newUser(app, 'alice');
  await A.settings('/settings/rumble', { action: 'save', url: m.url });
  await app.close();
  const raw = fs.readFileSync(dbPath).toString('latin1') + (fs.existsSync(dbPath + '-wal') ? fs.readFileSync(dbPath + '-wal').toString('latin1') : '');
  assert.ok(!raw.includes('RESTARTKEY_123456789'), 'key not in the database file');
  app = await startApp({ dbPath });
  try {
    await waitFor(() => app.pollers.status(A.user.id).state === 'live', 10000, 'poller restarted');
  } finally { await app.close(); m.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
