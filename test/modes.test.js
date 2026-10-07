'use strict';
// Cloud vs local mode, plus the real server.js process (PORT, DATA_DIR, SIGTERM).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startApp, Client, overlay, waitFor, rawGet } = require('../testlib/helpers');
const { loadConfig, defaultUserDataDir } = require('../src/config');

test('config: cloud vs local defaults', () => {
  const cloud = loadConfig({ PORT: '8080', DATA_DIR: '/data' });
  assert.strictEqual(cloud.mode, 'cloud'); assert.strictEqual(cloud.port, 8080);
  assert.strictEqual(cloud.host, '0.0.0.0', 'platform-injected PORT => listen on all interfaces');
  assert.strictEqual(cloud.dbPath, path.join('/data', 'stream-alerts.db'));
  assert.strictEqual(loadConfig({}).host, '127.0.0.1');
  assert.strictEqual(loadConfig({ HOST: '10.0.0.5' }).host, '10.0.0.5');
  const local = loadConfig({ APP_MODE: 'local', HOST: '0.0.0.0', PORT: '4000', SIGNUP_ENABLED: 'true', TRUST_PROXY: '1', COOKIE_SECURE: '1' });
  assert.strictEqual(local.host, '127.0.0.1', 'local mode always binds loopback');
  assert.deepStrictEqual([local.signupEnabled, local.maxUsers, local.trustProxy, local.cookieSecure], [false, 1, false, false]);
  assert.strictEqual(local.dataDir, defaultUserDataDir({}));
  const none = () => false;
  assert.strictEqual(defaultUserDataDir({ APPDATA: 'C:\\Users\\m\\AppData\\Roaming' }, 'win32', none), path.join('C:\\Users\\m\\AppData\\Roaming', 'off-brand-stream-tools'));
  assert.strictEqual(defaultUserDataDir({ XDG_DATA_HOME: '/x' }, 'linux', none), path.join('/x', 'off-brand-stream-tools'));
  // renamed from stream-alerts: an existing data folder under the old name keeps being used
  const legacy = (p) => path.basename(p) === 'stream-alerts';
  assert.strictEqual(defaultUserDataDir({ XDG_DATA_HOME: '/x' }, 'linux', legacy), path.join('/x', 'stream-alerts'));
  assert.strictEqual(defaultUserDataDir({ APPDATA: 'C:\\Users\\m\\AppData\\Roaming' }, 'win32', legacy), path.join('C:\\Users\\m\\AppData\\Roaming', 'stream-alerts'));
  assert.throws(() => loadConfig({ APP_MODE: 'desktop' }), /APP_MODE/);
});

test('cloud mode requires APP_SECRET', () => {
  const { createApp } = require('../src/app');
  assert.throws(() => createApp({ dbPath: ':memory:', dataDir: os.tmpdir() }, {}), /APP_SECRET/);
});

test('local mode: no login, single auto-created owner, CSRF + loopback Host guard still on', async () => {
  const app = await startApp({ mode: 'local', appSecret: undefined });
  try {
    // APP_SECRET auto-generated into the data dir (0600)
    const secretFile = path.join(app.dataDir, 'app-secret');
    assert.ok(fs.existsSync(secretFile));
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(secretFile).mode & 0o777, 0o600);
    const c = new Client(app.url);
    const d = await c.get('/dashboard');
    assert.strictEqual(d.status, 200, 'dashboard without logging in');
    assert.ok(d.text.includes('local mode') && !d.text.includes('Log out'));
    assert.strictEqual((await c.get('/login')).location, '/dashboard');
    assert.strictEqual((await c.get('/signup')).location, '/dashboard');
    assert.strictEqual(app.store.userCount(), 1);
    const owner = app.store.findUserByLogin('owner');
    assert.strictEqual((await c.login('owner', 'anything-at-all')).location, '/dashboard');  // login route is a no-op redirect
    assert.strictEqual(app.store.userCount(), 1);

    const csrf = await c.csrf('/dashboard');
    const o = await overlay(app, owner.overlay_token);
    assert.strictEqual((await c.post('/api/test-tip', { json: { donor: 'Local', amount: 2 } })).status, 403, 'CSRF still required');
    assert.strictEqual((await c.post('/api/test-tip', { json: { donor: 'Local', amount: 2 }, headers: { 'x-csrf-token': csrf, origin: 'http://evil.example' } })).status, 403);
    const ok = await c.post('/api/test-tip', { json: { donor: 'Local', amount: 2 }, headers: { 'x-csrf-token': csrf } });
    assert.strictEqual(ok.status, 200);
    await waitFor(() => o.tips().length === 1, 2000, 'local tip');
    // DNS rebinding: a foreign Host header gets nothing from the login-less UI/API
    assert.strictEqual(await rawGet(app, '/api/status', 'attacker.example'), 421);
    assert.strictEqual(await rawGet(app, '/dashboard', 'attacker.example:' + app.port), 421);
    assert.strictEqual(await rawGet(app, '/dashboard', 'localhost:' + app.port), 200);
    // ...but token-authenticated endpoints (overlay, webhook) work through a tunnel host
    assert.strictEqual(await rawGet(app, `/overlay/${owner.overlay_token}`, 'tunnel.example'), 200);
    // settings work and there is no password form
    const s = await c.get('/settings');
    assert.ok(!s.text.includes('Change password'));
    assert.strictEqual((await c.post('/settings/overlay', { form: { _csrf: csrf, max_length: '100', hold_ms: '3000', chat_tts_mode: 'off' } })).status, 303);
    o.ws.close();
  } finally { await app.close(); }
});

