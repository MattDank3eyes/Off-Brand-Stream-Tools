'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { startApp, newUser, Client } = require('../testlib/helpers');

const SECRET = 'test-app-secret-test-app-secret-1234567890';

async function follow(client, url, home) {
  let current = url;
  for (let i = 0; i < 8; i++) {
    const u = new URL(current);
    const res = await client.req('GET', u.pathname + u.search);
    if (res.status < 300 || res.status >= 400) return res;
    const loc = new URL(res.location || '', current).href;
    if (new URL(loc).origin !== home || loc.includes('/auth/desktop/callback')) return { status: res.status, location: loc, done: true };
    current = loc;
  }
  throw new Error('too many redirects');
}

test('desktop Connect for Kick, Twitch, and YouTube survives an app restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-desk-'));
  const hosted = await startApp({
    mode: 'cloud', appSecret: SECRET, dataDir: path.join(root, 'hosted'), dbPath: path.join(root, 'hosted', 'stream-alerts.db'),
    desktopOAuthMock: true, publicUrl: '',
  });
  const localDir = path.join(root, 'local');
  const localDb = path.join(localDir, 'stream-alerts.db');
  fs.mkdirSync(localDir, { recursive: true });
  const localOpts = { mode: 'local', appSecret: SECRET, dataDir: localDir, dbPath: localDb, hostedOrigin: hosted.url, desktopOAuthMock: false };
  let local = await startApp(localOpts);
  try {
    const owner = await newUser(hosted, 'matt');
    const page = await local.ctx.handle ? null : null;
    void page;
    const settings = await new Client(local.url).get('/settings');
    assert.match(settings.text, /data-desktop-connect="kick"/);
    assert.match(settings.text, /data-desktop-connect="twitch"/);
    assert.match(settings.text, /data-desktop-connect="youtube"/);
    assert.equal(settings.text.includes('Connect Twitch (not set up on this server yet)'), false);
    assert.equal(settings.text.includes('Connect YouTube (not set up on this server yet)'), false);
    assert.equal(settings.text.includes('>Connect Kick</button>'), false);

    for (const platform of ['kick', 'twitch', 'youtube']) {
      const begin = await new Client(local.url).get('/auth/desktop/begin?platform=' + platform, { headers: { accept: 'application/json' } });
      const body = begin.json();
      assert.equal(begin.status, 200, platform + ' ' + begin.text);
      const hop = await follow(owner.client, body.url, new URL(hosted.url).origin);
      assert.ok(hop.location && hop.location.includes('/auth/desktop/callback'), platform + ' ' + JSON.stringify(hop));
      const back = new URL(hop.location);
      const done = await new Client(local.url).get(back.pathname + back.search);
      assert.ok(done.status === 302 || done.status === 303, platform + ' callback ' + done.status + ' ' + (done.location || '') + ' ' + done.text.slice(0, 200));
      assert.ok(!(done.location || '').includes('desktop_connect_failed'), platform + ' ' + done.location);
    }
    const status = await new Client(local.url).get('/auth/desktop/status');
    const names = status.json();
    assert.equal(names.kick && names.kick.login, 'Dank', JSON.stringify(names));
    assert.equal(names.twitch.login, 'dankc');
    assert.equal(names.youtube.login, 'DankYT');
    await local.close();
    const after = new Database(localDb).prepare('SELECT COUNT(*) AS n FROM kick_accounts').get().n;
    assert.equal(after, 1);
    local = await startApp(localOpts);
    const again = await new Client(local.url).get('/auth/desktop/status');
    const kept = again.json();
    assert.equal(kept.kick.login, 'Dank');
    assert.equal(kept.twitch.login, 'dankc');
    assert.equal(kept.youtube.login, 'DankYT');
    const kick = local.ctx.chat.chatStore.getKick(local.ctx.localUserId);
    const token = JSON.parse(local.ctx.cr.decrypt(kick.token_enc, `u${local.ctx.localUserId}:kick`));
    token.expires_at = Date.now() - 1000;
    local.ctx.chat.chatStore.setKickToken(local.ctx.localUserId, local.ctx.cr.encrypt(JSON.stringify(token), `u${local.ctx.localUserId}:kick`), token.scope || '');
    const access = await local.ctx.chat.ensureUser(local.ctx.localUserId).adapters.kick.token();
    assert.match(access, /^mock-access-kick-/);
    const tw = await local.ctx.twitchAuth.bearer(local.ctx.localUserId);
    assert.match(tw, /^mock-access-twitch-/);
    const yt = await local.ctx.youtubeAuth.bearer(local.ctx.localUserId);
    assert.match(yt, /^mock-access-youtube-/);
  } finally {
    await local.close();
    await hosted.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a session used within 90 days stays valid and its expiry slides', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-sess-'));
  const dbPath = path.join(dir, 'stream-alerts.db');
  const app = await startApp({ dataDir: dir, dbPath, appSecret: SECRET, sessionDays: 90 });
  try {
    const A = await newUser(app, 'stay');
    const db = new Database(dbPath);
    const row = db.prepare('SELECT id, last_seen, expires_at FROM sessions').get();
    const past = Date.now() - 10 * 864e5;
    db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id = ?').run(past, Date.now() + 864e5, row.id);
    db.close();
    const still = await A.client.get('/dashboard');
    assert.equal(still.status, 200);
    const cookie = still.headers.get('set-cookie') || '';
    assert.match(cookie, /Max-Age=7776000/);
    const db2 = new Database(dbPath);
    const slid = db2.prepare('SELECT expires_at, last_seen FROM sessions WHERE id = ?').get(row.id);
    db2.close();
    assert.ok(slid.expires_at > Date.now() + 80 * 864e5);
    const db3 = new Database(dbPath);
    db3.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(Date.now() - 91 * 864e5, row.id);
    db3.close();
    const gone = await A.client.get('/dashboard');
    assert.equal(gone.status, 302);
    assert.equal(gone.location, '/login');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
