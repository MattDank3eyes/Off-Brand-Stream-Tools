'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { startApp, newUser, Client } = require('../testlib/helpers');

const SECRET = 'tt-secret-test';
function mockTT({ failRefresh = false } = {}) {
  const calls = []; let n = 0;
  const f = async (url, opts = {}) => {
    const u = String(url); calls.push({ url: u, method: opts.method || 'GET', body: opts.body, headers: opts.headers || {} });
    const J = (s, j) => new Response(JSON.stringify(j), { status: s, headers: { 'content-type': 'application/json' } });
    if (u === 'https://api.tt.test/v2/oauth/token/') {
      if (/grant_type=refresh_token/.test(opts.body) && failRefresh) return J(400, { error: 'invalid_grant' });
      n++; return J(200, { access_token: 'act' + n, refresh_token: 'rft' + n, expires_in: 86400, open_id: 'oid-1', scope: 'user.info.basic,user.info.profile,user.info.stats,video.list' });
    }
    if (u.startsWith('https://api.tt.test/v2/user/info/')) return J(200, { data: { user: { open_id: 'oid-1', username: 'mattdank', display_name: 'Matt <b>', avatar_url: 'https://p16-sign.tiktokcdn-us.com/a.jpeg', is_verified: true, follower_count: 12345, following_count: 10, likes_count: 999000, video_count: 42 } }, error: { code: 'ok' } });
    if (u.startsWith('https://api.tt.test/v2/video/list/')) return J(200, { data: { videos: [{ id: '7001', title: 'clip', cover_image_url: 'https://p16.tiktokcdn.com/c.jpeg', share_url: 'https://www.tiktok.com/@mattdank/video/7001', view_count: 5000, like_count: 300, create_time: 1700000000 }, { id: '7002', cover_image_url: 'javascript:alert(1)', view_count: 1 }] }, error: { code: 'ok' } });
    if (u === 'https://api.tt.test/v2/oauth/revoke/') return J(200, {});
    return J(404, {});
  };
  return { f, calls };
}
const cfgFor = (m) => ({ paymentFetch: m.f, tiktokOAuth: { clientKey: 'ttkey', clientSecret: SECRET, apiBase: 'https://api.tt.test', authUrl: 'https://tt.test/v2/auth/authorize/' } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('TikTok keys missing: link-only card, no connect button, connect route explains', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'ttnokeys');
    const s = (await A.client.get('/settings')).text;
    assert.match(s, /data-tt-state="keys_missing"/); assert.doesNotMatch(s, /Connect TikTok</); assert.match(s, /no official LIVE chat/);
    const r = await A.client.get('/settings/tiktok/connect'); assert.strictEqual(r.status, 303); assert.match(decodeURIComponent(r.location), /TikTok keys missing/);
    const d = (await A.client.get('/dashboard')).text; assert.match(d, /data-platform="tiktok"/, 'TikTok pill in platform filter'); assert.doesNotMatch(d, /data-stat="tiktok"/);
  } finally { await app.close(); }
});

