'use strict';
// "Sign in / Sign up with Kick" against the local Kick OAuth mock: account creation with Kick linked (username from
// the Kick name, de-duplicated), login of linked accounts, no merge by email, state bound to the browser, CSRF,
// SIGNUP_ENABLED, password-less accounts setting a password later, and the button hidden when Kick is not set up.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { startMockKick, kickCfg, connectKick } = require('../testlib/chat-helpers');

async function kickSignIn(client, { intent = 'login', page = '/login' } = {}) {
  const csrf = await client.csrf(page);
  const r1 = await client.post('/auth/kick/login', { form: { _csrf: csrf, intent } });
  if (r1.status !== 303) return { r1 };
  const r2 = await fetch(r1.location, { redirect: 'manual' });
  const back = new URL(r2.headers.get('location'));
  return { r1, back, cb: await client.get(back.pathname + back.search) };
}

test('Kick not configured: button shown disabled ("coming soon"), endpoint refuses', async () => {
  const app = await startApp();
  try {
    const c = new Client(app.url);
    const page = (await c.get('/login')).text;
    assert.match(page, /<button type="button" class="btn-kick" disabled[^>]*>.*Sign in with Kick/s);
    assert.match(page, /coming soon/);
    assert.ok(!page.includes('action="/auth/kick/login"'));
    assert.match((await c.get('/signup')).text, /Sign up with Kick/);
    const csrf = await c.csrf('/login');
    assert.strictEqual((await c.post('/auth/kick/login', { form: { _csrf: csrf } })).status, 400);
  } finally { await app.close(); }
});

test('Sign up with Kick creates a linked, password-less account; signing in again logs into the same account', async () => {
  const kick = await startMockKick();
  const app = await startApp(kickCfg(kick));
  try {
    // someone already uses the Kick name AND the email Kick reports (x@example.com): no merge, de-duplicated name
    const other = new Client(app.url); assert.strictEqual((await other.signup('mockstreamer', 'x@example.com')).status, 303);
    const c = new Client(app.url);
    const lp = await c.get('/login');
    assert.match(lp.text, /<form method="post" action="\/auth\/kick\/login" class="kick-form">/);
    assert.ok(lp.headers.get('content-security-policy').includes(`form-action 'self' ${kick.url}`), 'CSP allows the redirect to Kick');
    // CSRF is required
    assert.strictEqual((await c.post('/auth/kick/login', { form: { _csrf: 'nope' } })).status, 403);
    const { r1, back, cb } = await kickSignIn(c, { intent: 'signup', page: '/signup' });
    assert.ok(r1.location.startsWith(kick.url + '/oauth/authorize'));
    assert.ok(new URL(r1.location).searchParams.get('code_challenge'), 'PKCE');
    assert.match(r1.headers.get('set-cookie'), /kl=[^;]+; Path=\/; HttpOnly; SameSite=Lax/);
    assert.strictEqual(cb.status, 303); assert.strictEqual(cb.location, '/dashboard?welcome=kick');
    const users = app.store.db.prepare('SELECT * FROM users ORDER BY id').all();
    assert.strictEqual(users.length, 2, 'a new account, not merged into the one with the same email');
    const u = users[1];
    assert.strictEqual(u.username, 'mockstreamer-2');
    assert.strictEqual(u.password_hash, '');
    assert.match(u.email, /^kick-4242@kick-login\.invalid$/);
    assert.strictEqual(app.ctx.chat.chatStore.kickByBroadcaster(4242).user_id, u.id, 'Kick linked');
    assert.strictEqual((await c.get('/dashboard')).status, 200, 'logged in');
    // the state was single-use
    assert.notStrictEqual((await c.get(back.pathname + back.search)).status, 303);

    // Settings: Kick-only sign-in, set a password without a current one; Kick cannot be disconnected before that
    let st = (await c.get('/settings')).text;
    assert.match(st, /none \(you signed up with Kick\)/); assert.match(st, /Kick only/); assert.match(st, /Set password/);
    assert.ok(!/name="current"/.test(st));
    const csrf = await c.csrf('/dashboard');
    let r = await c.post('/settings/kick/disconnect', { form: { _csrf: csrf } });
    assert.strictEqual(r.status, 400); assert.match(r.text, /Set a password first/);
    assert.ok(app.ctx.chat.chatStore.getKick(u.id), 'still linked');
    // the password login fails while there is no password
    assert.strictEqual((await new Client(app.url).login('mockstreamer-2', '')).status, 401);
    r = await c.post('/settings/password', { form: { _csrf: csrf, password: 'brand-new-password-1' } });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/settings?saved=password_set');
    assert.strictEqual((await new Client(app.url).login('mockstreamer-2', 'brand-new-password-1')).status, 303);

    // Sign in with Kick again from a fresh browser: same account
    const c2 = new Client(app.url);
    const again = await kickSignIn(c2);
    assert.strictEqual(again.cb.location, '/dashboard');
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n, 2);
    assert.match((await c2.get('/settings')).text, new RegExp('<b>mockstreamer-2</b>'));
  } finally { await app.close(); await new Promise((r) => kick.server.close(r)); }
});

test('Kick sign-in: state bound to the browser, existing account linked in Settings can log in, SIGNUP_ENABLED respected', async () => {
  const kick = await startMockKick({ broadcasterUserId: 777, username: 'Linked_Guy' });
  const app = await startApp(kickCfg(kick));
  try {
    // callback replayed in another browser (no nonce cookie) -> refused, nobody logged in
    const a = new Client(app.url); const b = new Client(app.url);
    const csrf = await a.csrf('/login');
    const r1 = await a.post('/auth/kick/login', { form: { _csrf: csrf } });
    const back = new URL((await fetch(r1.location, { redirect: 'manual' })).headers.get('location'));
    const stolen = await b.get(back.pathname + back.search);
    assert.strictEqual(stolen.status, 400); assert.match(stolen.text, /did not start in this browser/);
    assert.strictEqual((await b.get('/dashboard')).status, 302);
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);

    // signup disabled: an unknown Kick channel gets no account
    app.ctx.cfg.signupEnabled = false;
    const n = await kickSignIn(new Client(app.url));
    assert.strictEqual(n.cb.status, 403); assert.match(n.cb.text, /sign-up is disabled/);
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);

    // ... but an existing user who linked Kick in Settings can sign in with it
    app.ctx.cfg.signupEnabled = true;
    const U = await newUser(app, 'carol');
    assert.strictEqual((await connectKick(U)).callback.status, 303);
    app.ctx.cfg.signupEnabled = false;
    const c = new Client(app.url);
    const ok = await kickSignIn(c);
    assert.strictEqual(ok.cb.location, '/dashboard');
    assert.match((await c.get('/settings')).text, /<b>carol<\/b>/);
    // logged-in users are just sent to the dashboard
    const csrf2 = await c.csrf('/dashboard');
    assert.strictEqual((await c.post('/auth/kick/login', { form: { _csrf: csrf2 } })).location, '/dashboard');
  } finally { await app.close(); await new Promise((r) => kick.server.close(r)); }
});
