'use strict';
// Early-access hardening: onboarding checklist, friendly error pages, SQLite backup script, deploy/launch files.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startApp, newUser, overlay, waitFor } = require('../testlib/helpers');
const { backup } = require('../scripts/backup');

test('setup checklist lives in Settings > Overlays & setup; dashboard shows only a small dismissible banner', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    let d = await A.client.get('/dashboard');
    assert.match(d.text, /class="setup-banner"/); assert.match(d.text, /Finish setup: <a href="\/setup">continue the setup wizard<\/a> <b>\(0\/6\)<\/b>/);
    assert.ok(!d.text.includes('Get started') && !d.text.includes('class="checklist"'), 'no checklist on the dashboard');
    assert.ok(!d.text.includes(`/overlay/${A.user.overlay_token}`), 'no overlay URLs on the dashboard');
    let s = await A.client.get('/settings');
    assert.match(s.text, /id="setup"/); assert.match(s.text, /Overlays &amp; setup/); assert.match(s.text, /0\/6 done/);
    for (const x of ['Connect Kick', 'Rumble Live Stream API key', 'Stripe or PayPal', 'GIPHY', 'Send a test alert']) assert.ok(s.text.includes(x), x);
    for (const path of ['overlay', 'chat', 'widget/viewers', 'widget/emotes']) assert.ok(s.text.includes(`/${path}/${A.user.overlay_token}`), path);
    assert.strictEqual((s.text.match(/data-copy="ov-url-\d"/g) || []).length, 4, 'four Copy buttons');
    assert.match(s.text, /Kick isn(&#39;|')t set up on this server yet/, 'Kick app not configured here');
    const al = await A.client.get('/alerts');
    for (const path of ['overlay', 'chat', 'widget/viewers', 'widget/emotes']) assert.ok(al.text.includes(`/${path}/${A.user.overlay_token}`), 'alerts tab: ' + path);
    const o = await overlay(app, A.user.overlay_token);
    await A.testTip({ donor: 'T', amount: 1, message: 'x' });
    app.store.updateProfile(A.user.id, { giphy_key: 'abcdefghijklmnop' });
    assert.match((await A.client.get('/dashboard')).text, /\(3\/6\)/);
    assert.match((await A.client.get('/settings')).text, /3\/6 done/);
    o.ws.close();
    await waitFor(() => app.hub.overlayCount(A.user.id) === 0, 2000);
    assert.match((await A.client.get('/dashboard')).text, /\(3\/6\)/, 'overlay step stays done after OBS closes');
    assert.strictEqual((await A.settings('/onboarding/dismiss', {})).status, 303);
    assert.ok(!(await A.client.get('/dashboard')).text.includes('setup-banner'));
    assert.match((await A.client.get('/settings')).text, /id="setup"/, 'Settings keeps the section after dismissing');
    assert.ok((await A.client.get('/dashboard?onboarding=1')).text.includes('setup-banner'));
  } finally { await app.close(); }
});

test('friendly error pages for browsers, JSON for APIs', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const r = await A.client.get('/no/such/page', { headers: { accept: 'text/html' } });
    assert.strictEqual(r.status, 404); assert.match(r.text, /Page not found/); assert.match(r.text, /href="\/dashboard"/);
    const j = await A.client.get('/no/such/api');
    assert.strictEqual(j.status, 404); assert.deepStrictEqual(j.json(), { error: 'not found' });
    const bad = await A.client.post('/settings/chat', { form: { _csrf: 'nope', section: 'tts' } });
    assert.strictEqual(bad.status, 403); assert.match(bad.text, /Not allowed/); assert.match(bad.text, /Reload it and try again/);
    // an exception in a page handler -> friendly 500 page, nothing internal leaked
    app.ctx.addRoutes({ 'GET /boom'() { throw new Error('secret internal detail'); } });
    const b = await A.client.get('/boom', { headers: { accept: 'text/html' } });
    assert.strictEqual(b.status, 500); assert.match(b.text, /Something went wrong on our side/); assert.ok(!b.text.includes('secret internal detail'));
  } finally { await app.close(); }
});

test('npm run backup: consistent online SQLite backup with integrity check and rotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-bak-'));
  const dbPath = path.join(dir, 'stream-alerts.db');
  const app = await startApp({ dataDir: dir, dbPath });
  try {
    const A = await newUser(app, 'alice');
    await A.testTip({ donor: 'Backup', amount: 3, message: 'in the backup' });
    const lines = [];
    const f1 = await backup({ dbPath, dataDir: dir, log: (l) => lines.push(l) });     // app still running (WAL)
    assert.match(lines[0], /integrity ok/);
    assert.strictEqual(fs.statSync(f1).mode & 0o777, 0o600);
    const Database = require('better-sqlite3');
    const db = new Database(f1, { readonly: true });
    assert.strictEqual(db.prepare("SELECT donor FROM tips WHERE donor = 'Backup'").get().donor, 'Backup');
    db.close();
    // rotation keeps the newest N
    const bdir = path.join(dir, 'backups');
    for (const s of ['20200101-000000', '20200102-000000', '20200103-000000']) fs.writeFileSync(path.join(bdir, `stream-alerts-${s}.db`), 'old');
    await backup({ dbPath, dataDir: dir, keep: 2, log: () => {} });
    assert.strictEqual(fs.readdirSync(bdir).filter((f) => f.endsWith('.db')).length, 2);
    await assert.rejects(backup({ dbPath: path.join(dir, 'missing.db'), dataDir: dir, log: () => {} }), /not found/);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('deploy + launch files exist and are consistent', () => {
  const root = path.join(__dirname, '..');
  const pkg = require('../package.json');
  assert.strictEqual(pkg.scripts.backup, 'node scripts/backup.js');
  const docker = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(docker, /^FROM node:20/m); assert.match(docker, /DATA_DIR=\/data/); assert.match(docker, /HEALTHCHECK/); assert.match(docker, /docker-entrypoint\.sh/); assert.match(fs.readFileSync(path.join(root, "scripts", "docker-entrypoint.sh"), "utf8"), /setpriv --reuid=node/);
  assert.ok(!fs.existsSync(path.join(root, 'railway.json')) && !fs.existsSync(path.join(root, 'railway.toml')), 'deprecated Railway Config as Code removed');
  const iac = fs.readFileSync(path.join(root, '.railway', 'railway.ts'), 'utf8');
  assert.match(iac, /healthcheck: "\/health"/); assert.match(iac, /builder: "DOCKERFILE"/); assert.match(iac, /restartPolicyMaxRetries: 5/); assert.match(iac, /"\/data": data/);
  const ignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8');
  for (const x of ['node_modules', '.env', 'data', '.git', 'dist']) assert.ok(ignore.split('\n').includes(x), x);
  const sh = fs.readFileSync(path.join(root, 'start-local.sh'), 'utf8');
  assert.match(sh, /^#!\/usr\/bin\/env bash/); assert.match(sh, /--local/); assert.match(sh, /npm ci --omit=dev|npm install --omit=dev/);
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(root, 'start-local.sh')).mode & 0o111, 'start-local.sh is executable');
  const bat = fs.readFileSync(path.join(root, 'start-local.bat'), 'utf8');
  assert.match(bat, /--local/); assert.match(bat, /\r\n/, 'Windows line endings');
});
