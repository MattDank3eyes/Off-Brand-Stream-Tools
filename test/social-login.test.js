'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, Client } = require('../testlib/helpers');

function mock() {
  const f = async (url, opts = {}) => {
    const u = String(url); const J = (s, j) => new Response(JSON.stringify(j), { status: s, headers: { 'content-type': 'application/json' } });
    if (u === 'https://tw.test/token') return J(200, { access_token: 'twat', refresh_token: 'twrt', expires_in: 3600 });
    if (u === 'https://tw.test/validate') return J(200, { user_id: '777', login: 'PurpleStreamer', client_id: 'twcid', scopes: ['clips:edit'] });
    if (u === 'https://g.test/token') return J(200, { access_token: 'gat', refresh_token: 'grt', expires_in: 3600, scope: 'yt' });
    if (u.startsWith('https://yt.test/channels')) return J(200, { items: [{ id: 'UCabcdefghijklmnopqrstuv', snippet: { title: 'Red Channel', customUrl: '@redchannel' } }] });
    return J(404, {});
  };
  return f;
}
const cfgFor = (extra = {}) => ({ paymentFetch: mock(), twitchOAuth: { clientId: 'twcid', clientSecret: 'twsec' }, twitchAuthUrl: 'https://tw.test/authorize', twitchTokenUrl: 'https://tw.test/token', twitchValidateUrl: 'https://tw.test/validate',
  googleOAuth: { clientId: 'g.apps', clientSecret: 'gs' }, googleAuthUrl: 'https://g.test/auth', googleTokenUrl: 'https://g.test/token', youtubeApiBase: 'https://yt.test', signupEnabled: true, ...extra });
async function go(c, p, intent) {
  const page = await c.get(intent === 'signup' ? '/signup' : '/login');
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];
  const r = await c.post(`/auth/${p}/login`, { form: { _csrf: csrf, intent } }); assert.ok([302, 303].includes(r.status), 'redirects to provider');
  const loc = new URL(r.location); assert.match(loc.searchParams.get('redirect_uri'), new RegExp(`/auth/${p}/callback$`), 'reuses the existing callback');
  return c.get(`/auth/${p}/callback?state=${loc.searchParams.get('state')}&code=abc`);
}

test('login/signup pages list Kick, Twitch, X, YouTube in order when configured; hidden when not', async () => {
  const off = await startApp();
  try { const t = (await new Client(off.url).get('/login')).text; assert.doesNotMatch(t, /Sign in with Twitch/); assert.doesNotMatch(t, /Sign in with YouTube/); } finally { await off.close(); }
  const app = await startApp(cfgFor());
  try {
    const t = (await new Client(app.url).get('/login')).text;
    const i = (s) => t.indexOf(s); assert.ok(i('Sign in with Kick') < i('Sign in with Twitch') && i('Sign in with Twitch') < i('Sign in with YouTube'));
    const r = await new Client(app.url).get('/login'); assert.match(r.headers.get('content-security-policy'), /form-action[^;]*https:\/\/id\.twitch\.tv[^;]*https:\/\/accounts\.google\.com/);
    assert.match((await new Client(app.url).get('/signup')).text, /Sign up with Twitch/);
  } finally { await app.close(); }
});

test('Sign up with Twitch creates + links; logging in again finds the same account; existing Settings connections can sign in', async () => {
  const app = await startApp(cfgFor());
  try {
    const c = new Client(app.url);
    const r = await go(c, 'twitch', 'signup'); assert.ok([302, 303].includes(r.status)); assert.match(r.location, /\/dashboard/);
    const u1 = app.store.db.prepare("SELECT user_id FROM platform_logins WHERE platform='twitch' AND ext_id='777'").get().user_id;
    assert.strictEqual(app.store.getUser(u1).username, 'PurpleStreamer');
    assert.ok(app.ctx.twitchAuth.account(u1), 'Twitch connected');
    const c2 = new Client(app.url); const r2 = await go(c2, 'twitch', 'login'); assert.match(r2.location, /\/dashboard$/);
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n, 1, 'no duplicate account');
    // stolen state from another browser (no nonce cookie) is rejected
    const c3 = new Client(app.url); const page = await c3.get('/login'); const csrf = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];
    const loc = new URL((await c3.post('/auth/twitch/login', { form: { _csrf: csrf, intent: 'login' } })).location);
    const r3 = await new Client(app.url).get(`/auth/twitch/callback?state=${loc.searchParams.get('state')}&code=abc`); assert.strictEqual(r3.status, 400);
  } finally { await app.close(); }
});

test('Sign in with YouTube: signup by channel id, login again; disabled signup refuses unknown accounts', async () => {
  const app = await startApp(cfgFor());
  try {
    const r = await go(new Client(app.url), 'youtube', 'signup'); assert.match(r.location, /\/dashboard/);
    const row = app.store.db.prepare("SELECT user_id FROM platform_logins WHERE platform='youtube'").get(); assert.ok(row);
    assert.strictEqual(app.store.getUser(row.user_id).username, 'redchannel');
    await go(new Client(app.url), 'youtube', 'login');
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n, 1);
  } finally { await app.close(); }
  const closed = await startApp(cfgFor({ signupEnabled: false }));
  try { const A = await newUser(closed, 'pw-user').catch(() => null); void A; const r = await go(new Client(closed.url), 'twitch', 'login'); assert.strictEqual(r.status, 403); } finally { await closed.close(); }
});
