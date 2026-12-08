'use strict';
// Logged-in pages (dashboard / settings), their form handlers and JSON endpoints.
const H = require('../http');
const { dashboardPage, settingsPage, errorPage, FLASH } = require('../views');
const { checkRumbleUrl } = require('../rumble');
const { validateOverlaySettings, validateRumbleUrl, validateStripeSecret, hint, maskRumbleUrl } = require('../validate');
const { normalize } = require('../events');
const { dashboardStats, PLATFORM_FILTERS, PERIODS } = require('../stats');
const { accountsHtml } = require('../chat/views');
const { paymentIntentAction } = require('../stripe');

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
    if (req.method === 'GET') {   // connect start links only (app.js START_ROUTES): owner session, no body
      const me = auth.currentRealUser ? auth.currentRealUser(req) : u;
      if (!me || me.id !== u.id) { H.html(res, 403, errorPage(403, 'Only the account owner can connect accounts.', u)); return null; }
      if (!limits.settings.hit('u' + u.id, 60, MIN).ok) { H.html(res, 429, errorPage(429, 'Too many changes, slow down.', u)); return null; }
      return { u, f: Object.fromEntries(req.query || []) };
    }
    if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) { H.html(res, 415, errorPage(415, 'Unsupported content type.', u)); return null; }
    const f = await H.readForm(req);
    if (!auth.csrfOk(req, res, f._csrf)) { H.html(res, 403, errorPage(403, 'Invalid or missing CSRF token. Reload the page and try again.', u, auth.csrfToken(req, res))); return null; }
    if (!limits.settings.hit('u' + u.id, 60, MIN).ok) { H.html(res, 429, errorPage(429, 'Too many changes, slow down.', u, auth.csrfToken(req, res))); return null; }
    return { u, f };
  }
  // Kick OAuth: POST /settings/kick/connect answers with a redirect to Kick's id host, so form-action must allow it
  const kickOrigin = () => { try { return new URL(ctx.chat.cfg.kick.idBase).origin; } catch { return 'https://id.kick.com'; } };
  // Settings page, including Connected accounts (Rumble, Kick, X, AntiSlave). Also used by the Kick OAuth / relay
  // routes in src/chat/routes.js (ctx.renderSettings) to show errors and the one-time relay token.
  function renderSettings(req, res, u, { status = 200, error, flash, relayToken, rumbleNote } = {}) {
    const rumble = readSecret(u, 'rumble'), stripe = readSecret(u, 'stripe');
    const csrf = auth.csrfToken(req, res);
    let accounts = null;
    if (ctx.chat) {
      const st = ctx.chat.statusFor(u.id);
      st.hasRelayToken = !!ctx.chat.chatStore.relayInfo(u.id);
      const rp = ctx.pollers.status(u.id) || {};
      accounts = accountsHtml({ xAuth: ctx.xAuth, ttAuth: ctx.tiktokAuth, xUid: u.id, csrf, status: st, local: cfg.local, kickApp: st.kickApp, base: H.baseUrl(req, cfg), relayToken,
        rumbleHint: rumble === null ? null : rumble === '' ? 'stored, but unreadable - re-enter it' : maskRumbleUrl(rumble), rumble: { state: rp.state, lastError: rp.lastError, note: rumbleNote } });
    }
    H.html(res, status, settingsPage({
      user: u, csrf, settings: store.getSettings(u.id), local: cfg.local, error, flash, accounts, kickLinked: !!(ctx.chat && ctx.chat.chatStore.getKick(u.id)),
      rumbleState: (ctx.pollers.status(u.id) || {}).state,
      overlayUrl: overlayUrl(req, u), webhookUrl: webhookUrl(req, u),
      setup: ctx.onboarding ? ctx.onboarding.forSettings(u, H.baseUrl(req, cfg)) : null,
      extras: require('../timezone').card(store.getProfile(u.id), auth.csrfToken(req, res), require('../views').esc) + (() => {
        const V = require('../views-studio'); const base = H.baseUrl(req, cfg); const prof = store.getProfile(u.id);
        const sel = new URL(req.url, 'http://x').searchParams.get('goal');
        void V; void base; void prof; void sel;
        return '<section class="card" id="overlay-moved"><h2>Overlay &amp; OBS widgets</h2><p class="muted">Everything for your overlay now lives on <a href="/alerts">Alerts</a>, next to the overlay preview: <a href="/alerts#w-chat">all-in-one overlay &amp; chat box</a>, <a href="/alerts#goal">tip goal</a>, <a href="/alerts#leaderboard">leaderboard (top tippers)</a>, <a href="/alerts#viewer-widget">viewer count</a>, <a href="/alerts#w-emotes">emote wall</a> and the <a href="/alerts#obs-dock">OBS chat dock</a>.</p></section>';
      })(),
      pay: (() => {   // per-user payment settings (never echoes keys: hints only)
        const prof = store.getProfile(u.id); const T = ctx.tips; const bad = 'stored, but unreadable - re-enter it';
        const sk = T.readSecret(u.id, 'stripe_key'), pp = T.readSecret(u.id, 'paypal');
        const SC = ctx.stripeConnect;
        const cs = require('../validate').cardSafety(prof);
        const safety = { min: prof.min_amount, max: prof.max_amount, currency: prof.currency, require3ds: cs.require3ds, holdMode: cs.holdMode, holdOver: cs.holdOver };
        return { safety, connect: SC ? { enabled: SC.enabled(), info: SC.info(u.id) } : { enabled: false, info: null }, stripeKeyHint: sk === null ? null : sk === '' ? bad : sk.slice(0, 8) + hint(sk), stripeLink: prof.stripe_link || '',
          paypal: { clientId: prof.paypal_client_id || '', webhookId: prof.paypal_webhook_id || '', mode: prof.paypal_mode, hint: pp === null ? null : pp === '' ? bad : hint(pp),
            webhookUrl: `${H.baseUrl(req, cfg)}/webhook/paypal/${u.webhook_token}`, ready: !!T.paypalCreds(u.id, prof) } };
      })(),
      team: !cfg.local ? { counts: Object.fromEntries(['mod', 'editor', 'admin'].map((r) => [r, store.db.prepare('SELECT COUNT(*) AS n FROM team_members WHERE owner_id = ? AND role = ?').get(u.id, r).n])) } : null,
      rumbleHint: rumble === null ? null : rumble === '' ? 'stored, but unreadable - re-enter it' : maskRumbleUrl(rumble),
      stripeHint: stripe === null ? null : stripe === '' ? 'stored, but unreadable - re-enter it' : 'whsec_' + hint(stripe),
    }), H.csp({ img: ['https://pbs.twimg.com', 'https://*.tiktokcdn.com', 'https://*.tiktokcdn-us.com', 'https://*.tiktokcdn-eu.com', 'https://*.ibyteimg.com', 'https://*.byteimg.com'], form: ['https://x.com', 'https://www.tiktok.com', 'https://id.twitch.tv', 'https://www.twitch.tv', 'https://twitch.tv', 'https://accounts.google.com', ...(ctx.chat ? [kickOrigin()] : []), ...(ctx.stripeConnect ? [ctx.stripeConnect.origin()] : [])] }));
  }
  const back = (res, code) => H.redirect(res, `/settings?saved=${code}`);
  Object.assign(ctx, { requireUser, postForm, renderSettings });   // shared with routes/profile.js and src/chat/routes.js

  return {
    'GET /privacy'(req, res) { H.html(res, 200, require('../views-legal').privacyPage(auth.currentUser(req))); },
    'GET /terms'(req, res) { H.html(res, 200, require('../views-legal').termsPage(auth.currentUser(req), cfg.stripeConnect.feePercent)); },
    'GET /'(req, res) { if (auth.currentUser(req)) return H.redirect(res, '/dashboard', 302); H.html(res, 200, require('../landing').landingPage({ signupEnabled: cfg.signupEnabled })); },

    'GET /dashboard'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const tz = require('../timezone').tzFor(store, u.id);   // channel time zone (same as /api/dashboard/stats)
      const viewers = ctx.chat ? ctx.chat.viewersPayload(u.id) : null;
      const stats = dashboardStats(store, u.id, { tz, platform: String(req.query.get('platform') || 'all'), period: String(req.query.get('period') || 'day'), live: viewers });
      H.html(res, 200, dashboardPage({ user: u, csrf: auth.csrfToken(req, res), overlayUrl: overlayUrl(req, u), status: statusFor(u), alerts: store.recentAlerts(u.id, 30),
        onboarding: ctx.onboarding ? ctx.onboarding.forDashboard(req, u, H.baseUrl(req, cfg)) : null,
        chatPlatforms: ctx.chat ? ctx.chat.chatPlatforms(u.id) : [],
        ...(ctx.tiktokAuth ? { tiktok: ctx.tiktokAuth.counts(u.id), ttState: ctx.tiktokAuth.state(u.id).state } : {}),
        density: ctx.chatDensity ? ctx.chatDensity(u.id) : 'cozy',
        xState: ctx.chat && ctx.chat.xState ? ctx.chat.xState(u.id) : '',
        held: store.listHeldTips(u.id), review: store.listReviewTips(u.id),
        tts: ctx.chat ? ctx.chat.statusFor(u.id).tts : null, stats, filters: PLATFORM_FILTERS, periods: PERIODS, viewers, tz,
        links: ctx.chat ? { items: ctx.chat.chatStore.listLinks(u.id, { limit: 5 }), total: ctx.chat.chatStore.countLinks(u.id) } : null,
        preview: ctx.dashPreview ? ctx.dashPreview.prefsOf(store.getProfile(u.id)) : null,
        mediaOn: !!require('../voices').voiceCfg(store.getProfile(u.id)).media,
        dashLayout: ((store.getProfile(u.id) || {}).ui_prefs || {}).dash || null,
        top: ctx.studio ? ctx.studio.leaderboard(u.id) : store.topSupporters(u.id, 5), topLabel: require('../goal').LB_PERIODS[require('../goal').leaderboardOf(store.getProfile(u.id).ui_prefs).period], goal: ctx.studio ? ctx.studio.goalState(u.id) : null }),
      H.csp({ img: ['https://files.kick.com'], connect: ['ws://localhost:*', 'ws://127.0.0.1:*'], frame: ["'self'", ...require('../dash-preview').PLAYER_FRAMES] }));   // Kick emotes in the live chat; Preview panel players + own overlay
    },
    // Media share moderation: approve = alert plays with the video; reject = alert plays without it (tip is kept).
    async 'POST /tips/review'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const pending = store.getPendingTip(p.u.id, p.f.id);
      if (!pending || !store.claimReviewTip(p.u.id, pending.id)) return H.redirect(res, '/dashboard?review=gone#review', 303);
      ctx.tips.completePending(p.u.id, pending, { amount: pending.amount, currency: pending.currency, source: pending.provider, media: p.f.action === 'approve' ? 'play' : 'drop' });
      return H.redirect(res, `/dashboard?review=${p.f.action === 'approve' ? 'approved' : 'rejected'}#review`, 303);
    },
    // Hold-and-approve queue: approve = capture the authorised card payment and play the alert; decline = cancel (no charge).
    async 'POST /tips/held'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const action = p.f.action === 'approve' ? 'approve' : p.f.action === 'decline' ? 'decline' : '';
      const pending = store.getPendingTip(p.u.id, p.f.id);
      const back = (code) => H.redirect(res, `/dashboard?held=${code}#held`, 303);
      if (!action || !pending || pending.status !== 'held') return back('gone');
      if (!store.claimHeldTip(p.u.id, pending.id, action === 'approve' ? 'approving' : 'declining')) return back('gone');
      const key = pending.stripe_account ? cfg.stripeConnect && cfg.stripeConnect.platformKey : ctx.tips.stripeKey(p.u.id);
      try {
        if (!key) throw Object.assign(new Error('no Stripe key'), { status: 400 });
        const r = await paymentIntentAction({ fetchImpl: ctx.fetchImpl, base: cfg.stripeApiBase, secretKey: key, account: pending.stripe_account || undefined, pi: pending.capture_id, action: action === 'approve' ? 'capture' : 'cancel' });
        if (action === 'approve') {
          ctx.tips.completePending(p.u.id, pending, { amount: pending.amount, currency: pending.currency, source: 'stripe', extIds: ['pi:' + pending.capture_id], media: 'play' });
          return back('approved');
        }
        store.setPendingStatus(p.u.id, pending.id, 'declined');
        return back(r && r.status === 'canceled' ? 'declined' : 'declined');
      } catch (e) {
        const se = e.stripe || {};
        log.warn(`[tip] user ${p.u.id} held ${action} failed: status ${se.status || e.status || '?'}${se.code ? ' code=' + se.code : ''}`);
        // expired / already canceled authorisations can't be captured: drop them from the queue
        if (se.code === 'payment_intent_unexpected_state') { store.setPendingStatus(p.u.id, pending.id, 'failed'); return back('expired'); }
        store.setPendingStatus(p.u.id, pending.id, 'held');
        return back('error');
      }
    },
    'GET /settings'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const code = req.query.get('saved');
      const rn = /^rumble_(ok|ok_live|unverified)$/.test(code || '');
      renderSettings(req, res, u, { flash: FLASH[code] && !rn ? { text: FLASH[code] } : null, rumbleNote: rn ? { kind: code === 'rumble_unverified' ? 'warn' : 'ok', text: FLASH[code] } : null });
    },

    async 'POST /settings/overlay'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const v = validateOverlaySettings(p.f, cfg.maxMessageLen);
      if (v.error) return ctx.renderAlerts(req, res, p.u, { status: 400, error: v.error });   // the form lives on the Alerts tab
      store.saveSettings(p.u.id, v.value);
      ctx.hub.pushConfig(p.u.id);
      ctx.pollers.updateSettings(p.u.id);
      H.redirect(res, '/alerts?saved=overlay#defaults');
    },
    async 'POST /settings/rumble'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'rumble'); ctx.pollers.stopUser(p.u.id); return back(res, 'rumble_removed'); }
      const v = validateRumbleUrl(p.f.url, cfg);
      if (v.error) return renderSettings(req, res, p.u, { status: 400, error: 'Rumble key not saved: see the Rumble card below.', rumbleNote: { kind: 'err', text: v.error } });
      const chk = await checkRumbleUrl(v.value, ctx.pollers.checkFetch);
      if (!chk.ok && chk.reject) {
        log.info(`[settings] user ${p.u.id} Rumble key rejected on save (${chk.error.slice(0, 40)}...)`);
        return renderSettings(req, res, p.u, { status: 400, error: 'Rumble key not saved: see the Rumble card below.', rumbleNote: { kind: 'err', text: chk.error } });
      }
      store.putIntegration(p.u.id, 'rumble', cr.encrypt(v.value, `u${p.u.id}:rumble`));
      ctx.pollers.syncUser(p.u.id);
      log.info(`[settings] user ${p.u.id} updated Rumble connection (${chk.ok ? 'verified' : 'unverified'})`);
      H.redirect(res, `/settings?saved=${chk.ok ? (chk.live ? 'rumble_ok_live' : 'rumble_ok') : 'rumble_unverified'}#rumble`);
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
      if (p.f.which === 'overlay') { store.regenerateOverlayToken(p.u.id); ctx.hub.disconnectUser(p.u.id); return H.redirect(res, '/alerts?saved=overlay_token#overlay'); }
      if (p.f.which === 'webhook') { store.regenerateWebhookToken(p.u.id); return back(res, 'webhook_token'); }
      renderSettings(req, res, p.u, { status: 400, error: 'Unknown item.' });
    },
    async 'POST /settings/password'(req, res) {
      if (cfg.local) return H.redirect(res, '/settings');
      const p = await postForm(req, res); if (!p) return;
      if (!limits.loginFail.blocked('pw:' + p.u.id, 10).ok) return renderSettings(req, res, p.u, { status: 429, error: 'Too many attempts. Try again later.' });
      const hadPassword = !!p.u.password_hash;    // accounts created with "Sign in with Kick" start without one
      if (hadPassword && !(await cr.verifyPassword(String(p.f.current || '').slice(0, 200), p.u.password_hash))) {
        limits.loginFail.hit('pw:' + p.u.id, 10, 15 * MIN);
        return renderSettings(req, res, p.u, { status: 400, error: 'Current password is wrong.' });
      }
      const pw = String(p.f.password || '');
      if (pw.length < 10 || pw.length > 200) return renderSettings(req, res, p.u, { status: 400, error: 'New password must be 10-200 characters.' });
      store.setPasswordHash(p.u.id, await cr.hashPassword(pw));    // also deletes every session of this user
      auth.startSession(req, res, p.u.id);
      back(res, hadPassword ? 'password' : 'password_set');
    },

    // ---- JSON API for the dashboard script ----
    'GET /api/status'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, { ...statusFor(u), recent: store.recentAlerts(u.id, 20) });
    },
    // Replay a stored alert on the connected overlays (like "preview": not stored again, not counted in statistics)
    async 'POST /api/alerts/replay'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.testTip.hit('replay:u' + u.id, 30, MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many replays' }, { 'Retry-After': String(r.retryAfter) });
      const body = await H.readJson(req);
      const a = store.getAlert(u.id, body && body.id);
      if (!a) return H.json(res, 404, { error: 'alert not found' });
      const ev = { platform: a.platform, source: a.source, event_type: a.event_type, donor: a.donor, amount: a.amount, currency: a.currency, message: a.message, gif_id: a.gif_id || '', count: a.count || 0, replay: true };
      if (a.event_type === 'kicks') ev.kicks = a.count || 0;
      H.json(res, 200, { ok: true, ...ctx.hub.preview(u.id, ev) });
    },
    // client error reports (public/static/err-report.js): logged only, never stored; no message content
    async 'POST /api/client-error'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.clientError.hit('u' + u.id, 10, 10 * MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many reports' }, { 'Retry-After': String(r.retryAfter) });
      let b = {}; try { b = (await H.readJson(req)) || {}; } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const clean = (v, n) => String(v || '').replace(/"[^"]*"|'[^']*'/g, '"…"').replace(/[^\x20-\x7e…]/g, '?').slice(0, n);
      const file = /^[A-Za-z0-9._-]{1,40}\.js$/.test(b.file || '') ? b.file : (b.file ? 'other' : '-');
      const page = /^\/[A-Za-z0-9/_-]{0,79}$/.test(b.page || '') ? b.page : '-';
      const ua = clean((req.headers['user-agent'] || '').replace(/\(([^)]*)\)/, (m, x) => '(' + x.split(';').slice(0, 2).join(';') + ')'), 120);
      console.warn(`[client-error] user=${u.id} page=${page} at=${file}:${Number(b.line) | 0}:${Number(b.col) | 0} msg=${clean(b.msg, 200)} ua=${ua}`);
      H.json(res, 200, { ok: true });
    },
    async 'POST /api/desktop/errors'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.clientError.hit('desk:u' + u.id, 30, 10 * MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many reports' }, { 'Retry-After': String(r.retryAfter) });
      let b = {}; try { b = (await H.readJson(req)) || {}; } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const clean = (v, n) => String(v || '')
        .replace(/(bearer\s+)[^\s]+/gi, '$1[redacted]')
        .replace(/((?:token|secret|password|stream[_-]?key|authorization)[=:\s]+)[^\s&"']+/gi, '$1[redacted]')
        .replace(/rtmps?:\/\/\S+/gi, 'rtmp://[redacted]')
        .slice(0, n);
      const events = Array.isArray(b.events) ? b.events.slice(0, 30) : [b];
      for (const row of events) {
        store.addDesktopError(u.id, {
          ts: Number(row && row.at) || Date.now(),
          source: clean(row && row.source, 40) || 'app',
          message: clean(row && row.message, 500),
          stack: clean(row && row.stack, 1500),
        });
      }
      H.json(res, 200, { ok: true, stored: events.length });
    },
    'GET /admin/desktop-errors'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.redirect(res, '/login');
      const rows = store.listDesktopErrors(u.id, 100);
      const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
      const body = `<section class="card"><h1>Desktop errors</h1><p class="muted">Reports from the desktop app for this account. Secrets are redacted before they are stored.</p>${rows.length ? `<table><thead><tr><th>When</th><th>Source</th><th>Message</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${esc(new Date(row.ts).toISOString())}</td><td>${esc(row.source)}</td><td><pre>${esc(row.message)}\n${esc(row.stack)}</pre></td></tr>`).join('')}</tbody></table>` : '<p>No desktop errors yet.</p>'}</section>`;
      H.html(res, 200, require('../views').layout({ title: 'Desktop errors', user: u, csrf: auth.csrfToken(req, res), body, active: 'settings' }));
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
      // Alert style preview per donation type: rant / superchat / kicks / bits look (still a test event)
      const tt = String(body && body.test_type || '');
      if (tt === 'rant') event.event_type = 'rant';
      else if (tt === 'kicks') { event.event_type = 'kicks'; event.amount = Math.max(1, Math.round(Number(event.amount) || 100)); event.currency = 'KICKS'; }
      else if (tt === 'superchat') event.platform = 'youtube';
      else if (tt === 'bits') { event.bits = Math.max(1, Math.round((Number(event.amount) || 1) * 100)); }
      H.json(res, 200, { ok: true, event, ...ctx.hub.publish(u.id, event) });
    },
  };
};
