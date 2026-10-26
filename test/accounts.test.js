'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client } = require('../testlib/helpers');

test('sign up, log out, log in with username and with email', async () => {
  const app = await startApp();
  try {
    const c = new Client(app.url);
    const r = await c.signup('Alice', 'alice@example.com');
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/setup?welcome=1');
    assert.strictEqual((await c.get('/dashboard')).status, 200);
    const sc = r.headers.getSetCookie().find((x) => x.startsWith('sid='));
    assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Lax/); assert.doesNotMatch(sc, /Secure/, 'plain http: not Secure');

    // logout
    const csrf = (await c.get('/dashboard')).text.match(/name="csrf" content="([^"]+)"/)[1];
    assert.strictEqual((await c.post('/logout', { form: { _csrf: csrf } })).status, 303);
    assert.strictEqual((await c.get('/dashboard')).location, '/login');

    // username login (case-insensitive) and email login
    for (const ident of ['alice', 'ALICE@example.com']) {
      const c2 = new Client(app.url);
      const l = await c2.login(ident);
      assert.strictEqual(l.status, 303, ident); assert.strictEqual(l.location, '/dashboard');
      assert.strictEqual((await c2.get('/dashboard')).status, 200);
    }
    // wrong password / unknown user: same generic error
    const bad = await new Client(app.url).login('alice', 'wrong-password-xx');
    const none = await new Client(app.url).login('nobody', 'wrong-password-xx');
    assert.strictEqual(bad.status, 401); assert.strictEqual(none.status, 401);
    assert.ok(bad.text.includes('Wrong username/email or password.') && none.text.includes('Wrong username/email or password.'));
  } finally { await app.close(); }
});

test('sign-up validation, duplicates, password stored as scrypt hash', async () => {
  const app = await startApp();
  try {
    const c = new Client(app.url);
    assert.strictEqual((await c.signup('ab', 'a@example.com')).status, 400);
    assert.strictEqual((await c.signup('bad name', 'a@example.com')).status, 400);
    assert.strictEqual((await c.signup('carol', 'not-an-email')).status, 400);
    assert.strictEqual((await c.signup('carol', 'carol@example.com', 'short')).status, 400);
    assert.strictEqual((await c.signup('carol', 'carol@example.com')).status, 303);
    assert.strictEqual((await new Client(app.url).signup('CAROL', 'other@example.com')).status, 409);
    assert.strictEqual((await new Client(app.url).signup('dave', 'Carol@Example.com')).status, 409);
    const row = app.store.findUserByLogin('carol');
    assert.match(row.password_hash, /^scrypt\$/);
    assert.ok(!row.password_hash.includes('correct-horse'));
  } finally { await app.close(); }
});

test('SIGNUP_ENABLED=false disables sign-up (login still works)', async () => {
  const app = await startApp({ signupEnabled: false });
  try {
    const c = new Client(app.url);
    assert.strictEqual((await c.get('/signup')).status, 403);
    const csrf = await c.csrf('/login');
    assert.strictEqual((await c.post('/signup', { form: { _csrf: csrf, username: 'eve', email: 'e@example.com', password: 'correct-horse-battery' } })).status, 403);
    assert.strictEqual(app.store.userCount(), 0);
  } finally { await app.close(); }
});

test('SIGNUP_ENABLED defaults to true (open sign-up, no invite code)', async () => {
  const { loadConfig } = require('../src/config');
  assert.strictEqual(loadConfig({}).signupEnabled, true);
  assert.strictEqual(loadConfig({ SIGNUP_ENABLED: '' }).signupEnabled, true);
  assert.strictEqual(loadConfig({ SIGNUP_ENABLED: 'false' }).signupEnabled, false);
  assert.strictEqual(loadConfig({ SIGNUP_ENABLED: '0' }).signupEnabled, false);
});

