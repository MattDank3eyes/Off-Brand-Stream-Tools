'use strict';
// Desktop wrapper helpers (no Electron needed): keychain secret handling, navigation policy, prefs, packaging config.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadOrCreateSecret, SecretUnreadableError } = require('../desktop/secret');
const { classifyNavigation, readPrefs, writePrefs, fileLogger, chooseProfileName } = require('../desktop/util');
const { createApp } = require('../src/app');

// Fake safeStorage: "encrypts" by reversing + prefix; backend selectable.
function fakeSafeStorage({ available = true, backend = 'gnome_libsecret', broken = false } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (s) => Buffer.from('ENC:' + [...s].reverse().join('')),
    decryptString: (b) => { if (broken) throw new Error('key changed'); const s = b.toString(); assert.ok(s.startsWith('ENC:')); return [...s.slice(4)].reverse().join(''); },
  };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sa-desk-'));

test('secret: created in the keychain, stable across restarts, never written in plain text', () => {
  const dir = tmp(); const ss = fakeSafeStorage();
  const a = loadOrCreateSecret({ dataDir: dir, safeStorage: ss, platform: 'linux' });
  assert.strictEqual(a.storage, 'keychain'); assert.ok(a.created); assert.ok(a.secret.length >= 32);
  assert.ok(!fs.existsSync(path.join(dir, 'app-secret')));
  assert.ok(!fs.readFileSync(path.join(dir, 'app-secret.enc'), 'utf8').includes(a.secret));
  const b = loadOrCreateSecret({ dataDir: dir, safeStorage: ss, platform: 'linux' });
  assert.strictEqual(b.secret, a.secret); assert.strictEqual(b.created, false);
  // Windows (DPAPI) has no backend selection
  const w = loadOrCreateSecret({ dataDir: tmp(), safeStorage: { ...ss, getSelectedStorageBackend: undefined }, platform: 'win32' });
  assert.strictEqual(w.storage, 'keychain');
});

test('secret: Linux without a secret service falls back to a 0600 file; later moved into the keychain', () => {
  const dir = tmp();
  const a = loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage({ backend: 'basic_text' }), platform: 'linux' });
  assert.strictEqual(a.storage, 'file');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dir, 'app-secret')).mode & 0o777, 0o600);
  const b = loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage(), platform: 'linux' });
  assert.strictEqual(b.storage, 'keychain'); assert.strictEqual(b.secret, a.secret);
  assert.ok(!fs.existsSync(path.join(dir, 'app-secret')), 'plain file removed after moving into the keychain');
  assert.strictEqual(loadOrCreateSecret({ dataDir: tmp(), safeStorage: fakeSafeStorage({ available: false }), platform: 'win32' }).storage, 'file');
});

test('secret: unreadable keychain is reported (never silently replaced); explicit reset creates a new one', () => {
  const dir = tmp();
  const a = loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage(), platform: 'linux' });
  assert.throws(() => loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage({ broken: true }), platform: 'linux' }), SecretUnreadableError);
  assert.throws(() => loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage({ backend: 'basic_text' }), platform: 'linux' }), SecretUnreadableError);
  const r = loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage(), platform: 'linux', reset: true });
  assert.notStrictEqual(r.secret, a.secret); assert.ok(r.created);
});

test('the Node launcher refuses a desktop data dir (its secret is in the keychain)', () => {
  const dir = tmp();
  loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage(), platform: 'linux' });
  assert.throws(() => createApp({ mode: 'local', dataDir: dir, dbPath: ':memory:', logger: { info() {}, warn() {}, error() {} } }, {}), /belongs to the desktop app/);
  // with the secret passed in (what desktop/main.js does) it starts
  const s = loadOrCreateSecret({ dataDir: dir, safeStorage: fakeSafeStorage(), platform: 'linux' });
  const app = createApp({ mode: 'local', dataDir: dir, dbPath: ':memory:', appSecret: s.secret, logger: { info() {}, warn() {}, error() {} } }, {});
  assert.ok(app.ctx.localUserId); app.close();
});

