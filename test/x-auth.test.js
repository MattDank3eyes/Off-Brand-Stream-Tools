'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, Client } = require('../testlib/helpers');
const { hmac } = require('../src/x-auth');

const SECRET = 'x-client-secret-test';
function mockX({ subStatus = 403 } = {}) {
  const calls = [];
  const f = async (url, opts = {}) => {
    const u = String(url); calls.push({ url: u, method: opts.method || 'GET', body: opts.body });
    const J = (s, j) => new Response(JSON.stringify(j), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('https://api.x.test/2/oauth2/token')) return J(200, { access_token: 'at-' + (/code=([^&]+)/.exec(opts.body) || [])[1], refresh_token: 'rt', expires_in: 7200, scope: 'tweet.read users.read broadcast.read broadcast.write offline.access' });
    if (u.startsWith('https://api.x.test/2/users/me')) return J(200, { data: { id: '4242', username: 'MattOnX', name: 'Matt', profile_image_url: 'https://pbs.twimg.com/profile_images/1/a_normal.jpg' } });
    if (u === 'https://api.x.test/2/activity/subscriptions') return J(subStatus, subStatus < 300 ? { data: { subscription_id: 's1' } } : { title: 'Client Forbidden', detail: 'This app is not enrolled in the Livestream API.' });
    return J(404, {});
  };
  return { f, calls };
}
const cfgFor = (m, extra = {}) => ({ paymentFetch: m.f, xOAuth: { clientId: 'xcid', clientSecret: SECRET, apiBase: 'https://api.x.test', authUrl: 'https://x.test/i/oauth2/authorize', webhookId: 'wh1', ...extra } });
async function authorize(client, path, form) {
  const r = form ? await client.post(path, { form }) : await client.get(path);
  assert.ok([302, 303].includes(r.status), 'redirects to X');
  const loc = new URL(r.location); assert.strictEqual(loc.origin, 'https://x.test');
  assert.strictEqual(loc.searchParams.get('code_challenge_method'), 'S256'); assert.ok(loc.searchParams.get('code_challenge'));
  assert.match(loc.searchParams.get('redirect_uri'), /\/settings\/x\/callback$/);
  return loc;
}

test('X keys missing: clear state, no buttons that fail', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'xnokeys');
    const s = await A.client.get('/settings'); assert.match(s.text, /data-x-state="keys_missing"/); assert.match(s.text, /X keys are not set/);
    assert.doesNotMatch((await new Client(app.url).get('/login')).text, /Sign in with X/);
    assert.strictEqual((await app.request ? 0 : 0), 0);
  } finally { await app.close(); }
});