test('local mode: restart keeps the same owner, secret and data', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-local-'));
  try {
    let app = await startApp({ mode: 'local', appSecret: undefined, dataDir: dir, dbPath: path.join(dir, 'db.sqlite') });
    const owner1 = app.store.findUserByLogin('owner');
    const secret1 = fs.readFileSync(path.join(dir, 'app-secret'), 'utf8');
    const csrf = await new Client(app.url).csrf('/settings');
    const c = new Client(app.url);
    await c.post('/settings/stripe', { form: { _csrf: csrf, action: 'save', secret: 'whsec_localSecret_12345678' } });
    await app.close();
    app = await startApp({ mode: 'local', appSecret: undefined, dataDir: dir, dbPath: path.join(dir, 'db.sqlite') });
    try {
      assert.strictEqual(app.store.findUserByLogin('owner').id, owner1.id);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'app-secret'), 'utf8'), secret1);
      assert.ok((await new Client(app.url).get('/settings')).text.includes('whsec_\u2022\u2022\u2022\u20225678'), 'secret still decryptable');
    } finally { await app.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function runServer(env, args = []) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ...args], {
    cwd: os.tmpdir(), env: { PATH: process.env.PATH, HOME: process.env.HOME, SCRYPT_LOG_N: '10', ...env },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  return { child, out: () => out, exited };
}

test('server.js cloud mode: honours PORT + DATA_DIR, /health, graceful SIGTERM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cloud-'));
  const port = 39000 + Math.floor(Math.random() * 1000);
  const s = runServer({ PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, APP_SECRET: 'z'.repeat(48) });
  try {
    await waitFor(() => /listening/.test(s.out()), 5000, 'start: ' + s.out());
    assert.match(s.out(), /cloud mode/);
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.deepStrictEqual(await h.json(), { ok: true, mode: 'cloud' });
    assert.ok(fs.existsSync(path.join(dir, 'stream-alerts.db')), 'SQLite file in DATA_DIR');
    // an open overlay socket must not block shutdown
    const signup = new Client(`http://127.0.0.1:${port}`);
    await signup.signup('cloudy', 'cloudy@example.com');
    s.child.kill('SIGTERM');
    const r = await s.exited;
    assert.strictEqual(r.code, 0, s.out());
    assert.match(s.out(), /shutdown complete/);
  } finally { s.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('server.js refuses to start in cloud mode without APP_SECRET', async () => {
  const s = runServer({ PORT: '0', DATA_DIR: os.tmpdir() });
  const r = await s.exited;
  assert.strictEqual(r.code, 1); assert.match(s.out(), /APP_SECRET is required/);
});

test('server.js --local: binds 127.0.0.1, no login, user data dir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-xdg-'));
  const port = 40000 + Math.floor(Math.random() * 1000);
  const s = runServer({ PORT: String(port), HOST: '0.0.0.0', XDG_DATA_HOME: dir }, ['--local']);
  try {
    await waitFor(() => /listening/.test(s.out()), 5000, 'start: ' + s.out());
    assert.match(s.out(), /local mode\) listening on 127\.0\.0\.1:/);
    if (process.platform === 'linux') assert.ok(fs.existsSync(path.join(dir, 'off-brand-stream-tools', 'stream-alerts.db')), 'new folder name, DB file name kept');
    const d = await fetch(`http://127.0.0.1:${port}/dashboard`, { redirect: 'manual' });
    assert.strictEqual(d.status, 200);
    s.child.kill('SIGTERM');
    assert.strictEqual((await s.exited).code, 0);
  } finally { s.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('TRUST_PROXY=x-real-ip (Railway): client IP from X-Real-IP, not X-Forwarded-For', () => {
  const { clientIp, isHttps } = require('../src/http');
  const cfg = loadConfig({ TRUST_PROXY: 'X-Real-IP', APP_SECRET: 'x'.repeat(40) });
  assert.strictEqual(cfg.trustProxy, 'x-real-ip');
  assert.strictEqual(loadConfig({ APP_MODE: 'local', TRUST_PROXY: 'x-real-ip' }).trustProxy, false);
  const req = { headers: { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9, 100.64.0.2', 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '100.64.0.3' } };
  assert.strictEqual(clientIp(req, cfg.trustProxy), '203.0.113.9');
  assert.strictEqual(clientIp(req, true), '100.64.0.2');          // TRUST_PROXY=1: rightmost XFF
  assert.strictEqual(clientIp(req, false), '100.64.0.3');         // off: socket peer
  assert.strictEqual(clientIp({ headers: {}, socket: { remoteAddress: '100.64.0.3' } }, 'x-real-ip'), '100.64.0.3');
  assert.strictEqual(isHttps(req, { trustProxy: cfg.trustProxy }), true);
});
