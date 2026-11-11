'use strict';
// Sessions, CSRF, cookies.
//  - Session cookie holds a random token; the DB stores only its SHA-256.
//  - CSRF token = HMAC(key from APP_SECRET, identity), identity = session id (logged in) or a random
//    anonymous cookie (login/sign-up pages). No server-side storage. Origin/Sec-Fetch-Site are also checked.
const { newToken, sha256hex, safeEqual } = require('./crypto');
const { parseCookies, cookieString, addCookie, isHttps, requestHost } = require('./http');

function createAuth(ctx) {
  const { cfg, store, cr } = ctx;
  const DAY = 864e5;
  const secureFor = (req) => (cfg.cookieSecure === 'auto' ? isHttps(req, cfg) : cfg.cookieSecure);
  const names = (secure) => (secure ? { sid: '__Host-sid', aid: '__Host-aid' } : { sid: 'sid', aid: 'aid' });

  function currentSession(req) {
    if (req._session !== undefined) return req._session;
    // local (desktop) mode: single owner, no login. CSRF + Host/Origin checks still apply.
    if (cfg.local) return (req._session = { id: 'local', userId: ctx.localUserId });
    const { sid } = names(secureFor(req));
    const s = store.getSession(parseCookies(req)[sid], cfg.sessionDays * DAY);
    req._session = s ? { id: s.id, userId: s.user_id } : null;
    return req._session;
  }
  // the logged-in person (identity: team pages, CSRF, own account)
  function currentRealUser(req) {
    const s = currentSession(req);
    if (!s) return null;
    if (req._realUser === undefined) {
      const u = store.getUser(s.userId);
      let linkedAccount = '';
      if (u && cfg.local && ctx.accountLink) {
        try { const link = ctx.accountLink.read(u.id); linkedAccount = link && link.login ? String(link.login) : ''; } catch { linkedAccount = ''; }
      }
      req._realUser = u ? (cfg.local ? { ...u, localMode: true, linkedAccount } : u) : null;
    }
    return req._realUser;
  }
  // the account the request acts on: the user's own, or (team member) the streamer whose channel they manage.
  // Membership is re-checked from the DB on every request (src/team.js); the route gate limits what it may do.
  function currentUser(req) {
    if (req._user !== undefined) return req._user;
    const me = currentRealUser(req);
    // sidebar collapsed to an icon rail: the signed-in person's own preference (profiles.ui_prefs.nav_rail)
    const ref = () => { try { return ctx.growth ? ctx.growth.refCode(me.id) : ''; } catch { return ''; } };   // the person's own referral code (account menu)
    const rail = () => { try { return !!((store.getProfile(me.id) || {}).ui_prefs || {}).nav_rail; } catch { return false; } };
    const chips = () => { try { const o = ((store.getProfile(me.id) || {}).ui_prefs || {}).chip_order; return Array.isArray(o) ? o : []; } catch { return []; } };   // chat filter button order (account-wide)
    if (!me || !ctx.team || cfg.local) return (req._user = me ? { ...me, navRail: rail(), refCode: ref(), chipOrder: chips(), desktopApp: !!req.desktopApp } : me);
    const t = ctx.team.resolve(req, me);
    req._user = { ...t.owner, team: ctx.team.navInfo(t), navRail: rail(), refCode: ref(), chipOrder: chips(), desktopApp: !!req.desktopApp };
    return req._user;
  }
  function startSession(req, res, userId) {
    if (cfg.local) return;
    const secure = secureFor(req);
    const token = store.createSession(userId, cfg.sessionDays * DAY);
    addCookie(res, cookieString(names(secure).sid, token, { maxAge: cfg.sessionDays * 86400, secure }));
    req._session = undefined; req._user = undefined; req._realUser = undefined; req._team = undefined;
  }
  function slideSession(req, res) {
    if (!res || cfg.local) return false;
    const secure = secureFor(req);
    const n = names(secure);
    const token = parseCookies(req)[n.sid];
    const s = currentSession(req);
    if (!s || !token) return false;
    if (!store.slideSession(s.id, cfg.sessionDays * DAY)) return false;
    addCookie(res, cookieString(n.sid, token, { maxAge: cfg.sessionDays * 86400, secure }));
    return true;
  }
  function endSession(req, res) {
    if (cfg.local) return;
    const secure = secureFor(req); const n = names(secure);
    store.deleteSession(parseCookies(req)[n.sid]);
    addCookie(res, cookieString(n.sid, '', { maxAge: 0, secure }));
    req._session = null; req._user = null; req._realUser = null; req._team = undefined;
  }

  // identity used for the CSRF HMAC; creates the anonymous cookie on first use
  function csrfIdentity(req, res, create) {
    const s = currentSession(req);
    if (s) return 's:' + s.id;
    const secure = secureFor(req); const n = names(secure).aid;
    let aid = parseCookies(req)[n];
    if (!aid || aid.length < 20 || aid.length > 100) {
      if (!create) return null;
      aid = newToken(24);
      addCookie(res, cookieString(n, aid, { maxAge: 86400, secure }));
      req._cookies[n] = aid;
    }
    return 'a:' + sha256hex(aid);
  }
  const csrfToken = (req, res) => cr.csrfFor(csrfIdentity(req, res, true));

  // true when the Origin (or Sec-Fetch-Site) does not indicate a cross-site request
  function sameOrigin(req) {
    const sfs = req.headers['sec-fetch-site'];
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try { const h = new URL(origin).host; const fwd = cfg.trustProxy ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : ''; return h === requestHost(req, cfg) || h === (fwd || req.headers.host || ''); } catch { return false; }
  }
  function csrfOk(req, res, submitted) {
    if (!sameOrigin(req)) return false;
    const id = csrfIdentity(req, res, false);
    if (!id || typeof submitted !== 'string' || !submitted) return false;
    return safeEqual(cr.csrfFor(id), submitted);
  }

  return { currentSession, currentUser, currentRealUser, startSession, endSession, slideSession, csrfToken, csrfOk, sameOrigin, secureFor };
}

module.exports = { createAuth };