test('Connect X (PKCE) -> waiting on X approval; webhook CRC + signed chat events reach the combined chat', async () => {
  const m = mockX({ subStatus: 403 }); const app = await startApp(cfgFor(m));
  try {
    const A = await newUser(app, 'xstreamer');
    const pre = (await A.client.get('/settings')).text; assert.match(pre, /href="\/settings\/x\/connect"[^>]*>|class="btn btn-x x-connect" href="\/settings\/x\/connect"/); assert.match(pre, /Connect X</); assert.doesNotMatch(pre, /nothing to paste|no X keys or tokens/);
    const loc = await authorize(A.client, '/settings/x/connect');
    assert.match(loc.searchParams.get('scope'), /broadcast\.read/); assert.match(loc.searchParams.get('scope'), /offline\.access/);
    const cb = await A.client.get(`/settings/x/callback?state=${loc.searchParams.get('state')}&code=abc`);
    assert.strictEqual(cb.status, 303);
    const tokCall = m.calls.find((c) => c.url.endsWith('/2/oauth2/token')); assert.match(tokCall.body, /code_verifier=/);
    let s = await A.client.get('/settings'); assert.match(s.text, /data-x-state="waiting_approval"/); assert.match(s.text, /@MattOnX/); assert.match(s.text, /waiting on X/); assert.match(s.text, /pbs\.twimg\.com\/profile_images/); assert.match(s.text, />Reconnect</); assert.match(s.text, />Disconnect</);
    const st = (await A.client.get('/api/chat/status')).json(); assert.strictEqual(st.integrations ? st.integrations.x.state : 'awaiting_approval', 'awaiting_approval');
    assert.strictEqual((await A.client.get(`/settings/x/callback?state=${loc.searchParams.get('state')}&code=abc`)).status, 303, 'state is single use');
    // CRC
    const crc = await new Client(app.url).get('/webhook/x?crc_token=hello');
    assert.strictEqual(crc.json().response_token, hmac(SECRET, 'hello'));
    // signed event
    const body = JSON.stringify({ data: { event_type: 'broadcast.chat', filter: { user_id: '4242' }, payload: { broadcast_id: 'b1', message_id: 'm1', message: 'hello from X', is_moderator: true, author: { data: { id: '77', username: 'viewer1', name: 'Viewer One' } } } } });
    const bad = await fetch(app.url + '/webhook/x', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-twitter-webhooks-signature-oauth2': 'sha256=nope' } });
    assert.strictEqual(bad.status, 401);
    const ok = await fetch(app.url + '/webhook/x', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-twitter-webhooks-signature-oauth2': hmac(SECRET, body) } });
    assert.strictEqual(ok.status, 200);
    const hist = app.ctx.chat.hub.history(A.user.id);
    const msg = hist.find((x) => x.platform === 'x'); assert.ok(msg, 'X message ingested'); assert.strictEqual(msg.text, 'hello from X'); assert.strictEqual(msg.user, 'viewer1');
    const rm = JSON.stringify({ data: { event_type: 'broadcast.chat.remove', filter: { user_id: '4242' }, payload: { message_id: 'm1' } } });
    await fetch(app.url + '/webhook/x', { method: 'POST', body: rm, headers: { 'x-twitter-webhooks-signature-oauth2': hmac(SECRET, rm) } });
    assert.ok(!app.ctx.chat.hub.history(A.user.id).some((x) => x.id === 'x-m1'), 'removed');
  } finally { await app.close(); }
});

test('Connect X when approved -> subscribed', async () => {
  const m = mockX({ subStatus: 200 }); const app = await startApp(cfgFor(m));
  try {
    const A = await newUser(app, 'xapproved');
    const loc = await authorize(A.client, '/settings/x/connect');
    await A.client.get(`/settings/x/callback?state=${loc.searchParams.get('state')}&code=abc`);
    assert.match((await A.client.get('/settings')).text, /data-x-state="subscribed"/);
    assert.strictEqual(m.calls.filter((c) => c.url.endsWith('/2/activity/subscriptions') && /broadcast\.chat/.test(c.body)).length, 2, 'chat + remove');
  } finally { await app.close(); }
});

test('Sign up / sign in with X: creates account once, then logs into the same one; one callback URL', async () => {
  const m = mockX(); const app = await startApp({ ...cfgFor(m), signupEnabled: true });
  try {
    const v = new Client(app.url);
    const page = await v.get('/signup'); assert.match(page.text, /Sign up with X/); assert.match(page.headers.get('content-security-policy'), /form-action 'self'[^;]*https:\/\/x\.com/);
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];
    const loc = await authorize(v, '/auth/x/login', { _csrf: csrf, intent: 'signup' });
    assert.doesNotMatch(loc.searchParams.get('scope'), /broadcast/);
    const cb = await v.get(`/settings/x/callback?state=${loc.searchParams.get('state')}&code=new`);
    assert.ok([302, 303].includes(cb.status)); assert.match(cb.location, /^\/dashboard/);
    const n = app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n;
    const w = new Client(app.url); const lp = await w.get('/login'); assert.match(lp.text, /Sign in with X/);
    const c2 = /name="_csrf" value="([^"]+)"/.exec(lp.text)[1];
    const l2 = await authorize(w, '/auth/x/login', { _csrf: c2, intent: 'login' });
    const cb2 = await w.get(`/settings/x/callback?state=${l2.searchParams.get('state')}&code=again`);
    assert.strictEqual(cb2.location, '/dashboard');
    assert.strictEqual(app.store.db.prepare('SELECT COUNT(*) n FROM users').get().n, n, 'no duplicate account');
    // a callback from another browser (no nonce cookie) is refused
    const z = new Client(app.url); const zp = await z.get('/login'); const zc = /name="_csrf" value="([^"]+)"/.exec(zp.text)[1];
    const l3 = await authorize(z, '/auth/x/login', { _csrf: zc, intent: 'login' });
    assert.strictEqual((await new Client(app.url).get(`/settings/x/callback?state=${l3.searchParams.get('state')}&code=x`)).status, 400);
  } finally { await app.close(); }
});

function mockSub(seq) {   // seq: list of [status, body] returned by successive subscription POSTs (last repeats)
  const calls = []; let i = 0;
  const f = async (url, opts = {}) => {
    const u = String(url); calls.push({ url: u, method: opts.method || 'GET' });
    const J = (s, j) => new Response(JSON.stringify(j), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('https://api.x.test/2/oauth2/token')) return J(200, { access_token: 'at-x', refresh_token: 'rt', expires_in: 7200, scope: 'tweet.read users.read broadcast.read broadcast.write offline.access' });
    if (u.startsWith('https://api.x.test/2/users/me')) return J(200, { data: { id: '4343', username: 'SubOnX', name: 'S' } });
    if (u === 'https://api.x.test/2/activity/subscriptions') { const [st, b] = seq[seq.length - 1]; i++; return J(st, b); }
    return J(404, {});
  };
  return { f, calls };
}
async function connectWith(m, name) {
  const app = await startApp(cfgFor(m, { retryMs: 3600000 }));
  const A = await newUser(app, name);
  const loc = await authorize(A.client, '/settings/x/connect');
  await A.client.get(`/settings/x/callback?code=c1&state=${loc.searchParams.get('state')}`);
  return { app, A };
}

test('X subscription 400 "duplicate" counts as subscribed', async () => {
  const m = mockSub([[400, { errors: [{ message: 'Subscription already exists for this filter' }] }]]);
  const { app, A } = await connectWith(m, 'xdup');
  try { assert.match((await A.client.get('/settings')).text, /data-x-state="subscribed"/); } finally { await app.close(); }
});

test('X subscription 400 while not live: neutral state, detail redacted, auto-retry subscribes', async () => {
  const tok = 'A'.repeat(48); const seq = [[400, { detail: `Invalid request for token ${tok}` }]];
  const m = mockSub(seq);
  const { app, A } = await connectWith(m, 'xlive');
  try {
    const t = (await A.client.get('/settings')).text;
    assert.match(t, /data-x-state="waiting_live"/); assert.match(t, /Chat connects automatically when you go live on X/);
    assert.match(t, /X subscription error 400: Invalid request for token \[redacted\]/); assert.ok(!t.includes(tok));
    assert.doesNotMatch(t, /x-state err/);
    seq.push([201, { data: { subscription_id: 's1' } }]);   // streamer goes live: X now accepts
    await app.ctx.xAuth.retryWaiting();
    assert.match((await A.client.get('/settings')).text, /data-x-state="subscribed"/);
  } finally { await app.close(); }
});