test('Connect TikTok (Login Kit + PKCE) -> stats on settings, dashboard and tip page; webhook removal; disconnect revokes', async () => {
  const m = mockTT(); const app = await startApp(cfgFor(m));
  try {
    const A = await newUser(app, 'ttstreamer');
    const pre = (await A.client.get('/settings')).text; assert.match(pre, /Connect TikTok</); assert.match(pre, /data-tt-state="not_connected"/);
    const r = await A.client.get('/settings/tiktok/connect'); assert.ok([302, 303].includes(r.status));
    const loc = new URL(r.location); assert.strictEqual(loc.origin, 'https://tt.test');
    assert.strictEqual(loc.searchParams.get('client_key'), 'ttkey'); assert.strictEqual(loc.searchParams.get('scope'), 'user.info.basic,user.info.profile,user.info.stats,video.list');
    assert.strictEqual(loc.searchParams.get('code_challenge_method'), 'S256'); assert.match(loc.searchParams.get('redirect_uri'), /\/settings\/tiktok\/callback$/);
    const B = await newUser(app, 'ttother');
    assert.match(decodeURIComponent((await B.client.get(`/settings/tiktok/callback?state=${loc.searchParams.get('state')}&code=zz`)).location), /did not start from this session/);
    // state consumed by the wrong session: start again
    const loc2 = new URL((await A.client.get('/settings/tiktok/connect')).location);
    const cb = await A.client.get(`/settings/tiktok/callback?state=${loc2.searchParams.get('state')}&code=abc`); assert.strictEqual(cb.status, 303); assert.match(cb.location, /tiktok_connected/);
    const tok = m.calls.find((c) => c.url.endsWith('/oauth/token/')); assert.match(tok.body, /code_verifier=/); assert.match(tok.body, /client_key=ttkey/);
    assert.strictEqual((await A.client.get(`/settings/tiktok/callback?state=${loc2.searchParams.get('state')}&code=abc`)).location.includes('expired'), true, 'state single use');
    await wait(50);
    const s = (await A.client.get('/settings')).text;
    assert.match(s, /data-tt-state="connected"/); assert.match(s, /@mattdank/); assert.match(s, /12,345/); assert.match(s, /999,000/); assert.match(s, /Matt &lt;b&gt;/); assert.match(s, /tiktokcdn\.com\/c\.jpeg/); assert.doesNotMatch(s, /javascript:alert/);
    assert.doesNotMatch(s, /rft1|act1/, 'tokens never rendered');
    const row = app.ctx ? null : null; void row;
    const d = (await A.client.get('/dashboard')).text; assert.match(d, /data-stat="tiktok"[^>]*>12,345/); assert.match(d, /999,000 likes/);
    // tip page audience toggle
    const tf = (await A.client.get('/settings/profile')).text; assert.match(tf, /audience_tiktok_followers/);
    // webhook: bad signature rejected, good one removes the link
    const body = JSON.stringify({ client_key: 'ttkey', event: 'authorization.removed', create_time: 1, user_openid: 'oid-1', content: '{"reason":1}' });
    assert.strictEqual((await fetch(app.url + '/webhook/tiktok', { method: 'POST', body, headers: { 'content-type': 'application/json', 'tiktok-signature': 't=1,s=' + '0'.repeat(64) } })).status, 401);
    const t = Math.floor(Date.now() / 1000); const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
    assert.strictEqual((await fetch(app.url + '/webhook/tiktok', { method: 'POST', body, headers: { 'content-type': 'application/json', 'tiktok-signature': `t=${t},s=${sig}` } })).status, 200);
    assert.match((await A.client.get('/settings')).text, /data-tt-state="not_connected"/);
    // reconnect + disconnect revokes
    const loc3 = new URL((await A.client.get('/settings/tiktok/connect')).location);
    await A.client.get(`/settings/tiktok/callback?state=${loc3.searchParams.get('state')}&code=x2`);
    const page = (await A.client.get('/settings')).text; const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
    const dc = await A.client.post('/settings/tiktok/disconnect', { form: { _csrf: csrf } }); assert.strictEqual(dc.status, 303);
    await wait(30); assert.ok(m.calls.some((c) => c.url.endsWith('/oauth/revoke/')));
    assert.match((await A.client.get('/settings')).text, /data-tt-state="not_connected"/);
  } finally { await app.close(); }
});

test('TikTok expired refresh token -> reconnect prompt, never crashes', async () => {
  const { createTikTokAuth } = require('../src/tiktok-auth');
  const m = mockTT({ failRefresh: true }); const routes = {};
  const Database = require('better-sqlite3'); const db = new Database(':memory:');
  const cr = { encrypt: (s) => 'E' + s, decrypt: (s) => s.slice(1) };
  const tt = createTikTokAuth({ store: { db }, cr, auth: {}, log: { warn() {}, info() {} }, cfg: { tiktokOAuth: { clientKey: 'k', clientSecret: 's', apiBase: 'https://api.tt.test' } }, fetchImpl: m.f, addRoutes: (r) => Object.assign(routes, r) });
  db.prepare("INSERT INTO tiktok_accounts (user_id, open_id, token_enc, updated_at) VALUES (1, 'o', ?, 0)").run('E' + JSON.stringify({ refresh_token: 'old' }));
  await tt.refresh(1);
  const s = tt.state(1); assert.strictEqual(s.state, 'error'); assert.match(s.error, /Reconnect TikTok/);
  assert.match(tt.card(1, 'c', (x) => String(x)), /Needs attention/);
});
