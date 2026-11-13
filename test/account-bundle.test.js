'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startApp, newUser, Client } = require('../testlib/helpers');
const { WRITE_SCOPE } = require('../src/youtube-auth');

const SECRET = 'test-app-secret-test-app-secret-1234567890';

test('a signed-in website account exports Kick, Twitch, YouTube, X, and the Rumble key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-web-bundle-'));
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
    hosted.ctx.store.putIntegration(uid, 'twitch_oauth', cr.encrypt(JSON.stringify({
      refresh_token: 'mock-refresh-twitch', user_id: '99', login: 'dankc', scopes: ['channel:manage:broadcast'],
    }), `u${uid}:twitch_oauth`));
    hosted.ctx.store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({
      refresh_token: 'mock-refresh-youtube', channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa', login: 'DankYT', scope: WRITE_SCOPE,
    }), `u${uid}:youtube_oauth`));
    hosted.ctx.xAuth.storeConnection(uid, { id: '123456', login: 'dankx', refresh_token: 'mock-refresh-x', access_token: 'x-access', expires_in: 7200, scope: 'tweet.read users.read offline.access' });
    hosted.ctx.store.putIntegration(uid, 'rumble', cr.encrypt('https://rumble.com/-livestream-api/get-data?key=abc123key', `u${uid}:rumble`));

    const anon = await new Client(hosted.url).post('/auth/desktop/bundle', { json: {}, headers: { 'x-offbrand-desktop': '1' } });
    assert.equal(anon.status, 302);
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
    assert.ok(body.platforms.kick.device_id && body.platforms.x.device_secret);
  } finally {
    await hosted.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