test('CSRF: missing, wrong, cross-session, and cross-origin POSTs are rejected', async () => {
  const app = await startApp();
  try {
    const a = new Client(app.url), b = new Client(app.url);
    await a.signup('alice', 'alice@example.com'); await b.signup('bob', 'bob@example.com');
    const tokA = await a.csrf('/dashboard'), tokB = await b.csrf('/dashboard');
    assert.notStrictEqual(tokA, tokB);
    // logout is state-changing: none of these may log A out
    assert.strictEqual((await a.post('/logout', { form: {} })).status, 403, 'missing token');
    assert.strictEqual((await a.post('/logout', { form: { _csrf: 'bogus' } })).status, 403, 'wrong token');
    assert.strictEqual((await a.post('/logout', { form: { _csrf: tokB } })).status, 403, "another session's token");
    assert.strictEqual((await a.post('/logout', { form: { _csrf: tokA }, headers: { origin: 'https://evil.example' } })).status, 403, 'cross-origin');
    assert.strictEqual((await a.post('/logout', { form: { _csrf: tokA }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403, 'fetch metadata');
    assert.strictEqual((await a.get('/dashboard')).status, 200, 'still logged in');
    // login/sign-up forms are protected too (anonymous token)
    const anon = new Client(app.url);
    assert.strictEqual((await anon.post('/login', { form: { identifier: 'alice', password: 'correct-horse-battery' } })).status, 403);
    assert.strictEqual((await anon.post('/signup', { form: { username: 'zed', email: 'z@example.com', password: 'correct-horse-battery' } })).status, 403);
    assert.strictEqual(app.store.findUserByLogin('zed'), undefined);
    // valid token works
    assert.strictEqual((await a.post('/logout', { form: { _csrf: tokA } })).status, 303);
  } finally { await app.close(); }
});

test('login rate limiting: per-account failures and per-IP attempts', async () => {
  const app = await startApp();
  try {
    await new Client(app.url).signup('alice', 'alice@example.com');
    const c = new Client(app.url);
    let last;
    for (let i = 0; i < 12; i++) last = await c.login('alice', 'wrong-password-' + i);
    assert.strictEqual(last.status, 429);
    assert.ok(last.headers.get('retry-after'));
    // even the right password is refused while locked
    assert.strictEqual((await c.login('alice')).status, 429);
    // a different account is unaffected
    await new Client(app.url).signup('bob', 'bob@example.com');
    assert.strictEqual((await new Client(app.url).login('bob')).status, 303);
  } finally { await app.close(); }
});

test('cookies: Secure + __Host- prefix when HTTPS (PUBLIC_URL or trusted X-Forwarded-Proto); HSTS', async () => {
  const app = await startApp({ trustProxy: true });
  try {
    const c = new Client(app.url);
    const csrf = await c.csrf('/signup');
    const r = await c.post('/signup', { headers: { 'x-forwarded-proto': 'https' }, form: { _csrf: csrf, username: 'sec', email: 's@example.com', password: 'correct-horse-battery' } });
    // anon token was minted on plain http (aid cookie), but over https the __Host- one is expected -> 403 is correct
    assert.strictEqual(r.status, 403);
    const c2 = new Client(app.url);
    const g = await c2.get('/signup', { headers: { 'x-forwarded-proto': 'https' } });
    assert.ok(g.headers.getSetCookie().some((x) => /^__Host-aid=/.test(x) && /Secure/.test(x) && /HttpOnly/.test(x) && /SameSite=Lax/.test(x)));
    assert.ok(g.headers.get('strict-transport-security'));
  } finally { await app.close(); }
  const app2 = await startApp({ publicUrl: 'https://alerts.example.com' });
  try {
    const g = await new Client(app2.url).get('/login');
    assert.ok(g.headers.getSetCookie().some((x) => /Secure/.test(x)), 'PUBLIC_URL https => Secure');
  } finally { await app2.close(); }
});

test('/health is public and reveals nothing sensitive', async () => {
  const app = await startApp();
  try {
    const r = await new Client(app.url).get('/health');
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json(), { ok: true, mode: 'cloud' });
  } finally { await app.close(); }
});
