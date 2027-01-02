'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startApp, newUser, Client } = require('../testlib/helpers');
const { isLoginUrl } = require('../desktop/account-gate');
const { WRITE_SCOPE } = require('../src/youtube-auth');

const SECRET = 'test-app-secret-test-app-secret-1234567890';

test('login handlers bind once and never call openExternal', () => {
  const connect = fs.readFileSync(path.join(__dirname, '../public/static/desktop-connect.js'), 'utf8');
  assert.match(connect, /window\.__obDesktopConnect/);
  assert.match(connect, /dataset\.bound/);
  assert.match(connect, /form\[action="\/auth\/desktop\/logout"\]/);
  assert.doesNotMatch(connect, /openExternal/);
  assert.doesNotMatch(connect, /xdg-open/);
  assert.doesNotMatch(connect, /data-desktop-browser/);
  const views = fs.readFileSync(path.join(__dirname, '../src/views.js'), 'utf8');
  assert.match(views, /<button type="button" role="menuitem" class="acct-item" data-desktop-connect="account">/);
  assert.doesNotMatch(views, /href="\/auth\/desktop\/begin\?platform=account"/);
  assert.match(views, /desktop-connect\.js\?v=039/);
  const chat = fs.readFileSync(path.join(__dirname, '../src/chat/views.js'), 'utf8');
  assert.doesNotMatch(chat, /data-desktop-browser/);
  assert.doesNotMatch(chat, /Open Kick in the browser/);
  assert.doesNotMatch(chat, /href="\/auth\/desktop\/begin/);
  const main = fs.readFileSync(path.join(__dirname, '../desktop/main.js'), 'utf8');
  assert.match(main, /isLoginUrl\(url\)/);
  assert.match(main, /openExternal refused a login url/);
  const ipc = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster.js'), 'utf8');
  assert.match(ipc, /logins stay in the app window/);
  assert.strictEqual(isLoginUrl('https://offbrandstreamertools.stream/auth/desktop/go?platform=account'), true);
  assert.strictEqual(isLoginUrl('https://id.twitch.tv/oauth2/authorize'), true);
  assert.strictEqual(isLoginUrl('https://x.com/i/oauth2/authorize'), true);
  assert.strictEqual(isLoginUrl('https://offbrandstreamertools.stream/dashboard'), false);
  assert.strictEqual(isLoginUrl('https://example.com/help'), false);
});

test('an Off-Brand account link restores Kick, Twitch, YouTube, X, and the Rumble key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-bundle-'));
  const hosted = await startApp({
    mode: 'cloud', appSecret: SECRET, dataDir: path.join(root, 'hosted'), dbPath: path.join(root, 'hosted', 'stream-alerts.db'),
    desktopOAuthMock: true,
  });
  const localDir = path.join(root, 'local');
  fs.mkdirSync(localDir, { recursive: true });
  const localOpts = { mode: 'local', appSecret: SECRET, dataDir: localDir, dbPath: path.join(localDir, 'stream-alerts.db'), hostedOrigin: hosted.url };
  let local = await startApp(localOpts);
  try {
    const owner = await newUser(hosted, 'matt');
    const uid = owner.user.id;
    const cr = hosted.ctx.cr;
    hosted.ctx.chat.chatStore.putKick({
      user_id: uid, broadcaster_user_id: 4242, username: 'Dank', scopes: 'user:read channel:read',
      token_enc: cr.encrypt(JSON.stringify({ refresh_token: 'mock-refresh-kick', access_token: 'kick-access', expires_at: Date.now() + 3600e3, scope: 'user:read channel:read' }), `u${uid}:kick`),
    });
    hosted.ctx.store.putIntegration(uid, 'twitch_oauth', cr.encrypt(JSON.stringify({
      refresh_token: 'mock-refresh-twitch', user_id: '99', login: 'dankc', scopes: ['channel:manage:broadcast'],
    }), `u${uid}:twitch_oauth`));
    hosted.ctx.store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({
      refresh_token: 'mock-refresh-youtube', channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa', login: 'DankYT', scope: WRITE_SCOPE,
    }), `u${uid}:youtube_oauth`));
    hosted.ctx.xAuth.storeConnection(uid, { id: '123456', login: 'dankx', refresh_token: 'mock-refresh-x', access_token: 'x-access', expires_in: 7200, scope: 'tweet.read users.read offline.access' });
    hosted.ctx.store.putIntegration(uid, 'rumble', cr.encrypt('https://rumble.com/-livestream-api/get-data?key=abc123key', `u${uid}:rumble`));

    const anon = await new Client(hosted.url).post('/auth/desktop/bundle', { json: {}, headers: { 'x-offbrand-desktop': '1' } });
    assert.equal(anon.status, 401);
    assert.match(anon.headers.get('content-type') || '', /application\/json/);
    assert.equal(anon.json().error.includes('desktop account'), true);
    assert.doesNotMatch(anon.text, /<html/i);

    const refused = await owner.client.post('/auth/desktop/bundle', { json: {} });
    assert.equal(refused.status, 403);

    const bundle = await owner.client.post('/auth/desktop/bundle', { json: {}, headers: { 'x-offbrand-desktop': '1' } });
    assert.equal(bundle.status, 200, bundle.text);
    const body = bundle.json();
    for (const name of ['kick', 'twitch', 'youtube', 'x', 'rumble']) assert.ok(body.platforms[name], name);
    assert.equal(body.platforms.kick.account.login, 'Dank');
    assert.equal(body.platforms.twitch.account.login, 'dankc');
    assert.equal(body.platforms.youtube.account.login, 'DankYT');
    assert.equal(body.platforms.x.account.login, 'dankx');
    assert.match(body.platforms.rumble.rumble_url, /key=abc123key/);
    assert.equal(JSON.stringify(body).includes('mock-refresh'), false);

    const imported = await new Client(local.url).post('/auth/desktop/import', { json: body });
    assert.equal(imported.status, 200, imported.text);
    assert.deepStrictEqual(imported.json().saved.sort(), ['kick', 'rumble', 'twitch', 'x', 'youtube']);

    const status = await new Client(local.url).get('/auth/desktop/status');
    const st = status.json();
    assert.equal(st.kick.login, 'Dank');
    assert.equal(st.twitch.login, 'dankc');
    assert.equal(st.youtube.login, 'DankYT');
    assert.equal(st.x.login, 'dankx');
    assert.equal(st.rumble.stored, true);

    const connections = await new Client(local.url).get('/api/connections');
    const platforms = connections.json().platforms;
    for (const name of ['kick', 'twitch', 'youtube', 'x']) {
      assert.equal(platforms[name].state, 'connected', name + ' ' + JSON.stringify(platforms[name]));
    }
    assert.notEqual(platforms.rumble.state, 'not_connected');

    const settings = await new Client(local.url).get('/settings');
    assert.match(settings.text, /Connected as <b>Dank<\/b>/);
    assert.match(settings.text, /@dankc/);
    assert.match(settings.text, /Connected with X/);
    assert.match(settings.text, /@dankx/);
    assert.doesNotMatch(settings.text, /data-desktop-connect="youtube"/);
    assert.doesNotMatch(settings.text, /id="rumble-hint">nothing</);
    assert.match(settings.text, /data-refresh-connection="kick"/);
    assert.match(settings.text, /data-refresh-connection="twitch"/);
    assert.match(settings.text, /data-refresh-connection="youtube"/);
    assert.match(settings.text, /data-refresh-connection="x"/);
    assert.match(settings.text, /data-refresh-connection="rumble"/);

    const dash = await new Client(local.url).get('/dashboard');
    assert.match(dash.text, /data-connection-status="twitch"/);
    assert.match(dash.text, /data-connection-status="youtube"/);
    assert.match(dash.text, /data-connection-status="x"/);
    assert.match(dash.text, /data-refresh-connection="kick"/);
    assert.match(dash.text, /data-refresh-connection="rumble"/);

    assert.match(dash.text, /multichat\.js/);
    assert.match(dash.text, /connection-refresh\.js/);

    const studio = await new Client(local.url).get('/broadcast', { headers: { 'x-offbrand-desktop': '1' } });
    assert.match(studio.text, /data-connection-host="broadcaster"/);

    await local.close();
    local = await startApp(localOpts);
    const again = await new Client(local.url).get('/auth/desktop/status');
    const kept = again.json();
    assert.equal(kept.kick.login, 'Dank');
    assert.equal(kept.twitch.login, 'dankc');
    assert.equal(kept.youtube.login, 'DankYT');
    assert.equal(kept.x.login, 'dankx');
    assert.equal(kept.rumble.stored, true);
  } finally {
    await local.close();
    await hosted.close();
  }
});

