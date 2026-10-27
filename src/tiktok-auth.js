'use strict';
// TikTok via the official Login Kit (web) + Display API. PKCE (S256) on top of the confidential-client flow.
// TikTok has NO official LIVE chat / gift / viewer API, so this is profile + stats + recent videos only.
const crypto = require('crypto');
const H = require('./http');
const { newToken } = require('./crypto');
const AUTH = 'https://www.tiktok.com/v2/auth/authorize/', API = 'https://open.tiktokapis.com';
const SCOPES = ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list'];
const USER_FIELDS = 'open_id,avatar_url,display_name,username,is_verified,profile_deep_link,follower_count,following_count,likes_count,video_count';
const VIDEO_FIELDS = 'id,title,cover_image_url,share_url,view_count,like_count,comment_count,create_time';
const TTL = 10 * 60e3, STATS_TTL = 10 * 60e3;
const pkce = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };
const httpsUrl = (s, max = 600) => { s = String(s || ''); return /^https:\/\/[\w.-]+\.(tiktokcdn(-us)?\.com|tiktok\.com|tiktokcdn-eu\.com|ibyteimg\.com|byteimg\.com)\/\S*$/.test(s) && s.length <= max ? s : ''; };
const int = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 ? Math.floor(Number(n)) : 0);

function cleanUser(u) {
  u = u || {};
  return { open_id: String(u.open_id || '').slice(0, 100), username: String(u.username || '').replace(/[^\w.]/g, '').slice(0, 40), display: String(u.display_name || '').slice(0, 60),
    avatar: httpsUrl(u.avatar_url), verified: !!u.is_verified, link: httpsUrl(u.profile_deep_link) || (u.username ? `https://www.tiktok.com/@${String(u.username).replace(/[^\w.]/g, '')}` : ''),
    followers: int(u.follower_count), following: int(u.following_count), likes: int(u.likes_count), videos: int(u.video_count) };
}
const cleanVideo = (v) => ({ id: String(v.id || '').replace(/\D/g, '').slice(0, 30), title: String(v.title || '').slice(0, 150), cover: httpsUrl(v.cover_image_url, 1500), url: httpsUrl(v.share_url), views: int(v.view_count), likes: int(v.like_count), comments: int(v.comment_count), at: int(v.create_time) * 1000 });

