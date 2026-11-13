'use strict';
// X (Twitter): "Sign in / Sign up with X" + "Connect X" for streamers + X live chat in the combined chat.
//  - OAuth 2.0 Authorization Code + PKCE, confidential client (X_CLIENT_ID / X_CLIENT_SECRET), offline.access refresh.
//  - ONE callback for both flows: <PUBLIC_URL>/settings/x/callback, routed by the server-side state entry.
//  - Live chat: X Activity API `broadcast.chat` events POSTed to <PUBLIC_URL>/webhook/x (CRC + signature use the
//    OAuth 2.0 client secret). Needs the app to be approved for the Livestream API; until then the subscription
//    is refused and the UI says "Waiting on X approval".
//  - Webhook id: X_WEBHOOK_ID, or found/registered automatically with the app-only X_BEARER_TOKEN.
//  - Accounts are matched ONLY by the X numeric user id (never by email). Tokens are stored encrypted.
const crypto = require('crypto');
const H = require('./http');
const { newToken, sha256hex, safeEqual } = require('./crypto');
const AUTH = 'https://x.com/i/oauth2/authorize', API = 'https://api.x.com';
const LOGIN_SCOPES = ['tweet.read', 'users.read', 'offline.access'];
const CONNECT_SCOPES = ['tweet.read', 'users.read', 'follows.read', 'broadcast.read', 'broadcast.write', 'offline.access'];
const TTL = 10 * 60e3;
const pkce = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };
const hmac = (secret, data) => 'sha256=' + crypto.createHmac('sha256', secret).update(data).digest('base64');

