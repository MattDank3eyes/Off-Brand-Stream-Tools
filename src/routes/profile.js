'use strict';
// Logged-in: Profile & tip page settings, payment settings (PayPal, Stripe Checkout), avatar/banner removal.
const H = require('../http');
const { profileSettingsPage } = require('../views-tips');
const V = require('../validate');

const MIN = 60e3;
const FLASH = {
  profile: 'Profile saved.', tip: 'Tip box saved.', paypal: 'PayPal settings saved.', paypal_removed: 'PayPal removed.',
  stripe: 'Stripe settings saved.', stripe_key_removed: 'Stripe secret key removed.', media_removed: 'Image removed.',
  tip_on: 'Your tip page is public.', tip_off: 'Your tip page is off (not public).',
};
// tip-box fields echoed back after a validation error, so the streamer does not lose what they typed
const TIP_ECHO = ['currency', 'min_amount', 'max_amount', 'presets'];
const TIP_CHECKS = ['show_recent', 'show_messages', 'show_top'];

module.exports = function profileRoutes(ctx) {
  const { cfg, store, cr, auth, limits, log, tips } = ctx;
  const flashFrom = (req) => { const c = req.query.get('saved'); return FLASH[c] ? { text: FLASH[c] } : null; };

  function renderProfile(req, res, u, { status = 200, error, errorAt, flash, echo } = {}) {
    const p = { ...store.getProfile(u.id) };
    if (echo) {
      for (const k of TIP_ECHO) if (echo[k] !== undefined) p[k] = String(echo[k]).slice(0, 60);
      if (echo.presets !== undefined) p.presets = String(echo.presets).slice(0, 60).split(',').map((x) => x.trim()).filter(Boolean).join(',');
      for (const k of TIP_CHECKS) p[k] = echo[k] ? 1 : 0;
    }
    // a way to actually receive tips: PayPal, a Stripe Payment Link or a Stripe secret key (Checkout)
    const payReady = !!(p.stripe_link || tips.stripeKey(u.id) || tips.paypalCreds(u.id, p));
    const pp = tips.readSecret(u.id, 'paypal'), sk = tips.readSecret(u.id, 'stripe_key');
    const unreadable = 'stored, but unreadable - re-enter it';
    H.html(res, status, profileSettingsPage({
      user: u, csrf: auth.csrfToken(req, res), p, error, errorAt, flash, payReady,
      tipUrl: `${H.baseUrl(req, cfg)}/tip/${u.username}`, paypalWebhookUrl: `${H.baseUrl(req, cfg)}/webhook/paypal/${u.webhook_token}`,
      paypalHint: pp === null ? null : pp === '' ? unreadable : V.hint(pp),
      stripeKeyHint: sk === null ? null : sk === '' ? unreadable : sk.slice(0, 8) + V.hint(sk),
      stripeWebhookConfigured: !!store.getIntegration(u.id, 'stripe'),
    }));
  }
  const back = (res, page, code) => H.redirect(res, `${page}?saved=${code}`);
  const jsonGuard = ctx.jsonGuard = (req, res) => {
    const u = auth.currentUser(req);
    if (!u) { H.json(res, 401, { error: 'not logged in' }); return null; }
    if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) { H.json(res, 403, { error: 'bad CSRF token' }); return null; }
    return u;
  };

  return {
    'GET /settings/profile'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      renderProfile(req, res, u, { flash: flashFrom(req) });
    },
    async 'POST /settings/profile'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = V.validateProfile(p.f);
      if (v.error) return renderProfile(req, res, p.u, { status: 400, error: v.error });
      store.updateProfile(p.u.id, v.value);
      back(res, '/settings/profile', 'profile');
    },
    async 'POST /settings/tip-page'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = V.validateTipSettings(p.f);
      if (v.error) return renderProfile(req, res, p.u, { status: 400, error: v.error, errorAt: 'tip', echo: p.f });
      store.updateProfile(p.u.id, v.value);
      ctx.hub.pushConfig(p.u.id);            // GIPHY key/rating are used by the overlay
      back(res, '/settings/profile', 'tip');
    },
    // The "Public tip page" switch at the top of Profile: flips tip_enabled on its own (form POST + CSRF).
    // public/static/profile.js sends it with fetch (Accept: application/json) the moment the switch changes;
    // without JS the small Save button next to it submits the same form and comes back here.
    async 'POST /settings/tip-page/visibility'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const on = p.f.enabled === '1' ? 1 : 0;
      store.updateProfile(p.u.id, { tip_enabled: on });
      log.info(`[profile] user ${p.u.id} tip page ${on ? 'public' : 'off'}`);
      if (String(req.headers.accept || '').includes('application/json')) {
        const prof = store.getProfile(p.u.id);
        return H.json(res, 200, { ok: true, tip_enabled: !!prof.tip_enabled, payReady: !!(prof.stripe_link || tips.stripeKey(p.u.id) || tips.paypalCreds(p.u.id, prof)) });
      }
      back(res, '/settings/profile', on ? 'tip_on' : 'tip_off');
    },
    async 'POST /settings/paypal'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') {
        store.deleteIntegration(p.u.id, 'paypal');
        store.updateProfile(p.u.id, { paypal_client_id: '', paypal_webhook_id: '', paypal_mode: 'sandbox' });
        return back(res, '/settings/profile', 'paypal_removed');
      }
      const v = V.validatePayPal(p.f);
      if (v.error) return renderProfile(req, res, p.u, { status: 400, error: v.error });
      if (!v.value.secret && !store.getIntegration(p.u.id, 'paypal')) return renderProfile(req, res, p.u, { status: 400, error: 'Enter your PayPal client secret.' });
      if (v.value.secret) store.putIntegration(p.u.id, 'paypal', cr.encrypt(v.value.secret, `u${p.u.id}:paypal`));
      store.updateProfile(p.u.id, { paypal_client_id: v.value.clientId, paypal_webhook_id: v.value.webhookId, paypal_mode: v.value.mode });
      log.info(`[settings] user ${p.u.id} updated PayPal settings`);
      back(res, '/settings/profile', 'paypal');
    },
    async 'POST /settings/stripe-checkout'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (p.f.action === 'remove_key') { store.deleteIntegration(p.u.id, 'stripe_key'); return back(res, '/settings/profile', 'stripe_key_removed'); }
      const link = V.validateStripeLink(p.f.stripe_link);
      if (link.error) return renderProfile(req, res, p.u, { status: 400, error: link.error });
      let key = null;
      if (String(p.f.secret_key || '').trim()) {
        const k = V.validateStripeKey(p.f.secret_key);
        if (k.error) return renderProfile(req, res, p.u, { status: 400, error: k.error });
        key = k.value;
      }
      store.updateProfile(p.u.id, { stripe_link: link.value });
      if (key) { store.putIntegration(p.u.id, 'stripe_key', cr.encrypt(key, `u${p.u.id}:stripe_key`)); log.info(`[settings] user ${p.u.id} updated Stripe secret key`); }
      back(res, '/settings/profile', 'stripe');
    },
    async 'POST /settings/media/remove'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const which = p.f.which === 'banner' ? 'banner' : p.f.which === 'avatar' ? 'avatar' : null;
      if (!which) return renderProfile(req, res, p.u, { status: 400, error: 'Unknown item.' });
      const prof = store.getProfile(p.u.id);
      store.updateProfile(p.u.id, { [`${which}_media`]: null });
      ctx.removeMedia(p.u.id, prof[`${which}_media`]);
      back(res, '/settings/profile', 'media_removed');
    },
  };
};