function createTikTokAuth(ctx) {
  const { store, cr, auth, log, cfg } = ctx; const db = store.db;
  const env = cfg.tiktokOAuth || {};
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const api = () => env.apiBase || API;
  const enabled = () => !!(env.clientKey && env.clientSecret);
  db.exec(`CREATE TABLE IF NOT EXISTS tiktok_accounts (user_id INTEGER PRIMARY KEY, open_id TEXT NOT NULL UNIQUE, token_enc TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '',
    profile TEXT NOT NULL DEFAULT '{}', videos TEXT NOT NULL DEFAULT '[]', fetched_at INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`);
  const q = {
    get: db.prepare('SELECT * FROM tiktok_accounts WHERE user_id = ?'),
    byOpen: db.prepare('SELECT * FROM tiktok_accounts WHERE open_id = ?'),
    put: db.prepare(`INSERT INTO tiktok_accounts (user_id, open_id, token_enc, scopes, profile, fetched_at, error, updated_at) VALUES (@user_id, @open_id, @token_enc, @scopes, @profile, @now, '', @now)
      ON CONFLICT(user_id) DO UPDATE SET open_id = excluded.open_id, token_enc = excluded.token_enc, scopes = excluded.scopes, profile = excluded.profile, fetched_at = excluded.fetched_at, error = '', updated_at = excluded.updated_at`),
    tok: db.prepare('UPDATE tiktok_accounts SET token_enc = ?, updated_at = ? WHERE user_id = ?'),
    data: db.prepare('UPDATE tiktok_accounts SET profile = ?, videos = ?, fetched_at = ?, error = \'\' WHERE user_id = ?'),
    err: db.prepare('UPDATE tiktok_accounts SET error = ?, fetched_at = ? WHERE user_id = ?'),
    del: db.prepare('DELETE FROM tiktok_accounts WHERE user_id = ?'),
    delOpen: db.prepare('DELETE FROM tiktok_accounts WHERE open_id = ?'),
  };
  const pending = new Map(); const access = new Map(); const inflight = new Map();
  const redirectUri = (req) => env.redirectUri || `${H.baseUrl(req, cfg)}/settings/tiktok/callback`;
  const aad = (uid) => `u${uid}:tiktok`;
  async function token(form) {
    const r = await fetchImpl(`${api()}/v2/oauth/token/`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
      body: new URLSearchParams({ client_key: env.clientKey, client_secret: env.clientSecret, ...form }).toString(), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw Object.assign(new Error(`TikTok token error ${r.status}${j.error ? ' ' + String(j.error).slice(0, 40) : ''}`), { status: r.status, code: j.error });
    return j;
  }
  async function call(path, accessToken, opts = {}) {
    const r = await fetchImpl(`${api()}${path}`, { method: opts.body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${accessToken}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    const code = j && j.error && j.error.code;
    if (!r.ok || (code && code !== 'ok')) throw Object.assign(new Error(`TikTok API ${r.status} ${String(code || '').slice(0, 40)}`), { status: r.status, code });
    return j.data || {};
  }
  const me = async (t) => cleanUser((await call(`/v2/user/info/?fields=${USER_FIELDS}`, t)).user);
  const videos = async (t) => ((await call(`/v2/video/list/?fields=${VIDEO_FIELDS}`, t, { body: { max_count: 6 } })).videos || []).slice(0, 6).map(cleanVideo).filter((v) => v.id);
  const rec = (row) => { try { return JSON.parse(cr.decrypt(row.token_enc, aad(row.user_id))); } catch { return null; } };
  const enc = (uid, tok) => cr.encrypt(JSON.stringify({ refresh_token: tok.refresh_token || '' }), aad(uid));
  async function bearer(uid) {
    const a = access.get(uid); if (a && a.exp > Date.now() + 60e3) return a.token;
    const row = q.get.get(uid); const r = row && rec(row); if (!r || !r.refresh_token) throw new Error('TikTok not connected');
    const j = await token({ grant_type: 'refresh_token', refresh_token: r.refresh_token });
    if (j.refresh_token && j.refresh_token !== r.refresh_token) q.tok.run(enc(uid, j), Date.now(), uid);   // TikTok may rotate it
    access.set(uid, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 86400) * 1000 });
    return j.access_token;
  }
  async function refresh(uid) {
    if (inflight.has(uid)) return inflight.get(uid);
    const p = (async () => {
      try {
        const t = await bearer(uid); const p1 = await me(t); const vs = await videos(t).catch(() => null);
        const row = q.get.get(uid); q.data.run(JSON.stringify(p1), JSON.stringify(vs || JSON.parse(row ? row.videos : '[]')), Date.now(), uid);
      } catch (e) {
        if (e.code === 'invalid_grant' || e.status === 401) access.delete(uid);
        q.err.run(e.code === 'invalid_grant' ? 'TikTok access expired. Reconnect TikTok.' : 'Could not reach TikTok. Will retry.', Date.now(), uid);
        log.warn(`[user ${uid}] [tiktok] refresh failed: ${e.message}`);
      } finally { inflight.delete(uid); }
    })();
    inflight.set(uid, p); return p;
  }
  // Cached snapshot; kicks a background refresh when stale. Never throws.
  function state(uid) {
    if (!enabled()) return { state: 'keys_missing' };
    const row = q.get.get(uid); if (!row) return { state: 'not_connected' };
    if (Date.now() - row.fetched_at > STATS_TTL && !inflight.has(uid)) refresh(uid).catch(() => {});
    let profile = {}, vids = []; try { profile = JSON.parse(row.profile); vids = JSON.parse(row.videos); } catch { /* keep empty */ }
    return { state: row.error ? 'error' : 'connected', error: row.error, profile, videos: vids, fetchedAt: row.fetched_at, scopes: row.scopes };
  }
  const counts = (uid) => { const s = state(uid); return s.profile && s.profile.open_id ? { followers: s.profile.followers, likes: s.profile.likes, videos: s.profile.videos, username: s.profile.username } : null; };

  function start(req, res, entry) {
    const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
    while (pending.size >= 1000) pending.delete(pending.keys().next().value);
    const st = newToken(24); const { verifier, challenge } = pkce();
    pending.set(st, { ...entry, verifier, exp: now + TTL });
    const u = new URL(env.authUrl || AUTH);
    u.search = new URLSearchParams({ client_key: env.clientKey, response_type: 'code', scope: SCOPES.join(','), redirect_uri: redirectUri(req), state: st, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    H.redirect(res, u.toString());
  }
  const back = (res, m) => H.redirect(res, '/settings?m=' + encodeURIComponent(m) + '#tiktok', 303);
  const sigOk = (req, raw) => {   // Tiktok-Signature: t=<unix>,s=<hex hmac-sha256(secret, `${t}.${body}`)>
    const h = String(req.headers['tiktok-signature'] || ''); const m = /t=(\d{1,12}),s=([0-9a-f]{64})/.exec(h); if (!m || !env.clientSecret) return false;
    if (Math.abs(Date.now() / 1000 - Number(m[1])) > 600) return false;
    const want = crypto.createHmac('sha256', env.clientSecret).update(`${m[1]}.${raw.toString('utf8')}`).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
  };
  ctx.addRoutes({
    async 'POST /settings/tiktok/connect'(req, res) {   // also GET (app.js START_ROUTES)
      const u = auth.currentUser(req); if (!u) return H.redirect(res, '/login');
      if (req.method === 'POST') { const f = await H.readForm(req); if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, require('./views').errorPage(403, 'Your session expired. Reload the page and try again.', u)); }
      if (!enabled()) return back(res, 'Connect TikTok is not set up on this server yet (TikTok keys missing).');
      start(req, res, { uid: u.id, sid: auth.currentSession(req).id });
    },
    async 'GET /settings/tiktok/callback'(req, res) {
      const st = req.query.get('state') || ''; const entry = pending.get(st); if (entry) pending.delete(st);
      const u = auth.currentUser(req); if (!u) return H.redirect(res, '/login');
      if (!entry || entry.exp < Date.now()) return back(res, 'TikTok sign-in expired. Click "Connect TikTok" again.');
      if (u.id !== entry.uid || auth.currentSession(req).id !== entry.sid) return back(res, 'TikTok sign-in did not start from this session. Try again.');
      const code = req.query.get('code') || '';
      if (req.query.get('error') || !code || code.length > 2048) return back(res, req.query.get('error') ? `TikTok sign-in was cancelled (${String(req.query.get('error')).slice(0, 40)}).` : 'TikTok did not return an authorization code.');
      let tok, p;
      try { tok = await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(req), code_verifier: entry.verifier }); p = await me(tok.access_token); }
      catch (e) { log.warn(`[user ${u.id}] [tiktok] connect failed: ${e.message}`); return back(res, 'Connecting TikTok failed. Try again.'); }
      const openId = p.open_id || String(tok.open_id || ''); if (!openId) return back(res, 'TikTok did not return an account id. Try again.');
      const other = q.byOpen.get(openId); if (other && other.user_id !== u.id) return back(res, 'That TikTok account is already connected to another account here.');
      q.put.run({ user_id: u.id, open_id: openId, token_enc: enc(u.id, tok), scopes: String(tok.scope || SCOPES.join(',')).slice(0, 300), profile: JSON.stringify({ ...p, open_id: openId }), now: Date.now() });
      access.set(u.id, { token: tok.access_token, exp: Date.now() + (Number(tok.expires_in) || 86400) * 1000 });
      videos(tok.access_token).then((vs) => q.data.run(JSON.stringify({ ...p, open_id: openId }), JSON.stringify(vs), Date.now(), u.id)).catch(() => {});
      log.info(`[user ${u.id}] [tiktok] connected @${p.username}`);
      H.redirect(res, '/settings?saved=tiktok_connected#tiktok', 303);
    },
    async 'POST /settings/tiktok/refresh'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (q.get.get(p.u.id)) await refresh(p.u.id);
      H.redirect(res, '/settings#tiktok', 303);
    },
    async 'POST /settings/tiktok/disconnect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const t = access.get(p.u.id);
      if (t && enabled()) fetchImpl(`${api()}/v2/oauth/revoke/`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_key: env.clientKey, client_secret: env.clientSecret, token: t.token }).toString(), signal: AbortSignal.timeout(8000) }).catch(() => {});
      q.del.run(p.u.id); access.delete(p.u.id);
      H.redirect(res, '/settings?saved=tiktok_removed#tiktok', 303);
    },
    async 'POST /webhook/tiktok'(req, res) {   // authorization.removed: user revoked us inside TikTok
      let raw; try { raw = await H.readRaw(req, 64 * 1024); } catch { return H.json(res, 413, { error: 'too large' }); }
      if (!sigOk(req, raw)) return H.json(res, 401, { error: 'bad signature' });
      H.json(res, 200, { ok: true });
      let j; try { j = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (j && j.event === 'authorization.removed' && j.user_openid) { const row = q.byOpen.get(String(j.user_openid)); if (row) { access.delete(row.user_id); q.delOpen.run(String(j.user_openid)); log.info(`[user ${row.user_id}] [tiktok] authorization removed in TikTok`); } }
    },
  });

  const n = (v) => Number(v || 0).toLocaleString('en-US');
  const c = (v) => { v = Number(v || 0); return v < 1e5 ? n(v) : v < 1e6 ? (v / 1e3).toFixed(v < 1e6 ? 0 : 1) + 'K' : (v / 1e6).toFixed(v < 1e7 ? 2 : 1).replace(/\.?0+$/, '') + 'M'; };
  const NOTE = '<p class="muted small tt-note">TikTok has no official LIVE chat, gift or viewer API, so TikTok LIVE chat and gifts can\'t show here yet.</p>';
  function card(uid, csrf, esc) {
    const s = state(uid); const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
    const head = (pill) => `<header class="acct-head"><span class="pi pi-tiktok"></span><h3>TikTok</h3>${pill}</header>`;
    if (s.state === 'keys_missing') return `<article class="card acct" id="tiktok" data-platform="tiktok" data-tt-state="keys_missing">${head('<span class="pill soon">Link only</span>')}
<p class="muted small">Add your TikTok link under <a href="/settings/profile">Profile</a> to show it on your tip page.</p>${NOTE}</article>`;
    if (s.state === 'not_connected') return `<article class="card acct" id="tiktok" data-platform="tiktok" data-tt-state="not_connected">${head('')}
<p><b>Connect TikTok to show your followers, likes and latest videos.</b></p>
<div class="row-btns"><form method="post" action="/settings/tiktok/connect" class="inline">${h}<button type="submit" class="btn-tiktok"><span class="pi pi-tiktok"></span><span>Connect TikTok</span></button></form></div>${NOTE}</article>`;
    const p = s.profile || {};
    const who = `<div class="x-who">${p.avatar ? `<img class="x-avatar" src="${esc(p.avatar)}" alt="" width="40" height="40" referrerpolicy="no-referrer">` : `<span class="avatar x-avatar" aria-hidden="true">${esc(String(p.username || 'T').slice(0, 1).toUpperCase())}</span>`}<div><b>${esc(p.display || p.username)}${p.verified ? ' <span class="tt-check" title="Verified">&#10003;</span>' : ''}</b><span class="muted small">${p.link ? `<a href="${esc(p.link)}" rel="noopener" target="_blank">@${esc(p.username)}</a>` : '@' + esc(p.username)}</span></div></div>`;
    const stats = `<dl class="tt-stats"><div><dt>Followers</dt><dd data-tt="followers"><span title="${n(p.followers)}">${c(p.followers)}</span></dd></div><div><dt>Likes</dt><dd data-tt="likes"><span title="${n(p.likes)}">${c(p.likes)}</span></dd></div><div><dt>Videos</dt><dd data-tt="videos"><span title="${n(p.videos)}">${c(p.videos)}</span></dd></div><div><dt>Following</dt><dd><span title="${n(p.following)}">${c(p.following)}</span></dd></div></dl>`;
    const vids = (s.videos || []).length ? `<ul class="tt-videos">${s.videos.map((v) => `<li><a href="${esc(v.url || p.link || '#')}" rel="noopener" target="_blank">${v.cover ? `<img src="${esc(v.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span class="tt-nocover"></span>'}<span class="tt-v">&#9654; ${c(v.views)}</span></a></li>`).join('')}</ul>` : '';
    return `<article class="card acct" id="tiktok" data-platform="tiktok" data-tt-state="${esc(s.state)}">${head(s.state === 'error' ? '<span class="pill err">Needs attention</span>' : '<span class="pill ok">Connected</span>')}
${who}${s.error ? `<p class="x-state warn"><b>${esc(s.error)}</b></p>` : ''}${stats}${vids}
<div class="row-btns"><form method="post" action="/settings/tiktok/refresh" class="inline">${h}<button type="submit" class="secondary small">Refresh</button></form><form method="post" action="/settings/tiktok/connect" class="inline">${h}<button type="submit" class="secondary small">Reconnect</button></form><form method="post" action="/settings/tiktok/disconnect" class="inline" data-confirm="Disconnect TikTok? Your TikTok stats stop showing.">${h}<button type="submit" class="ghost small danger-text">Disconnect</button></form></div>${NOTE}</article>`;
  }
  return { enabled, state, counts, refresh, card, SCOPES };
}
module.exports = { createTikTokAuth, cleanUser, SCOPES };