test('navigation policy: app origin + Kick OAuth in-app, other web links in the browser, other schemes blocked', () => {
  const o = 'http://127.0.0.1:3000';
  assert.strictEqual(classifyNavigation('http://127.0.0.1:3000/settings', o), 'app');
  assert.strictEqual(classifyNavigation('https://id.kick.com/oauth/authorize?x=1', o), 'app');
  assert.strictEqual(classifyNavigation('http://127.0.0.1:3001/', o), 'external');
  assert.strictEqual(classifyNavigation('https://dashboard.stripe.com/', o), 'external');
  assert.strictEqual(classifyNavigation('http://id.kick.com/', o), 'external', 'plain http is never in-app');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'smb://x/y', 'not a url', 'obstcut://other/index.html']) assert.strictEqual(classifyNavigation(bad, o), 'block', bad);
  assert.strictEqual(classifyNavigation('obstcut://editor/index.html', o), 'app');
});

test('prefs + log file', () => {
  const dir = tmp(); const f = path.join(dir, 'desktop.json');
  assert.deepStrictEqual(readPrefs(f), { port: 3000 });
  writePrefs(f, { port: 4100 }); assert.deepStrictEqual(readPrefs(f), { port: 4100 });
  writePrefs(f, { port: 80 }); assert.deepStrictEqual(readPrefs(f), { port: 3000 });
  const log = fileLogger(path.join(dir, 'logs', 'main.log'), { maxBytes: 200, echo: false });
  for (let i = 0; i < 10; i++) log.info('line ' + i, { i });
  log.error(new Error('boom'));
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'main.log'), 'utf8'), /ERROR Error: boom/);
  assert.ok(fs.existsSync(path.join(dir, 'logs', 'main.log.1')), 'rotated');
});

test('rename: existing "Stream Alerts" profiles keep their data folder, new installs use the new name', () => {
  const dir = tmp();
  assert.strictEqual(chooseProfileName(dir, 'Off-Brand Stream Tools'), 'Off-Brand Stream Tools');
  fs.mkdirSync(path.join(dir, 'Stream Alerts'));   // an empty leftover folder is not a profile with data
  assert.strictEqual(chooseProfileName(dir, 'Off-Brand Stream Tools'), 'Off-Brand Stream Tools');
  fs.mkdirSync(path.join(dir, 'Stream Alerts', 'data'));
  assert.strictEqual(chooseProfileName(dir, 'Off-Brand Stream Tools'), 'Stream Alerts');
  const b = require('../package.json').build;
  assert.strictEqual(b.productName, 'Off-Brand Stream Tools');
  assert.match(b.win.artifactName, /^Off-Brand-Stream-Tools-Setup-/); assert.match(b.linux.artifactName, /^Off-Brand-Stream-Tools-/);
});

test('electron-builder config: Windows NSIS + Linux AppImage + unsigned macOS zip, sqlite unpacked, desktop entry, no dev files', () => {
  const pkg = require('../package.json');
  const b = pkg.build;
  assert.strictEqual(b.extraMetadata.main, 'desktop/main.js');
  assert.ok(fs.existsSync(path.join(__dirname, '..', b.extraMetadata.main)));
  assert.strictEqual(b.win.target[0].target, 'nsis'); assert.strictEqual(b.linux.target[0].target, 'AppImage');
  assert.strictEqual(b.mac.target[0].target, 'zip');
  assert.deepStrictEqual(b.mac.target[0].arch, ['arm64', 'x64']);
  assert.strictEqual(b.mac.identity, null);
  assert.strictEqual(b.mac.hardenedRuntime, false);
  assert.ok(fs.existsSync(path.join(__dirname, '..', b.mac.entitlements)));
  assert.match(fs.readFileSync(path.join(__dirname, '..', b.mac.entitlements), 'utf8'), /com\.apple\.security\.device\.camera/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', b.mac.entitlements), 'utf8'), /com\.apple\.security\.device\.audio-input/);
  assert.match(b.mac.extendInfo.NSScreenCaptureUsageDescription, /screen/i);
  assert.ok(b.asarUnpack.some((p) => p.includes('better-sqlite3')));
  assert.ok(!b.files.some((f) => /test|scripts|\.env/.test(f)));
  for (const f of ['build/icon.png', 'desktop/assets/tray.png', 'desktop/assets/tray@2x.png', 'desktop/assets/icon.png']) assert.ok(fs.existsSync(path.join(__dirname, '..', f)), f);
  assert.ok(pkg.devDependencies.electron && pkg.devDependencies['electron-builder'] && !pkg.dependencies.electron, 'electron is dev-only (server installs use --omit=dev)');
});
