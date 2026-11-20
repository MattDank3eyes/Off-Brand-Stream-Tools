'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPreviewClock } = require('../desktop/preview-draw');
const { TwitchEvents } = require('../src/chat/adapters/twitch-events');
const { startApp, Client } = require('../testlib/helpers');

const SECRET = 'test-app-secret-test-app-secret-1234567890';

test('camera and screen composite paints at 29 fps or more', async () => {
  let both = 0;
  const clock = createPreviewClock({
    intervalMs: 33,
    paint(frame) {
      if (frame && frame.jpeg && frame.cameraJpeg) both += 1;
      return { drawn: true };
    },
  });
  const screen = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const camera = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xd9]);
  const started = Date.now();
  const timer = setInterval(() => {
    clock.push({ source: 'screen', jpeg: screen });
    clock.push({ source: 'camera', jpeg: camera });
  }, 33);
  await new Promise((r) => setTimeout(r, 1200));
  clearInterval(timer);
  const rate = clock.fps();
  clock.stop();
  assert.ok(rate >= 29, `painted ${rate} fps after ${Date.now() - started} ms, combined frames ${both}`);
  assert.ok(both >= 29, `combined paints ${both}`);
});

test('a portal grab is not left on a 1 fps timer', () => {
  const html = fs.readFileSync(path.join(__dirname, '../desktop/frame-grab.html'), 'utf8');
  const grab = fs.readFileSync(path.join(__dirname, '../desktop/broadcast/portal-grab.js'), 'utf8');
  assert.match(html, /requestVideoFrameCallback/);
  assert.match(html, /canvas\.width = 960/);
  assert.doesNotMatch(html, /setTimeout\(tick, 1000 \/ 30\)/);
  assert.match(grab, /setBackgroundThrottling\(false\)/);
  const page = fs.readFileSync(path.join(__dirname, '../src/routes/pages.js'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster.js'), 'utf8');
  assert.match(page, /Camera is in use by another app \(e\.g\. OBS\)\. Close it there, then click Retry/);
  assert.match(page, /id="camera-retry"/);
  assert.match(main, /explainCaptureFailure/);
  const owner = fs.readFileSync(path.join(__dirname, '../desktop/broadcast/capture-owner.js'), 'utf8');
  assert.match(owner, /Camera is in use by another app \(e\.g\. OBS\)\. Close it there, then click Retry/);
});

test('Twitch EventSub stops after a missing client id instead of retrying', async () => {
  let fetches = 0;
  const auth = {
    account: () => ({ user_id: '9' }),
    bearer: async () => 'tok',
    clientId: () => '',
    noteAuthFailure() { auth.failed = true; },
    scopes: () => [],
  };
  const ev = new TwitchEvents({
    uid: 1, auth, log: { warn() {}, info() {} },
    fetchImpl: async () => { fetches += 1; return new Response('{}', { status: 401 }); },
    WebSocketImpl: class { constructor() {} close() {} on() {} removeAllListeners() {} },
    onAlert() {}, onViewers() {}, onState() {},
  });
  await assert.rejects(() => ev.helixCall('GET', '/streams'), /Client ID is missing/);
  ev.retry(new Error('again'));
  assert.equal(fetches, 0);
  assert.equal(ev.status().authFailed, true);
  assert.equal(ev.status().state, 'needs_reconnect');
  assert.equal(ev.status().lastError, 'Reconnect Twitch.');
  assert.equal(auth.failed, true);
  assert.equal(ev.rt, undefined);
});

test('import saves X when the bundle has a device and stores the Twitch client id', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-040-'));
  const localDir = path.join(root, 'local');
  fs.mkdirSync(localDir, { recursive: true });
  const local = await startApp({ mode: 'local', appSecret: SECRET, dataDir: localDir, dbPath: path.join(localDir, 'stream-alerts.db'), hostedOrigin: 'http://127.0.0.1:9' });
  try {
    const body = {
      platforms: {
        x: { needs_reauth: true, device_id: 'devicex123', device_secret: 'secretx123', account: { id: '123456', login: 'dankx' }, access_token: 'x-access', expires_in: 7200, scope: 'tweet.read users.read offline.access' },
        twitch: { needs_reauth: true, account: { id: '9', login: 'dankc' } },
      },
    };
    const imported = await new Client(local.url).post('/auth/desktop/import', { json: body });
    assert.equal(imported.status, 200, imported.text);
    assert.deepStrictEqual(imported.json().saved, ['x']);
    const status = await new Client(local.url).get('/auth/desktop/status');
    assert.equal(status.json().x.login, 'dankx');
    const withId = await new Client(local.url).post('/auth/desktop/import', { json: { platforms: { twitch: { device_id: 'devicetwitch', device_secret: 'secrettwitch', account: { id: '99', login: 'dankc' }, access_token: 'tw-access', expires_in: 3600, scope: 'chat:read', client_id: 'abcdefghijklmnopqrst' } } } });
    assert.equal(withId.status, 200, withId.text);
    assert.equal(local.ctx.twitchAuth.clientId(local.ctx.localUserId), 'abcdefghijklmnopqrst');
  } finally {
    await local.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
