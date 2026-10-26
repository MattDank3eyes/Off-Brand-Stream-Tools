'use strict';
// Logged-in: Profile & tip page settings, payment settings (PayPal, Stripe Checkout), avatar/banner removal.
const H = require('../http');
const { profileSettingsPage } = require('../views-tips');
const V = require('../validate');
const { testStripeKey } = require('../stripe');

const MIN = 60e3;
const FLASH = {
  profile: 'Profile saved.', appearance: 'Page background saved.', tip: 'Tip box saved.', paypal: 'PayPal settings saved.', paypal_removed: 'PayPal removed.',
  stripe: 'Stripe settings saved.', stripe_key_removed: 'Stripe secret key removed.', media_removed: 'Image removed.',
  voices: 'AI voice & media settings saved.', elevenlabs: 'ElevenLabs key saved. Your ElevenLabs voices are now listed.', elevenlabs_removed: 'ElevenLabs key removed.', elevenlabs_bad: 'That does not look like an ElevenLabs API key.',
  tip_on: 'Your tip page is public.', tip_off: 'Your tip page is off (not public).',
};
// tip-box fields echoed back after a validation error, so the streamer does not lose what they typed
const TIP_ECHO = ['currency', 'min_amount', 'max_amount', 'presets'];
const TIP_CHECKS = ['show_recent', 'show_messages', 'show_top'];

