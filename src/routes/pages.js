'use strict';
// Logged-in pages (dashboard / settings), their form handlers and JSON endpoints.
const H = require('../http');
const { dashboardPage, settingsPage, errorPage, FLASH } = require('../views');
const { validateOverlaySettings, validateRumbleUrl, validateStripeSecret, hint, maskRumbleUrl } = require('../validate');
const { normalize } = require('../events');

module.exports = function pageRoutes(ctx) {
  const { cfg, store, cr, auth, limits, log } = ctx;
  const MIN = 60e3;

  const overlayUrl = (req, u) => `${H.baseUrl(req, cfg)}/overlay/${u.overlay_token}`;
  const webhookUrl = (req, u) => `${H.baseUrl(req, cfg)}/webhook/stripe/${u.webhook_token}`;
  const readSecret = (u, provider) => {
    const i = store.getIntegration(u.id, provider);
    if (!i) return null;
    try { return cr.decrypt(i.secret_enc, `u${u.id}:${provider}`); } catch { return ''; }   // '' = unreadable
  };

  function statusFor(u) {
    const stripe = store.getIntegration(u.id, 'stripe');
    return {
      overlays: ctx.hub.overlayCount(u.id),
      pending: ctx.hub.pendingCount(u.id),
      integrations: {
        rumble: ctx.pollers.status(u.id),
        stripe: { configured: !!stripe, lastEventAt: store.lastAlertTs(u.id, 'stripe') },
        ...(ctx.chat ? ctx.chat.integrationStatus(u.id) : { kick: { state: 'coming_soon' }, x: { state: 'coming_soon' } }),
      },
    };
  }

  // guards
  function requireUser(req, res) {
    const u = auth.currentUser(req);
    if (!u) { H.redirect(res, '/login', 302); return null; }
    return u;
  }
  async function postForm(req, res) {
    const u = auth.currentUser(req);
    if (!u) { H.redirect(res, '/login'); return null; }
    if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) { H.html(res, 415, errorPage(415, 'Unsupported content type.', u)); return null; }
    const f = await H.readForm(req);
    if (!auth.csrfOk(req, res, f._csrf)) { H.html(res, 403, errorPage(403, 'Invalid or missing CSRF token. Reload the page and try again.', u, auth.csrfToken(req, res))); return null; }
    if (!limits.settings.hit('u' + u.id, 60, MIN).ok) { H.html(res, 429, errorPage(429, 'Too many changes, slow down.', u, auth.csrfToken(req, res))); return null; }
    return { u, f };
  }
  function renderSettings(req, res, u, { status = 200, error, flash } = {}) {
    const rumble = readSecret(u, 'rumble'), stripe = readSecret(u, 'stripe');
    H.html(res, status, settingsPage({
      user: u, csrf: auth.csrfToken(req, res), settings: store.getSettings(u.id), local: cfg.local, error, flash,
      overlayUrl: overlayUrl(req, u), webhookUrl: webhookUrl(req, u),
      rumbleHint: rumble === null ? null : rumble === '' ? 'stored, but unreadable - re-enter it' : maskRumbleUrl(rumble),
      stripeHint: stripe === null ? null : stripe === '' ? 'stored, but unreadable - re-enter it' : 'whsec_' + hint(stripe),
    }));
  }
  const back = (res, code) => H.redirect(res, `/settings?saved=${code}`);
  Object.assign(ctx, { requireUser, postForm });   // shared with routes/profile.js

  return {
    'GET /'(req, res) { H.redirect(res, auth.currentUser(req) ? '/dashboard' : '/login', 302); },

    'GET /dashboard'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      H.html(res, 200, dashboardPage({ user: u, csrf: auth.csrfToken(req, res), overlayUrl: overlayUrl(req, u), status: statusFor(u), alerts: store.recentAlerts(u.id, 20),
        onboarding: ctx.onboarding ? ctx.onboarding.forDashboard(req, u, H.baseUrl(req, cfg)) : null,
        tts: ctx.chat ? ctx.chat.statusFor(u.id).tts : null,
        links: ctx.chat ? { items: ctx.chat.chatStore.listLinks(u.id, { limit: 5 }), total: ctx.chat.chatStore.countLinks(u.id) } : null }));
    },
    'GET /settings'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const code = req.query.get('saved');
      renderSettings(req, res, u, { flash: FLASH[code] ? { text: FLASH[code] } : null });
    },

    async 'POST /settings/overlay'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const v = validateOverlaySettings(p.f, cfg.maxMessageLen);
      if (v.error) return renderSettings(req, res, p.u, { status: 400, error: v.error });
      store.saveSettings(p.u.id, v.value);
      ctx.hub.pushConfig(p.u.id);
      ctx.pollers.updateSettings(p.u.id);
      back(res, 'overlay');
    },
    async 'POST /settings/rumble'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'rumble'); ctx.pollers.stopUser(p.u.id); return back(res, 'rumble_removed'); }
      const v = validateRumbleUrl(p.f.url, cfg);
      if (v.error) return renderSettings(req, res, p.u, { status: 400, error: v.error });
      store.putIntegration(p.u.id, 'rumble', cr.encrypt(v.value, `u${p.u.id}:rumble`));
      ctx.pollers.syncUser(p.u.id);
      log.info(`[settings] user ${p.u.id} updated Rumble connection`);
      back(res, 'rumble');
    },
    async 'POST /settings/stripe'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'stripe'); return back(res, 'stripe_removed'); }
      const v = validateStripeSecret(p.f.secret);
      if (v.error) return renderSettings(req, res, p.u, { status: 400, error: v.error });
      store.putIntegration(p.u.id, 'stripe', cr.encrypt(v.value, `u${p.u.id}:stripe`));
      log.info(`[settings] user ${p.u.id} updated Stripe signing secret`);
      back(res, 'stripe');
    },
    async 'POST /settings/regenerate'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.which === 'overlay') { store.regenerateOverlayToken(p.u.id); ctx.hub.disconnectUser(p.u.id); return back(res, 'overlay_token'); }
      if (p.f.which === 'webhook') { store.regenerateWebhookToken(p.u.id); return back(res, 'webhook_token'); }
      renderSettings(req, res, p.u, { status: 400, error: 'Unknown item.' });
    },
    async 'POST /settings/password'(req, res) {
      if (cfg.local) return H.redirect(res, '/settings');
      const p = await postForm(req, res); if (!p) return;
      if (!limits.loginFail.blocked('pw:' + p.u.id, 10).ok) return renderSettings(req, res, p.u, { status: 429, error: 'Too many attempts. Try again later.' });
      if (!(await cr.verifyPassword(String(p.f.current || '').slice(0, 200), p.u.password_hash))) {
        limits.loginFail.hit('pw:' + p.u.id, 10, 15 * MIN);
        return renderSettings(req, res, p.u, { status: 400, error: 'Current password is wrong.' });
      }
      const pw = String(p.f.password || '');
      if (pw.length < 10 || pw.length > 200) return renderSettings(req, res, p.u, { status: 400, error: 'New password must be 10-200 characters.' });
      store.setPasswordHash(p.u.id, await cr.hashPassword(pw));    // also deletes every session of this user
      auth.startSession(req, res, p.u.id);
      back(res, 'password');
    },

    // ---- JSON API for the dashboard script ----
    'GET /api/status'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, { ...statusFor(u), recent: store.recentAlerts(u.id, 20) });
    },
    async 'POST /api/test-tip'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.testTip.hit('u' + u.id, 20, MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many test tips' }, { 'Retry-After': String(r.retryAfter) });
      const body = await H.readJson(req);
      const { event, error } = normalize({ ...body, platform: 'test', source: 'manual' }, {}, cfg.maxMessageLen);
      if (error) return H.json(res, 400, { error });
      H.json(res, 200, { ok: true, event, ...ctx.hub.publish(u.id, event) });
    },
  };
};
