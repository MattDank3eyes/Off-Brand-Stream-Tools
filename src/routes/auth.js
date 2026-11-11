'use strict';
// Sign up / log in / log out.
const { html, redirect, readForm, contentTypeIs, csp } = require('../http');
const { safeDesktopReturn } = require('../desktop-broker');
const { authPage, errorPage } = require('../views');
const { validateSignup } = require('../validate');
const { clientIp } = require('../http');

const MIN = 60e3;

module.exports = function authRoutes(ctx) {
  const { cfg, store, cr, auth, limits, log } = ctx;
  const ip = (req) => clientIp(req, cfg.trustProxy);
  // "Sign in with Kick": shown when the Kick app is configured; POST /auth/kick/login redirects to id.kick.com, so
  // the page's form-action has to allow that origin.
  const kickOn = () => !!(ctx.chat && ctx.chat.cfg.kick.enabled);
  const kickCsp = () => { let o = 'https://id.kick.com'; try { o = new URL(ctx.chat.cfg.kick.idBase).origin; } catch { /* default */ } return csp({ form: [...(kickOn() ? [o] : []), ...(ctx.xAuth && ctx.xAuth.enabled() ? ['https://x.com'] : []), ...(ctx.socialLogin ? ctx.socialLogin.formOrigins() : [])] }); };
  const page = (res, status, opts, extra = {}) => html(res, status, authPage({ signupEnabled: cfg.signupEnabled, kickLogin: kickOn(), xLogin: !!(ctx.xAuth && ctx.xAuth.enabled()), ...opts }), { ...kickCsp(), ...extra });
  const tooMany = (res, req, r, csrf, mode) => page(res, 429, { mode, csrf, error: 'Too many attempts. Try again later.' }, { 'Retry-After': String(r.retryAfter) });

  async function form(req, res) {
    if (!contentTypeIs(req, 'application/x-www-form-urlencoded')) { html(res, 415, errorPage(415, 'Unsupported content type.')); return null; }
    const f = await readForm(req);
    if (!auth.csrfOk(req, res, f._csrf)) { html(res, 403, errorPage(403, 'Invalid or missing CSRF token. Go back, reload the page and try again.')); return null; }
    return f;
  }

  const local = (res) => redirect(res, '/dashboard');   // local mode has no login/sign-up screens
  const R = {
    'GET /login'(req, res) {
      const next = safeDesktopReturn(req.query.get('next'));
      if (auth.currentUser(req)) return redirect(res, next || '/dashboard');
      page(res, 200, { mode: 'login', csrf: auth.csrfToken(req, res), values: next ? { next } : {} });
    },
    'GET /signup'(req, res) {
      if (auth.currentUser(req)) return redirect(res, '/dashboard');
      if (!cfg.signupEnabled) return html(res, 403, errorPage(403, 'Sign-up is disabled on this server.'));
      page(res, 200, { mode: 'signup', csrf: auth.csrfToken(req, res) });
    },

    async 'POST /login'(req, res) {
      const f = await form(req, res); if (!f) return;
      const csrf = auth.csrfToken(req, res);
      const identifier = String(f.identifier || '').trim().slice(0, 254);
      const password = String(f.password || '').slice(0, 200);
      const rIp = limits.login.hit('ip:' + ip(req), 30, 10 * MIN);
      if (!rIp.ok) return tooMany(res, req, rIp, csrf, 'login');
      const idKey = 'id:' + identifier.toLowerCase();
      const rId = limits.loginFail.blocked(idKey, 10);
      if (!rId.ok) return tooMany(res, req, rId, csrf, 'login');

      const user = identifier && password ? store.findUserByLogin(identifier) : undefined;
      let ok = false;
      if (user) ok = await cr.verifyPassword(password, user.password_hash);
      else await cr.burnPasswordCheck(password);          // similar timing whether or not the account exists
      const next = safeDesktopReturn(f.next);
      if (!ok) {
        limits.loginFail.hit(idKey, 10, 15 * MIN);
        return page(res, 401, { mode: 'login', csrf, error: 'Wrong username/email or password.', values: { identifier, next } });
      }
      limits.loginFail.reset(idKey);
      auth.endSession(req, res);                          // never reuse a pre-login session id
      auth.startSession(req, res, user.id);
      redirect(res, next || (ctx.growth && ctx.growth.afterAuth(req, res, user, false)) || '/dashboard');
    },

    async 'POST /signup'(req, res) {
      if (!cfg.signupEnabled) return html(res, 403, errorPage(403, 'Sign-up is disabled on this server.'));
      const f = await form(req, res); if (!f) return;
      const csrf = auth.csrfToken(req, res);
      const fail = (status, error) => page(res, status, { mode: 'signup', csrf, error, values: { username: f.username, email: f.email } });
      const rIp = limits.signup.hit('ip:' + ip(req), 10, 60 * MIN);
      if (!rIp.ok) return tooMany(res, req, rIp, csrf, 'signup');
      const v = validateSignup(f);
      if (v.error) return fail(400, v.error);
      const passwordHash = await cr.hashPassword(v.value.password);
      const r = store.createUser({ username: v.value.username, email: v.value.email, passwordHash, maxUsers: cfg.maxUsers });
      if (r.error === 'username_taken') return fail(409, 'That username is taken.');
      if (r.error === 'email_taken') return fail(409, 'That email is already registered.');
      if (r.error === 'user_limit') return fail(503, 'This server has reached its user limit.');
      log.info(`[auth] new account id=${r.user.id}`);
      auth.endSession(req, res);
      auth.startSession(req, res, r.user.id);
      redirect(res, (ctx.growth && ctx.growth.afterAuth(req, res, r.user, true)) || '/setup?welcome=1');   // first-run setup wizard
    },

    async 'POST /logout'(req, res) {
      const f = await form(req, res); if (!f) return;
      auth.endSession(req, res);
      redirect(res, '/login');
    },
  };
  if (cfg.local) for (const k of Object.keys(R)) R[k] = (req, res) => local(res);
  return R;
};