module.exports = function profileRoutes(ctx) {
  const { cfg, store, cr, auth, limits, log, tips } = ctx;
  const flashFrom = (req) => { const c = req.query.get('saved'); return FLASH[c] ? { text: FLASH[c] } : null; };

  async function renderProfile(req, res, u, { status = 200, error, errorAt, flash, echo } = {}) {
    const p = { ...store.getProfile(u.id) };
    const voiceList = ctx.voices ? await ctx.voices.list(u.id, p).catch(() => []) : [];
    const el = tips.readSecret(u.id, 'elevenlabs');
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
      voiceList, elevenHint: el ? V.hint(el) : null,
    }));
  }
  const back = (res, page, code) => H.redirect(res, `${page}?saved=${code}`);
  const pay = (res, code, anchor) => H.redirect(res, `/settings?saved=${code}#${anchor}`);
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
      if (ctx.chat && ctx.chat.refreshLinks) ctx.chat.refreshLinks(p.u.id);
      back(res, '/settings/profile', 'profile');
    },
    async 'POST /settings/appearance'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = require('../appearance').validateAppearance(p.f, { hasImage: !!store.getProfile(p.u.id).bg_media });
      if (v.error) return renderProfile(req, res, p.u, { status: 400, error: v.error });
      store.updateProfile(p.u.id, v.value);
      H.redirect(res, '/settings/profile?saved=appearance#appearance');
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
    // ---- payments (Settings > Payments; owner-only: not in the team permission list) ----
    async 'POST /settings/paypal'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') {
        store.deleteIntegration(p.u.id, 'paypal');
        store.updateProfile(p.u.id, { paypal_client_id: '', paypal_webhook_id: '', paypal_mode: 'sandbox' });
        return pay(res, 'paypal_removed', 'paypal');
      }
      const v = V.validatePayPal(p.f);
      if (v.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: v.error });
      if (!v.value.secret && !store.getIntegration(p.u.id, 'paypal')) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Enter your PayPal client secret.' });
      if (v.value.secret) store.putIntegration(p.u.id, 'paypal', cr.encrypt(v.value.secret, `u${p.u.id}:paypal`));
      store.updateProfile(p.u.id, { paypal_client_id: v.value.clientId, paypal_webhook_id: v.value.webhookId, paypal_mode: v.value.mode });
      log.info(`[settings] user ${p.u.id} updated PayPal settings`);
      pay(res, 'paypal', 'paypal');
    },
    async 'POST /settings/payments/safety'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = V.validatePaymentSafety(p.f, store.getProfile(p.u.id));
      if (v.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: v.error });
      store.updateProfile(p.u.id, v.value);
      log.info(`[settings] user ${p.u.id} updated chargeback protection (3ds=${v.value.card_safety.require_3ds} hold=${v.value.hold_tips ? 'all' : v.value.card_safety.hold_over || 'off'})`);
      pay(res, 'safety', 'chargebacks');
    },
    async 'POST /settings/paypal/test'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const c = tips.paypalCreds(p.u.id);
      if (!c) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Save your PayPal client ID and secret first.' });
      try {
        await ctx.paypal.token(c);
        ctx.renderSettings(req, res, p.u, { flash: { text: `PayPal connection OK (${c.mode}). Tips can be paid with PayPal.` } });
      } catch (e) {
        log.warn(`[settings] user ${p.u.id} PayPal test failed: status ${e.status || '?'} ${e.name === 'PayPalError' ? (e.issue || '') : ''}`.trim());
        ctx.renderSettings(req, res, p.u, { status: 400, error: `PayPal test failed: ${e.status === 401 ? 'client ID or secret is wrong (check Sandbox vs Live).' : e.message}` });
      }
    },
    async 'POST /settings/stripe-checkout'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const a = p.f.action;
      if (a === 'remove_key') { store.deleteIntegration(p.u.id, 'stripe_key'); return pay(res, 'stripe_key_removed', 'stripe'); }
      if (a === 'remove_link') { store.updateProfile(p.u.id, { stripe_link: '' }); return pay(res, 'stripe_link_removed', 'stripe'); }
      // each form only changes its own field (the key form never clears the Payment Link and vice versa)
      if (p.f.stripe_link !== undefined) {
        const link = V.validateStripeLink(p.f.stripe_link);
        if (link.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: link.error });
        store.updateProfile(p.u.id, { stripe_link: link.value });
        if (String(p.f.secret_key || '').trim() === '') return pay(res, link.value ? 'stripe_link' : 'stripe_link_removed', 'stripe');
      }
      if (String(p.f.secret_key || '').trim()) {
        const k = V.validateStripeKey(p.f.secret_key);
        if (k.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: k.error });
        store.putIntegration(p.u.id, 'stripe_key', cr.encrypt(k.value, `u${p.u.id}:stripe_key`));
        log.info(`[settings] user ${p.u.id} updated Stripe secret key`);
        return pay(res, 'stripe_key', 'stripe');
      }
      ctx.renderSettings(req, res, p.u, { status: 400, error: 'Paste your Stripe secret key (rk_live_... or sk_live_...).' });
    },
    async 'POST /settings/stripe/test'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const key = tips.stripeKey(p.u.id);
      if (!key) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Save your Stripe secret key first (step 1).' });
      try {
        const r = await testStripeKey({ fetchImpl: ctx.fetchImpl, base: cfg.stripeApiBase, secretKey: key });
        ctx.renderSettings(req, res, p.u, { flash: { text: `Stripe connection OK (${r.livemode ? 'live mode' : 'TEST mode: real cards are not charged'}). Your tip page can take card payments.` } });
      } catch (e) {
        const s = e.stripe || {};
        log.warn(`[settings] user ${p.u.id} Stripe test failed: status ${s.status || e.status || '?'} ${s.type || ''} ${s.code || ''}`.trim());
        ctx.renderSettings(req, res, p.u, { status: 400, error: `Stripe test failed: ${s.hint || s.message || e.message}` });
      }
    },
    async 'POST /settings/media/remove'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const which = ['banner', 'avatar', 'bg'].includes(p.f.which) ? p.f.which : null;
      if (!which) return renderProfile(req, res, p.u, { status: 400, error: 'Unknown item.' });
      const prof = store.getProfile(p.u.id);
      store.updateProfile(p.u.id, { [`${which}_media`]: null });
      ctx.removeMedia(p.u.id, prof[`${which}_media`]);
      back(res, '/settings/profile', 'media_removed');
    },
  };
};