test('desktop bundle accepts account device credentials and never returns HTML', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-bundle-device-'));
  const hosted = await startApp({
    mode: 'cloud', appSecret: SECRET, dataDir: path.join(root, 'hosted'), dbPath: path.join(root, 'hosted', 'stream-alerts.db'),
    desktopOAuthMock: true,
  });
  try {
    const owner = await newUser(hosted, 'matt');
    const uid = owner.user.id;
    const cr = hosted.ctx.cr;
    hosted.ctx.chat.chatStore.putKick({
      user_id: uid, broadcaster_user_id: 4242, username: 'Dank', scopes: 'user:read channel:read',
      token_enc: cr.encrypt(JSON.stringify({ refresh_token: 'mock-refresh-kick', access_token: 'kick-access', expires_at: Date.now() + 3600e3, scope: 'user:read channel:read' }), `u${uid}:kick`),
    });
    hosted.ctx.xAuth.storeConnection(uid, { id: '123456', login: 'dankx', refresh_token: 'mock-refresh-x', access_token: 'x-access', expires_in: 7200, scope: 'tweet.read users.read offline.access' });

    const { pkcePair } = require('../src/desktop-broker');
    const { verifier, challenge } = pkcePair();
    const state = 'desktopaccountstatevalue12';
    const started = hosted.ctx.desktopBroker.startHosted({
      platform: 'account', desktopState: state, challenge, port: 9, userId: uid,
    });
    const entry = hosted.ctx.desktopBroker.handoff(started.id);
    const back = hosted.ctx.desktopBroker.finishAccount(entry, owner.user);
    const code = new URL(back).searchParams.get('code');
    const redeemed = hosted.ctx.desktopBroker.redeem({ code, verifier, state });
    assert.ok(redeemed.device_id);
    assert.ok(redeemed.device_secret);

    const anon = new Client(hosted.url);
    const missing = await anon.post('/auth/desktop/bundle', { json: {}, headers: { 'x-offbrand-desktop': '1' } });
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('content-type') || '', /application\/json/);
    assert.doesNotMatch(missing.text, /<html/i);

    const bad = await anon.post('/auth/desktop/bundle', {
      json: { platform: 'account', device_id: redeemed.device_id, device_secret: 'wrong-secret' },
      headers: { 'x-offbrand-desktop': '1' },
    });
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get('content-type') || '', /application\/json/);

    const noHeader = await anon.post('/auth/desktop/bundle', {
      json: { platform: 'account', device_id: redeemed.device_id, device_secret: redeemed.device_secret },
    });
    assert.equal(noHeader.status, 403);

    const byBody = await anon.post('/auth/desktop/bundle', {
      json: { platform: 'account', device_id: redeemed.device_id, device_secret: redeemed.device_secret },
      headers: { 'x-offbrand-desktop': '1' },
    });
    assert.equal(byBody.status, 200, byBody.text);
    assert.equal(byBody.json().platforms.kick.account.login, 'Dank');
    assert.equal(byBody.json().platforms.x.account.login, 'dankx');

    const byHeader = await anon.post('/auth/desktop/bundle', {
      json: {},
      headers: {
        'x-offbrand-desktop': '1',
        'x-offbrand-device-id': redeemed.device_id,
        'x-offbrand-device-secret': redeemed.device_secret,
      },
    });
    assert.equal(byHeader.status, 200, byHeader.text);
    assert.equal(byHeader.json().platforms.kick.account.login, 'Dank');

    const cookie = await owner.client.post('/auth/desktop/bundle', { json: {}, headers: { 'x-offbrand-desktop': '1' } });
    assert.equal(cookie.status, 200, cookie.text);
    assert.equal(cookie.json().platforms.x.account.login, 'dankx');
  } finally {
    await hosted.close();
  }
});