function createXAuth(ctx) {
  const { store, cr, auth, log, cfg } = ctx; const db = store.db;
  const env = cfg.xOAuth || {};
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const api = () => env.apiBase || API;
  const enabled = () => !!(env.clientId && env.clientSecret);
  db.exec(`CREATE TABLE IF NOT EXISTS x_accounts (user_id INTEGER PRIMARY KEY, x_user_id TEXT NOT NULL UNIQUE, username TEXT NOT NULL DEFAULT '',
    token_enc TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', sub_state TEXT NOT NULL DEFAULT '', sub_error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`);
  const q = {
    get: db.prepare('SELECT * FROM x_accounts WHERE user_id = ?'),
    byX: db.prepare('SELECT * FROM x_accounts WHERE x_user_id = ?'),
    put: db.prepare(`INSERT INTO x_accounts (user_id, x_user_id, username, token_enc, scopes, sub_state, sub_error, updated_at) VALUES (@user_id, @x_user_id, @username, @token_enc, @scopes, '', '', @now)
      ON CONFLICT(user_id) DO UPDATE SET x_user_id = excluded.x_user_id, username = excluded.username, token_enc = excluded.token_enc, scopes = excluded.scopes, updated_at = excluded.updated_at`),
    tok: db.prepare('UPDATE x_accounts SET token_enc = ?, updated_at = ? WHERE user_id = ?'),
    sub: db.prepare('UPDATE x_accounts SET sub_state = ?, sub_error = ?, updated_at = ? WHERE user_id = ?'),
    waiting: db.prepare("SELECT user_id FROM x_accounts WHERE sub_state = 'waiting_live'"),
    del: db.prepare('DELETE FROM x_accounts WHERE user_id = ?'),
    all: db.prepare('SELECT user_id, x_user_id, scopes FROM x_accounts'),
  };
  try { db.exec("ALTER TABLE x_accounts ADD COLUMN avatar TEXT NOT NULL DEFAULT ''"); } catch { /* exists */ }
  const setAvatar = db.prepare('UPDATE x_accounts SET avatar = ? WHERE user_id = ?');
  const pending = new Map();
  const access = new Map();   // uid -> { token, exp }
  const flights = new Map();   // one refresh per user; a second call with the same refresh token makes X revoke the new one
  const basic = () => 'Basic ' + Buffer.from(`${encodeURIComponent(env.clientId)}:${encodeURIComponent(env.clientSecret)}`).toString('base64');
  const redirectUri = (req) => `${H.baseUrl(req, cfg)}/settings/x/callback`;
  async function token(form) {
    const r = await fetchImpl(`${api()}/2/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basic() }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw Object.assign(new Error(`X token error ${r.status}${j.error ? ' ' + String(j.error).slice(0, 40) : ''}`), { status: r.status });
    return j;
  }
  async function me(accessToken) {
    const r = await fetchImpl(`${api()}/2/users/me?user.fields=profile_image_url`, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.data || !/^\d{1,25}$/.test(String(j.data.id))) throw new Error(`X profile error ${r.status}`);
    const img = String(j.data.profile_image_url || ''); return { id: String(j.data.id), username: String(j.data.username || '').slice(0, 40), name: String(j.data.name || '').slice(0, 60), avatar: /^https:\/\/pbs\.twimg\.com\/[\w./-]{1,200}$/.test(img) ? img : '' };
  }
  const recOf = (row) => { try { return JSON.parse(cr.decrypt(row.token_enc, `u${row.user_id}:x`)); } catch { return null; } };
  function save(uid, x, tok, scopes) {
    const exp = Date.now() + (Number(tok.expires_in) || 7200) * 1000 - 5 * 60e3;
    q.put.run({ user_id: uid, x_user_id: x.id, username: x.username, token_enc: cr.encrypt(JSON.stringify({ refresh_token: tok.refresh_token || '', expires_at: exp }), `u${uid}:x`), scopes: String(tok.scope || scopes.join(' ')).slice(0, 300), now: Date.now() });
    setAvatar.run(x.avatar || '', uid);
    access.set(uid, { token: tok.access_token, exp });
  }
  async function refreshNow(uid) {
    const row = q.get.get(uid); const rec = row && recOf(row); if (!rec) return null;
    if (rec.broker && rec.broker.device_id) {
      const origin = String(rec.broker.origin || '').replace(/\/+$/, '');
      const r = await fetchImpl(origin + '/auth/desktop/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ platform: 'x', device_id: rec.broker.device_id, device_secret: rec.broker.device_secret }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (j.needs_reauth === true) { q.sub.run('needs_reconnect', 'Reconnect X. The login expired.', Date.now(), uid); access.delete(uid); }
        throw Object.assign(new Error(j.error || 'X refresh failed'), { status: r.status, needs_reauth: j.needs_reauth === true });
      }
      const exp = Date.now() + (Number(j.expires_in) || 7200) * 1000 - 5 * 60e3;
      q.tok.run(cr.encrypt(JSON.stringify({ refresh_token: '', expires_at: exp, broker: rec.broker }), `u${uid}:x`), Date.now(), uid);
      access.set(uid, { token: j.access_token, exp });
      if (row.sub_state === 'needs_reconnect') q.sub.run('connected', '', Date.now(), uid);
      return j.access_token;
    }
    if (!rec.refresh_token) return null;
    const used = rec.refresh_token;
    try {
      const j = await token({ grant_type: 'refresh_token', refresh_token: used, client_id: env.clientId });
      const exp = Date.now() + (Number(j.expires_in) || 7200) * 1000 - 5 * 60e3;
      q.tok.run(cr.encrypt(JSON.stringify({ refresh_token: j.refresh_token || used, expires_at: exp }), `u${uid}:x`), Date.now(), uid);
      access.set(uid, { token: j.access_token, exp });
      if (row.sub_state === 'needs_reconnect') q.sub.run('connected', '', Date.now(), uid);
      return j.access_token;
    } catch (e) {
      if (e.status === 400 || e.status === 401) {
        const again = recOf(q.get.get(uid));
        const cached = access.get(uid);
        if (again && again.refresh_token && again.refresh_token !== used && cached && cached.exp > Date.now()) return cached.token;
        q.sub.run('needs_reconnect', 'Reconnect X. The login expired.', Date.now(), uid);
        access.delete(uid);
      }
      throw e;
    }
  }
  async function bearer(uid) {
    const a = access.get(uid); if (a && a.exp > Date.now() + 5 * 60e3) return a.token;
    if (flights.has(uid)) return flights.get(uid);
    const job = refreshNow(uid).finally(() => flights.delete(uid));
    flights.set(uid, job);
    return job;
  }
  function expiry(uid) {
    const a = access.get(uid); if (a) return a.exp;
    const rec = recOf(q.get.get(uid) || {}); return rec && rec.expires_at || 0;
  }

  // ---- webhook id: env, else find/register with the app-only bearer
  let webhookId = env.webhookId || '';
  async function ensureWebhook(base) {
    if (webhookId) return webhookId;
    if (!env.bearer) return '';
    const url = `${base}/webhook/x`; const h = { Authorization: `Bearer ${env.bearer}`, 'Content-Type': 'application/json' };
    try {
      const l = await (await fetchImpl(`${api()}/2/webhooks`, { headers: h, signal: AbortSignal.timeout(10000) })).json().catch(() => ({}));
      const hit = (l.data || []).find((w) => w.url === url); if (hit) return (webhookId = String(hit.id));
      const r = await fetchImpl(`${api()}/2/webhooks`, { method: 'POST', headers: h, body: JSON.stringify({ url }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({})); if (r.ok && j.data && j.data.id) return (webhookId = String(j.data.id));
      log.warn(`[x] webhook registration failed: ${r.status}`);
    } catch (e) { log.warn(`[x] webhook lookup failed: ${e.message}`); }
    return '';
  }
  // subscribe broadcast.chat (+ .remove) for this streamer. Sets sub_state: subscribed | waiting_approval | webhook_missing | error
  const lastBase = new Map(); const lifecycle = new Set();
  async function retryWaiting() {
    for (const { user_id: uid } of q.waiting.all()) {
      const base = lastBase.get(uid) || cfg.publicUrl || '';
      try { const s = await subscribe(uid, base); if (s === 'subscribed') log.info(`[user ${uid}] [x] live chat subscribed on retry`); } catch (e) { log.warn(`[x] retry failed: ${e.message}`); }
    }
  }
  const retryMs = Number(env.retryMs) || 120000;
  const retryTimer = setInterval(() => { retryWaiting().catch(() => {}); }, retryMs); if (retryTimer.unref) retryTimer.unref();
  const keepAlive = setInterval(() => {
    for (const row of q.all.all()) {
      const exp = expiry(row.user_id);
      if (!exp || exp < Date.now() + 5 * 60e3) bearer(row.user_id).catch(() => {});
    }
  }, 60e3); if (keepAlive.unref) keepAlive.unref();
  async function subscribe(uid, base) {
    const row = q.get.get(uid); if (!row) return 'not_connected';
    if (base) lastBase.set(uid, base);
    const set = (s, e = '') => { q.sub.run(s, String(e).slice(0, 200), Date.now(), uid); return s; };
    if (!String(row.scopes).includes('broadcast.read')) return set('needs_scope', 'Reconnect X to allow live chat.');
    const wid = await ensureWebhook(base); if (!wid) return set('webhook_missing', 'The server has no X webhook yet (X_WEBHOOK_ID or X_BEARER_TOKEN).');
    let tok; try { tok = await bearer(uid); } catch (e) { return set('error', e.message); }
    // best effort, once per process: broadcast.start/end so going live is noticed instantly (the poller covers it otherwise)
    if (!lifecycle.has(uid)) { lifecycle.add(uid); for (const ev of ['broadcast.start', 'broadcast.end']) await fetchImpl(`${api()}/2/activity/subscriptions`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ event_type: ev, filter: { user_id: row.x_user_id }, webhook_id: wid, tag: `obst-u${uid}` }), signal: AbortSignal.timeout(15000) }).catch(() => null); }
    for (const ev of ['broadcast.chat', 'broadcast.chat.remove']) {
      const r = await fetchImpl(`${api()}/2/activity/subscriptions`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_type: ev, filter: { user_id: row.x_user_id }, webhook_id: wid, tag: `obst-u${uid}` }), signal: AbortSignal.timeout(15000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ title: e.message }) }));
      if (r.ok || r.status === 409) continue;   // 409: already subscribed
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 || r.status === 403) return set('waiting_approval', String(j.detail || j.title || 'X has not approved this app for the Livestream API yet.'));
      const why = String((j.errors && j.errors[0] && (j.errors[0].message || j.errors[0].detail)) || j.detail || j.title || '').replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]').slice(0, 150);
      if (r.status === 400 && /already|duplicate|exists/i.test(why)) continue;   // X may return 400 (not 409) for an existing subscription
      log.warn(`[x] subscription ${ev} failed: ${r.status} ${why}`);
      // X has been seen to reject the subscription with 400 until the streamer is live; show a neutral state and retry on a timer
      if (r.status === 400) return set('waiting_live', `X subscription error 400${why ? ': ' + why : ''}`);
      return set('error', `X subscription error ${r.status}${why ? ': ' + why : ''}`);
    }
    return set('subscribed');
  }
  // what the UI shows
  function state(uid) {
    const row = q.get.get(uid);
    if (!row && !enabled()) return { state: 'keys_missing', label: 'X keys are not set on this server yet.' };
    if (!row) return { state: 'not_connected', label: 'Not connected' };
    const s = row.sub_state || 'connected';
    const label = { subscribed: 'Live chat on: X chat shows in your combined chat when you go live.', waiting_approval: 'Livestream access requested \u2014 waiting on X. Live chat turns on automatically once X approves (use Retry if it does not).', webhook_missing: 'Connected. Live chat needs the X webhook set up on the server.', needs_scope: 'Reconnect X to allow live chat.', waiting_live: 'Chat connects automatically when you go live on X.', needs_reconnect: 'Reconnect X. The login expired.', error: 'Connected, but live chat setup failed. Try Retry.', connected: 'Connected.' }[s] || 'Connected.';
    return { state: s, label, username: row.username, avatar: row.avatar || '', error: row.sub_error || '' };
  }

  // ---- webhook: CRC + signed events
  const sigOk = (req, raw) => {
    const h2 = String(req.headers['x-twitter-webhooks-signature-oauth2'] || ''), h1 = String(req.headers['x-twitter-webhooks-signature'] || '');
    if (h2 && env.clientSecret) return safeEqual(h2, hmac(env.clientSecret, raw));
    if (h1 && env.consumerSecret) return safeEqual(h1, hmac(env.consumerSecret, raw));
    return false;
  };
  function handleEvent(d) {
    const ownerX = d && d.filter && String(d.filter.user_id || ''); if (!ownerX) return;
    const row = q.byX.get(ownerX); if (!row || !ctx.chat) return;
    const p = d.payload || {};
    if (p.broadcast_id && ctx.xLive && ctx.xLive.noteBroadcast) ctx.xLive.noteBroadcast(row.user_id, p.broadcast_id);
    if (d.event_type === 'broadcast.start' || d.event_type === 'broadcast.end') { if (ctx.xLive) ctx.xLive.poke(row.user_id); return; }
    if (d.event_type === 'broadcast.chat.remove') { if (p.message_id) ctx.chat.removeMessage(row.user_id, `x-${p.message_id}`); return; }
    if (d.event_type !== 'broadcast.chat') return;
    const a = (p.author && p.author.data) || {};
    const badges = []; if (String(a.id) === ownerX) badges.push({ type: 'broadcaster', text: 'Host' }); if (p.is_moderator) badges.push({ type: 'moderator', text: 'Mod' }); if (p.is_subscriber) badges.push({ type: 'subscriber', text: 'Subscriber' });
    ctx.chat.ingest(row.user_id, { platform: 'x', id: p.message_id ? `x-${p.message_id}` : undefined, user: String(a.username || 'x_user'), displayName: String(a.name || a.username || ''), userId: a.id, text: String(p.message || ''), badges });
  }

  // ---- sign in / sign up with X (logged-out) and connect (logged-in owner)
  const nonceCookie = (req) => (auth.secureFor(req) ? '__Host-xl' : 'xl');
  function start(req, res, entry, scopes) {
    const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
    while (pending.size >= 1000) pending.delete(pending.keys().next().value);
    const state = newToken(24); const { verifier, challenge } = pkce();
    pending.set(state, { ...entry, verifier, scopes, exp: now + TTL });
    const u = new URL(env.authUrl || AUTH);
    u.search = new URLSearchParams({ response_type: 'code', client_id: env.clientId, redirect_uri: redirectUri(req), scope: scopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    H.redirect(res, u.toString());
  }
  const authFail = (req, res, intent, status, error) => H.html(res, status, require('./views').authPage({ mode: intent === 'signup' && cfg.signupEnabled ? 'signup' : 'login', csrf: auth.csrfToken(req, res), error, signupEnabled: cfg.signupEnabled, kickLogin: !!(ctx.chat && ctx.chat.cfg.kick.enabled), xLogin: enabled() }), H.csp({ form: ['https://x.com', 'https://id.kick.com', ...(ctx.socialLogin ? ctx.socialLogin.formOrigins() : [])] }));
  function usernameFrom(name) {
    let b = String(name || '').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[_-]+/, '').slice(0, 28); if (b.length < 3) b = ('x_' + b + '_user').slice(0, 28);
    if (!store.getUserByUsername(b)) return b;
    for (let i = 2; i < 1000; i++) { const c = `${b}-${i}`; if (!store.getUserByUsername(c)) return c; }
    return `${b.slice(0, 20)}-${newToken(4).replace(/[^A-Za-z0-9]/g, 'x').slice(0, 6)}`;
  }
  async function loginCallback(req, res, entry, code) {
    const fail = (s, m) => authFail(req, res, entry.intent, s, m);
    const nonce = H.parseCookies(req)[nonceCookie(req)] || '';
    H.addCookie(res, H.cookieString(nonceCookie(req), '', { maxAge: 0, secure: auth.secureFor(req) }));
    if (!nonce || !safeEqual(sha256hex(nonce), entry.nonceHash)) return fail(400, 'X sign-in expired or did not start in this browser. Try again.');
    if (auth.currentUser(req)) return H.redirect(res, '/dashboard');
    let tok, x;
    try { tok = await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(req), code_verifier: entry.verifier, client_id: env.clientId }); x = await me(tok.access_token); }
    catch (e) { log.warn(`[x] sign-in failed: ${e.message}`); return fail(502, 'X sign-in failed. Try again.'); }
    const linked = q.byX.get(x.id); let user = linked && store.getUser(linked.user_id);
    if (user) { const sc = String(linked.scopes || '').split(' ').filter(Boolean); save(user.id, x, { ...tok, scope: [...new Set([...sc, ...String(tok.scope || LOGIN_SCOPES.join(' ')).split(' ')])].join(' ') }, entry.scopes); }
    else {
      if (!cfg.signupEnabled) return fail(403, 'No account here is linked to that X account, and sign-up is disabled. Log in with your password and connect X in Settings.');
      if (!ctx.limits.signup.hit('ip:' + H.clientIp(req, cfg.trustProxy), 10, 3600e3).ok) return fail(429, 'Too many attempts. Try again later.');
      const c = store.createUser({ username: usernameFrom(x.username), email: `x-${x.id}-${newToken(4).replace(/[^A-Za-z0-9]/g, 'x')}@x-login.invalid`, passwordHash: '', maxUsers: cfg.maxUsers });
      if (!c.user) return fail(c.error === 'user_limit' ? 503 : 500, c.error === 'user_limit' ? 'This server has reached its user limit.' : 'Could not create the account. Try again.');
      user = c.user; save(user.id, x, tok, entry.scopes); log.info(`[auth] new account id=${user.id} via X`);
    }
    auth.endSession(req, res); auth.startSession(req, res, user.id);
    let next = null; try { next = ctx.growth ? ctx.growth.afterAuth(req, res, user, !linked) : null; } catch { /* ignore */ }
    H.redirect(res, next || (linked ? '/dashboard' : '/dashboard?welcome=x'));
  }
  ctx.addRoutes({
    async 'POST /auth/x/login'(req, res) {
      if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) return H.html(res, 415, require('./views').errorPage(415, 'Unsupported content type.'));
      const f = await H.readForm(req);
      if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, require('./views').errorPage(403, 'Your session expired. Go back, reload the page and try again.'));
      if (auth.currentUser(req)) return H.redirect(res, '/dashboard');
      const intent = f.intent === 'signup' ? 'signup' : 'login';
      if (!enabled()) return authFail(req, res, intent, 400, "Sign in with X isn't set up on this server yet.");
      if (!ctx.limits.login.hit('x-ip:' + H.clientIp(req, cfg.trustProxy), 30, 600e3).ok) return authFail(req, res, intent, 429, 'Too many attempts. Try again later.');
      const nonce = newToken(24);
      H.addCookie(res, H.cookieString(nonceCookie(req), nonce, { maxAge: TTL / 1000, secure: auth.secureFor(req) }));
      start(req, res, { mode: 'login', intent, nonceHash: sha256hex(nonce) }, LOGIN_SCOPES);
    },
    async 'POST /settings/x/connect'(req, res) {   // also GET (app.js START_ROUTES)
      const u = auth.currentUser(req); if (!u) return H.redirect(res, '/login');
      if (req.method === 'POST') { const f = await H.readForm(req); if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, require('./views').errorPage(403, 'Your session expired. Reload the page and try again.', u)); }
      if (!enabled()) return H.redirect(res, '/settings?m=' + encodeURIComponent('Connect X is not set up on this server yet (X keys missing).') + '#x', 303);
      start(req, res, { mode: 'connect', uid: u.id, sid: auth.currentSession(req).id }, CONNECT_SCOPES);
    },
    async 'GET /settings/x/callback'(req, res) {
      const st = req.query.get('state') || '';
      const desk = ctx.desktopBroker && ctx.desktopBroker.handoff(st);
      if (desk && desk.platform === 'x') {
        try { return H.redirect(res, await ctx.desktopBroker.finish(desk, req.query.get('code') || '')); }
        catch (e) { return H.html(res, e.status || 502, e.message); }
      }
      const entry = pending.get(st); if (entry) pending.delete(st);
      if (!entry || entry.exp < Date.now()) {
        if (auth.currentUser(req)) return H.redirect(res, '/settings?m=' + encodeURIComponent('X sign-in expired. Click "Connect X" again.') + '#x', 303);
        return authFail(req, res, 'login', 400, 'X sign-in expired. Try again.');
      }
      const code = req.query.get('code') || '';
      if (req.query.get('error') || !code || code.length > 2048) {
        const why = req.query.get('error') ? `X sign-in was cancelled (${String(req.query.get('error')).slice(0, 40)}).` : 'X did not return an authorization code.';
        return entry.mode === 'login' ? authFail(req, res, entry.intent, 400, why) : H.redirect(res, '/settings?m=' + encodeURIComponent(why) + '#x', 303);
      }
      if (entry.mode === 'login') return loginCallback(req, res, entry, code);
      const u = auth.currentUser(req);
      if (!u || u.id !== entry.uid || auth.currentSession(req).id !== entry.sid) return H.redirect(res, '/settings?m=' + encodeURIComponent('X sign-in did not start from this session. Try again.') + '#x', 303);
      let tok, x;
      try { tok = await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(req), code_verifier: entry.verifier, client_id: env.clientId }); x = await me(tok.access_token); }
      catch (e) { log.warn(`[user ${u.id}] [x] connect failed: ${e.message}`); return H.redirect(res, '/settings?m=' + encodeURIComponent('Connecting X failed. Try again.') + '#x', 303); }
      const other = q.byX.get(x.id); if (other && other.user_id !== u.id) return H.redirect(res, '/settings?m=' + encodeURIComponent('That X account is already connected to another account here.') + '#x', 303);
      save(u.id, x, tok, entry.scopes);
      const s = await subscribe(u.id, H.baseUrl(req, cfg)).catch(() => 'error');
      log.info(`[user ${u.id}] [x] connected @${x.username} (live chat: ${s})`);
      H.redirect(res, '/settings?saved=x_connected#x', 303);
    },
    async 'POST /settings/x/retry'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      await subscribe(p.u.id, H.baseUrl(req, cfg)).catch(() => {});
      H.redirect(res, '/settings#x', 303);
    },
    async 'POST /settings/x/disconnect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (!p.u.password_hash && !(ctx.chat && ctx.chat.chatStore.getKick(p.u.id))) return H.redirect(res, '/settings?m=' + encodeURIComponent('Set a password first: you sign in with X, so disconnecting it would lock you out.') + '#x', 303);
      q.del.run(p.u.id); access.delete(p.u.id);
      H.redirect(res, '/settings?saved=x_removed#x', 303);
    },
    'GET /webhook/x'(req, res) {   // CRC
      const t = req.query.get('crc_token') || '';
      if (!env.clientSecret && !env.consumerSecret) return H.json(res, 503, { error: 'X webhook not configured' });
      if (!t || t.length > 200) return H.json(res, 400, { error: 'missing crc_token' });
      H.json(res, 200, { response_token: hmac(env.clientSecret || env.consumerSecret, t) });
    },
    async 'POST /webhook/x'(req, res) {
      let raw; try { raw = await H.readRaw(req, 256 * 1024); } catch { return H.json(res, 413, { error: 'too large' }); }
      if (!sigOk(req, raw)) return H.json(res, 401, { error: 'bad signature' });
      H.json(res, 200, { ok: true });
      let j; try { j = JSON.parse(raw.toString('utf8')); } catch { return; }
      for (const d of [].concat(j && j.data ? j.data : [])) { try { handleEvent(d); } catch (e) { log.warn(`[x] event failed: ${e.message}`); } }
    },
  });
  function card(uid, csrf, esc, { fallback = '' } = {}) {
    const s = state(uid); const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
    const tone = { subscribed: 'ok', waiting_approval: 'warn', keys_missing: 'warn', webhook_missing: 'warn', needs_scope: 'warn', needs_reconnect: 'err', error: 'err' }[s.state] || '';
    const connected = !['keys_missing', 'not_connected'].includes(s.state);
    const local = !!(ctx.cfg && ctx.cfg.local);
    const connectBtn = local
      ? '<button type="button" class="btn btn-x x-connect" data-desktop-connect="x"><span>Connect X</span></button>'
      : '<a class="btn btn-x x-connect" href="/settings/x/connect"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M18.9 2H22l-7.6 8.7L23 22h-6.8l-5.3-6.9L4.8 22H1.7l8.1-9.3L1 2h7l4.8 6.3L18.9 2Zm-1.2 18h1.9L6.4 3.9H4.4L17.7 20Z"/></svg><span>Connect X</span></a>';
    const reconnectBtn = local
      ? '<button type="button" class="btn secondary small" data-desktop-connect="x">Reconnect</button>'
      : '<a class="btn secondary small" href="/settings/x/connect">Reconnect</a>';
    const who = connected ? `<div class="x-who">${s.avatar ? `<img class="x-avatar" src="${esc(s.avatar)}" alt="" width="40" height="40">` : `<span class="avatar x-avatar" aria-hidden="true">${esc(String(s.username || 'X').slice(0, 1).toUpperCase())}</span>`}<div><b>@${esc(s.username)}</b><span class="muted small">Connected with X</span></div></div>` : '';
    const btns = s.state === 'keys_missing' ? ''
      : s.state === 'not_connected' ? connectBtn
      : `${s.state !== 'subscribed' ? `<form method="post" action="/settings/x/retry" class="inline">${h}<button type="submit" class="secondary small">Retry live chat</button></form>` : ''}<button type="button" class="btn secondary small refresh-conn" data-refresh-connection="x">Refresh connection</button> <span class="fine" data-connection-status="x"></span> ${reconnectBtn}<form method="post" action="/settings/x/disconnect" class="inline" data-confirm="Disconnect X? X chat stops showing in your combined chat.">${h}<button type="submit" class="ghost small danger-text">Disconnect</button></form>`;
    return `<article class="card acct" id="x" data-platform="x">
<header class="acct-head"><span class="pi pi-x"></span><h3>X</h3>${s.state === 'subscribed' ? '<span class="pill ok">Live chat on</span>' : s.state === 'needs_reconnect' ? '<span class="pill bad">Reconnect X</span>' : s.state === 'waiting_live' ? '<span class="pill">Ready when live</span>' : connected ? '<span class="pill soon">Waiting on X</span>' : ''}</header>
${who}<p class="x-state ${tone}" data-x-state="${esc(s.state)}"><b>${esc(s.state === 'not_connected' ? 'Connect your X account to bring X live chat into your combined chat.' : s.label)}</b>${s.error && !['subscribed', 'waiting_approval'].includes(s.state) ? `<br><small class="muted">${esc(s.error)}</small>` : ''}</p>
<div class="row-btns">${btns}</div>${connected && ctx.xLive ? ctx.xLive.panel(uid, csrf, esc) : ''}${fallback}</article>`;
  }
  function desktopExport(uid) {
    const row = q.get.get(uid); const rec = row && recOf(row);
    if (!row || !rec || !rec.refresh_token) return null;
    const cached = access.get(uid);
    const left = rec.expires_at ? Math.max(60, Math.round((rec.expires_at - Date.now()) / 1000)) : 7200;
    return { id: String(row.x_user_id), login: row.username || '', refresh_token: rec.refresh_token, access_token: cached && cached.token || '', expires_in: left, scope: row.scopes || '' };
  }
  function storeConnection(uid, spec) {
    const exp = Date.now() + (Number(spec.expires_in) || 7200) * 1000 - 5 * 60e3;
    q.put.run({ user_id: uid, x_user_id: String(spec.id), username: String(spec.login || '').slice(0, 40), token_enc: cr.encrypt(JSON.stringify({ refresh_token: spec.refresh_token || '', expires_at: exp }), `u${uid}:x`), scopes: String(spec.scope || '').slice(0, 300), now: Date.now() });
    if (spec.access_token) access.set(uid, { token: spec.access_token, exp });
  }
  function importDesktop(uid, body) {
    const account = body.account || {};
    const exp = Date.now() + (Number(body.expires_in) || 7200) * 1000 - 5 * 60e3;
    const broker = { origin: String(body.origin || '').replace(/\/+$/, ''), device_id: body.device_id, device_secret: body.device_secret, platform: 'x' };
    q.put.run({ user_id: uid, x_user_id: String(account.id || ''), username: String(account.login || '').slice(0, 40), token_enc: cr.encrypt(JSON.stringify({ refresh_token: '', expires_at: exp, broker }), `u${uid}:x`), scopes: String(body.scope || '').slice(0, 300), now: Date.now() });
    if (body.access_token) access.set(uid, { token: body.access_token, exp });
  }
  function authorizeUrl({ state, challenge, redirectUri, scopes }) {
    const u = new URL(env.authUrl || AUTH);
    u.search = new URLSearchParams({ response_type: 'code', client_id: env.clientId, redirect_uri: redirectUri, scope: (scopes || CONNECT_SCOPES).join(' '), state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    return u.toString();
  }
  async function exchangeCode(code, verifier, redirectUri) {
    const tok = await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, client_id: env.clientId });
    const x = await me(tok.access_token);
    return { access_token: tok.access_token, refresh_token: tok.refresh_token, expires_in: Number(tok.expires_in) || 7200, account: { id: x.id, login: x.username }, scope: tok.scope || '' };
  }
  const refreshRaw = (refreshToken) => token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: env.clientId });
  async function refreshForDevice(uid) {
    const tokenValue = await bearer(uid);
    const exported = desktopExport(uid);
    if (!tokenValue && !(exported && exported.refresh_token)) throw Object.assign(new Error('Reconnect X. The login expired.'), { status: 401, needs_reauth: true });
    return { access_token: tokenValue || '', expires_in: exported && exported.expires_in || 7200, refresh_token: exported && exported.refresh_token || '' };
  }
  const drop = (uid) => { q.del.run(uid); access.delete(uid); };
  return { enabled, state, subscribe, accounts: () => q.all.all(), account: (uid) => q.get.get(uid) || null, retryWaiting, stop: () => { clearInterval(retryTimer); clearInterval(keepAlive); }, bearer, expiry, invalidate: (uid) => access.delete(uid), card, handleEvent, LOGIN_SCOPES, CONNECT_SCOPES, desktopExport, storeConnection, importDesktop, authorizeUrl, exchangeCode, refreshRaw, refreshForDevice, drop };
}
module.exports = { createXAuth, hmac };
