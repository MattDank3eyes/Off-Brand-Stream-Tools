'use strict';
// First launch uses the real cloud login route. Local mode is not that login.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client } = require('../testlib/helpers');
const gate = require('../desktop/account-gate');

test('account origin allows the official https site and a loopback fixture only', () => {
  assert.strictEqual(gate.accountOrigin({}), 'https://offbrandstreamertools.stream');
  assert.strictEqual(gate.accountOrigin({ OFFBRAND_ACCOUNT_ORIGIN: 'http://127.0.0.1:9' }), 'http://127.0.0.1:9');
  assert.throws(() => gate.accountOrigin({ OFFBRAND_ACCOUNT_ORIGIN: 'http://example.com' }), /https/);
  assert.throws(() => gate.accountOrigin({ OFFBRAND_ACCOUNT_ORIGIN: 'https://user:secret@offbrandstreamertools.stream' }), /password/);
});

test('account window stays on its origin and capture IPC stays on loopback /broadcast', () => {
  const origin = 'https://offbrandstreamertools.stream';
  assert.strictEqual(gate.classifyAccountNavigation(origin + '/login', origin), 'account');
  assert.strictEqual(gate.classifyAccountNavigation(origin + '/dashboard', origin), 'account');
  assert.strictEqual(gate.classifyAccountNavigation('https://evil.example/login', origin), 'block');
  assert.strictEqual(gate.classifyAccountNavigation('https://user:pw@offbrandstreamertools.stream/login', origin), 'block');
  assert.strictEqual(gate.classifyAccountNavigation('file:///tmp/x', origin), 'block');
  const local = 'http://127.0.0.1:40123';
  assert.strictEqual(gate.captureSenderAllowed(local + '/broadcast', local), true);
  assert.strictEqual(gate.captureSenderAllowed(local + '/dashboard', local), true);
  assert.strictEqual(gate.captureSenderAllowed(origin + '/broadcast', local), false);
  assert.strictEqual(gate.captureSenderAllowed('file:///broadcast', local), false);
  assert.strictEqual(gate.launchChoice(200), 'broadcast');
  assert.strictEqual(gate.launchChoice(302), 'login');
});

test('a fixture account login decides Broadcast; a wrong password stays signed out', async () => {
  const app = await startApp();
  try {
    const made = await new Client(app.url).signup('caster', 'caster@example.com');
    assert.strictEqual(made.status, 303);
    const wrong = new Client(app.url);
    const bad = await wrong.login('caster', 'not-the-password');
    assert.strictEqual(bad.status, 401);
    const signedOut = await gate.probeAccount(app.url, wrong.cookieHeader());
    assert.strictEqual(signedOut.choice, 'login');
    assert.notStrictEqual(signedOut.status, 200);

    const right = new Client(app.url);
    const ok = await right.login('caster');
    assert.strictEqual(ok.status, 303);
    assert.strictEqual(ok.location, '/dashboard');
    const signedIn = await gate.probeAccount(app.url, right.cookieHeader());
    assert.strictEqual(signedIn.status, 200);
    assert.strictEqual(signedIn.choice, 'broadcast');
    const web = await right.get('/broadcast');
    assert.strictEqual(web.status, 302);
    assert.strictEqual(web.location, '/dashboard');
    const dash = await right.get('/dashboard');
    assert.strictEqual(dash.status, 200);
    assert.ok(!dash.text.includes('href="/broadcast"'));
    const page = await right.get('/broadcast', { headers: { 'x-offbrand-desktop': '1' } });
    assert.strictEqual(page.status, 200);
    const broadcastAt = page.text.indexOf('href="/broadcast"');
    const dashboardAt = page.text.indexOf('href="/dashboard"');
    assert.ok(broadcastAt > 0 && dashboardAt > broadcastAt, 'Broadcast sits above Dashboard in the desktop app');
    assert.match(page.text, /does not start a stream/);
    assert.strictEqual((await new Client(app.url).get('/broadcast')).location, '/login');
  } finally { await app.close(); }
});

test('the standalone local server does not authenticate a cloud account', async () => {
  const cloud = await startApp();
  const local = await startApp({ mode: 'local', appSecret: undefined });
  try {
    await new Client(cloud.url).signup('caster', 'caster@example.com');
    const posted = await new Client(local.url).login('caster', 'correct-horse-battery');
    assert.strictEqual(posted.location, '/dashboard', 'local /login redirects without checking the password');
    assert.strictEqual(local.store.userCount(), 1);
    assert.strictEqual(local.store.findUserByLogin('owner').password_hash, 'disabled');
    assert.strictEqual(cloud.store.findUserByLogin('caster') == null, false);
    const cloudStillOut = await gate.probeAccount(cloud.url, '');
    assert.strictEqual(cloudStillOut.choice, 'login');
    const localClient = new Client(local.url);
    const localPage = await localClient.get('/dashboard');
    assert.strictEqual(localPage.status, 200);
    assert.match(localPage.text, /local mode/);
    const localBare = await localClient.get('/broadcast');
    assert.strictEqual(localBare.status, 200, 'the desktop loopback server serves the studio without the header');
    assert.match(localBare.text, /Start Streaming/);
    assert.match(localBare.text, /href="\/broadcast"/);
    const localStudio = await localClient.get('/broadcast', { headers: { 'x-offbrand-desktop': '1' } });
    assert.strictEqual(localStudio.status, 200);
    assert.match(localStudio.text, /local mode/);
    const settings = await new Client(local.url).get('/settings');
    assert.strictEqual(settings.status, 200);
    assert.match(settings.text, /data-desktop-connect="kick"/);
    assert.match(settings.text, /Log in with Off-Brand account/);
    assert.match(localPage.text, /local mode/);
    assert.equal(localPage.text.includes('>Log out<'), false);
    const broadcastAt = localStudio.text.indexOf('href="/broadcast"');
    const dashboardAt = localStudio.text.indexOf('href="/dashboard"');
    assert.ok(broadcastAt > 0 && dashboardAt > broadcastAt);
  } finally {
    await local.close();
    await cloud.close();
  }
});
