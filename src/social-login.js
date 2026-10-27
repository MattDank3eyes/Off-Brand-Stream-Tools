'use strict';
// "Sign in with Twitch" and "Sign in with YouTube (Google)" on /login and /signup. Reuses the Settings connect flows
// and their registered redirect URIs (/auth/twitch/callback, /auth/youtube/callback): voices.js hands a callback here
// when its state belongs to a sign-in. Login finds the account by the linked platform id; sign-up creates the account
// with that platform already connected (same pattern as Sign in with X). The browser is bound with a nonce cookie.
const H = require('./http');
const { newToken, sha256hex, safeEqual } = require('./crypto');
const TTL = 10 * 60e3;
const NAMES = { twitch: 'Twitch', youtube: 'YouTube' };

function createSocialLogin(ctx) {
  const { store, auth, cfg, log, cr } = ctx; const db = store.db;
  db.exec('CREATE TABLE IF NOT EXISTS platform_logins (platform TEXT NOT NULL, ext_id TEXT NOT NULL, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (platform, ext_id))');
  const q = {
    get: db.prepare('SELECT * FROM platform_logins WHERE platform = ? AND ext_id = ?'),
    put: db.prepare('INSERT INTO platform_logins (platform, ext_id, user_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(platform, ext_id) DO UPDATE SET user_id = excluded.user_id'),
    delUser: db.prepare('DELETE FROM platform_logins WHERE platform = ? AND user_id = ? AND ext_id != ?'),
  };
  const pending = new Map();
  const prov = (p) => (p === 'twitch' ? ctx.twitchAuth : ctx.youtubeAuth);
  const enabled = (p) => !!(prov(p) && prov(p).enabled());
  const cb = (req, p) => `${H.baseUrl(req, cfg)}/auth/${p}/callback`;
  const cookie = (req) => (auth.secureFor(req) ? '__Host-sl' : 'sl');
  const owns = (state) => pending.has(state);
  // link a platform account to a user (also called from the Settings connect callbacks)
  function link(platform, extId, uid) {
    if (!extId) return { ok: false };
    const row = q.get.get(platform, extId);
    if (row && row.user_id !== uid && store.getUser(row.user_id)) return { ok: false, taken: true };
    q.put.run(platform, extId, uid, Date.now()); q.delUser.run(platform, uid, extId); return { ok: true };
  }
  // Twitch accounts connected before this feature: the user id is inside the encrypted connection
  function legacyTwitch(extId) {
    for (const uid of store.usersWithIntegration('twitch_oauth')) {
      try { const a = ctx.twitchAuth.account(uid); if (a && String(a.user_id) === extId) { q.put.run('twitch', extId, uid, Date.now()); return uid; } } catch { /* skip */ }
    }
    return 0;
  }
  function usernameFrom(name, p) {
    let b = String(name || '').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[_-]+/, '').slice(0, 28); if (b.length < 3) b = (p + '_' + b + '_user').slice(0, 28);
    if (!store.getUserByUsername(b)) return b;
    for (let i = 2; i < 1000; i++) { const c = `${b}-${i}`; if (!store.getUserByUsername(c)) return c; }
    return `${b.slice(0, 20)}-${newToken(4).replace(/[^A-Za-z0-9]/g, 'x').slice(0, 6)}`;
  }
  const fail = (req, res, intent, status, error) => H.html(res, status, require('./views').authPage({ mode: intent === 'signup' && cfg.signupEnabled ? 'signup' : 'login', csrf: auth.csrfToken(req, res), error, signupEnabled: cfg.signupEnabled, kickLogin: !!(ctx.chat && ctx.chat.cfg.kick.enabled), xLogin: !!(ctx.xAuth && ctx.xAuth.enabled()) }), H.csp({ form: formOrigins() }));
  function formOrigins() { return [...(enabled('twitch') ? ['https://id.twitch.tv'] : []), ...(enabled('youtube') ? ['https://accounts.google.com'] : [])]; }

  async function start(p, req, res) {
    if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) return H.html(res, 415, require('./views').errorPage(415, 'Unsupported content type.'));
    const f = await H.readForm(req);
    if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, require('./views').errorPage(403, 'Your session expired. Go back, reload the page and try again.'));
    if (auth.currentUser(req)) return H.redirect(res, '/dashboard');
    const intent = f.intent === 'signup' ? 'signup' : 'login';
    if (!enabled(p)) return fail(req, res, intent, 400, `Sign in with ${NAMES[p]} isn't set up on this server yet.`);
    if (!ctx.limits.login.hit(`${p}-ip:` + H.clientIp(req, cfg.trustProxy), 30, 600e3).ok) return fail(req, res, intent, 429, 'Too many attempts. Try again later.');
    const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
    while (pending.size >= 1000) pending.delete(pending.keys().next().value);
    const state = newToken(24), nonce = newToken(24);
    pending.set(state, { p, intent, nonceHash: sha256hex(nonce), exp: now + TTL });
    H.addCookie(res, H.cookieString(cookie(req), nonce, { maxAge: TTL / 1000, secure: auth.secureFor(req) }));
    H.redirect(res, prov(p).authorizeUrl({ state, redirectUri: cb(req, p) }));
  }
  async function callback(p, req, res) {
    const state = req.query.get('state') || ''; const e = pending.get(state); pending.delete(state);
    const intent = e ? e.intent : 'login';
    const nonce = H.parseCookies(req)[cookie(req)] || '';
    H.addCookie(res, H.cookieString(cookie(req), '', { maxAge: 0, secure: auth.secureFor(req) }));
    if (!e || e.p !== p || e.exp < Date.now() || !nonce || !safeEqual(sha256hex(nonce), e.nonceHash)) return fail(req, res, intent, 400, `${NAMES[p]} sign-in expired or did not start in this browser. Try again.`);
    if (req.query.get('error')) return fail(req, res, intent, 400, `${NAMES[p]} sign-in was cancelled.`);
    const code = req.query.get('code') || ''; if (!code || code.length > 1024) return fail(req, res, intent, 400, `${NAMES[p]} did not return an authorization code.`);
    if (auth.currentUser(req)) return H.redirect(res, '/dashboard');
    let r; try { r = await prov(p).exchangeRaw(code, cb(req, p)); } catch (err) { log.warn(`[auth] ${p} sign-in failed: ${err.message}`); return fail(req, res, intent, 502, `${NAMES[p]} sign-in failed. Try again.`); }
    if (!r.id) return fail(req, res, intent, 400, p === 'youtube' ? 'That Google account has no YouTube channel. Create one, or log in with a password.' : 'Twitch did not return an account id.');
    const row = q.get.get(p, r.id); let uid = row && store.getUser(row.user_id) ? row.user_id : (p === 'twitch' ? legacyTwitch(r.id) : 0);
    let user = uid ? store.getUser(uid) : null; const isNew = !user;
    if (!user) {
      if (!cfg.signupEnabled) return fail(req, res, 'login', 403, `No account here is linked to that ${NAMES[p]} account, and sign-up is disabled. Log in with your password and connect ${NAMES[p]} in Settings.`);
      if (!ctx.limits.signup.hit('ip:' + H.clientIp(req, cfg.trustProxy), 10, 3600e3).ok) return fail(req, res, intent, 429, 'Too many attempts. Try again later.');
      const c = store.createUser({ username: usernameFrom(r.name, p), email: `${p}-${r.id.toLowerCase().replace(/[^a-z0-9]/g, '')}-${newToken(4).replace(/[^A-Za-z0-9]/g, 'x')}@${p}-login.invalid`, passwordHash: '', maxUsers: cfg.maxUsers });
      if (!c.user) return fail(req, res, intent, c.error === 'user_limit' ? 503 : 500, c.error === 'user_limit' ? 'This server has reached its user limit.' : 'Could not create the account. Try again.');
      user = c.user; log.info(`[auth] new account id=${user.id} via ${p}`);
    }
    try { prov(p).saveTokens(user.id, r); } catch (err) { log.warn(`[auth] ${p} token save: ${err.message}`); }
    link(p, r.id, user.id);
    if (ctx.chat && ctx.chat.refreshLinks) { try { ctx.chat.refreshLinks(user.id); } catch { /* ignore */ } }
    auth.endSession(req, res); auth.startSession(req, res, user.id);
    let next = null; try { next = ctx.growth ? ctx.growth.afterAuth(req, res, user, isNew) : null; } catch { /* ignore */ }
    H.redirect(res, next || (isNew ? `/dashboard?welcome=${p}` : '/dashboard'));
  }
  ctx.addRoutes({ 'POST /auth/twitch/login': (req, res) => start('twitch', req, res), 'POST /auth/youtube/login': (req, res) => start('youtube', req, res) });
  return { owns, callback, link, enabled, formOrigins };
}
module.exports = { createSocialLogin };
