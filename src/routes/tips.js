'use strict';
// Public endpoints: tip/profile page (/tip/<username>), checkout (PayPal Orders v2 / Stripe Checkout), PayPal return,
// PayPal webhook (/webhook/paypal/<webhook token>).
const H = require('../http');
const { tipPage, tipResultPage, refundPolicyPage } = require('../views-tips');
const V = require('../validate');
const { validateTipForm, PLATFORMS } = V;
const { createCheckoutSession } = require('../stripe');
const { REQUIRED_WEBHOOK_HEADERS } = require('../paypal');

const USER = '([A-Za-z0-9_-]{3,32})';
const TOKEN = '([A-Za-z0-9_-]{20,100})';
const MIN = 60e3;
const MAX_WEBHOOK_BODY = 256 * 1024;
const PAY_REDIRECT_CSP = ['https://*.paypal.com', 'https://*.stripe.com'];
const EMBED_ORIGINS = ['https://player.kick.com', 'https://rumble.com'];

module.exports = function tipRoutes(ctx) {
  const { cfg, store, auth, limits, log, tips } = ctx;
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  const pageCsp = H.csp({ ...H.GIPHY_CSP, img: [...(H.GIPHY_CSP.img || []), 'https://i.ytimg.com'], media: [...H.GIPHY_CSP.media, 'https://storage.googleapis.com', 'https://*.elevenlabs.io'], form: PAY_REDIRECT_CSP, frame: EMBED_ORIGINS });   // live player iframes: only these origins
  const capturing = new Set();   // pending ids with a capture in flight (double reloads)

  function tipUser(m) {
    const u = store.getUserByUsername(m[1]);
    if (!u) return null;
    const p = store.getProfile(u.id);
    return p.tip_enabled ? { u, p } : null;
  }
  const notFound = (req, res) => H.html(res, 404, require('../views').errorPage(404, 'No tip page here.', auth.currentUser(req)));
  const tooMany = (res, r) => H.json(res, 429, { error: 'too many requests' }, { 'Retry-After': String(r.retryAfter) });

  function payOptions(u, p) {
    return { paypal: !!tips.paypalCreds(u.id, p), stripeCheckout: !!((ctx.stripeConnect && ctx.stripeConnect.accountFor(u.id)) || tips.stripeKey(u.id)), stripeLink: p.stripe_link || '',
      feePct: ctx.stripeConnect && ctx.stripeConnect.accountFor(u.id) ? cfg.stripeConnect.feePercent : 0 };
  }
  // channel usernames this account is connected with (Kick login, username monitors), so the page works without pasted links
  function channels(u) {
    const out = {};
    if (!ctx.chat) return out;
    const acct = ctx.chat.chatStore.getKick(u.id);
    const mons = ctx.chat.chatStore.listMonitors(u.id);
    const km = ctx.chat.monitorInfo(u.id, 'kick'); const rm = ctx.chat.monitorInfo(u.id, 'rumble');
    const kslug = (km && km.slug) || (mons.kick && mons.kick.channel) || (acct && String(acct.username || '').toLowerCase().replace(/_/g, '-'));
    if (kslug && /^[a-z0-9][a-z0-9_-]{1,24}$/.test(kslug)) out.kick = { slug: kslug, url: `https://kick.com/${kslug}` };
    if (mons.rumble && /^(c|user)\/[A-Za-z0-9_-]{1,60}$/.test(mons.rumble.channel)) out.rumble = { url: `https://rumble.com/${(rm && rm.path) || mons.rumble.channel}`, embedId: rm && rm.live && /^v[a-z0-9]{1,12}$/.test(rm.embedId || '') ? rm.embedId : null };
    return out;
  }
  function platforms(u, p, ch) {
    // Real per-platform LIVE status only (same source as the dashboard pills: positive, non-stale API signal).
    // The manual "Show LIVE now" flag never marks a pill live; platforms without live detection show no status badge.
    const auto = ctx.chat ? ctx.chat.liveStatus(u.id) : { rumble: !!(ctx.pollers.status(u.id) || {}).live };
    const mk = (k, url) => ({ key: k, label: PLATFORMS[k].label, url, tracked: Object.prototype.hasOwnProperty.call(auto, k), live: auto[k] === true });
    const list = Object.keys(PLATFORMS).filter((k) => p.links[k]).map((k) => mk(k, p.links[k]));
    for (const k of ['kick', 'rumble']) if (!p.links[k] && ch[k]) list.push(mk(k, ch[k].url));
    // X: live stream title + direct link to the broadcast while live (X Livestream API)
    const xb = ctx.xLive && ctx.xLive.liveInfo(u.id);
    if (xb) { const it = list.find((x) => x.key === 'x') || (xb.share_url ? (list.push(mk('x', xb.share_url)), list[list.length - 1]) : null); if (it) { it.live = true; it.title = xb.title; if (xb.share_url) it.url = xb.share_url; } }
    return require('../platforms').sortPlatforms(list, (x) => x.key);
  }
  // Live player (profile.embed): picks the platform that is live (preference first). Kick: official player from the
  // Kick link / linked login / monitored username. Rumble: validated embed URL, or the monitored channel's live video.
  ctx.tipChannels = (u) => channels(u);      // dashboard Preview panel reuses the channel lookup
  function embedFor(u, p, plats, ch) {
    const e = p.embed || {};
    if (!e.enabled) return { embed: null, offline: null };
    const liveOf = (k) => !!(plats.find((x) => x.key === k) || {}).live;
    const src = {
      kick: () => { const slug = V.kickSlugFromUrl(p.links.kick || '') || (ch.kick && ch.kick.slug); return slug ? `https://player.kick.com/${encodeURIComponent(slug)}?autoplay=true&muted=true` : null; },
      rumble: () => { const r = V.rumbleEmbedUrl(e.rumbleUrl); if (r.value) return r.value; return ch.rumble && ch.rumble.embedId ? `https://rumble.com/embed/${ch.rumble.embedId}/` : null; },
    };
    const order = e.platform === 'rumble' ? ['rumble', 'kick'] : ['kick', 'rumble'];
    const label = { kick: 'Kick', rumble: 'Rumble' };
    for (const k of order) { if (liveOf(k)) { const s = src[k](); if (s) return { embed: { platform: k, label: label[k], live: true, src: s }, offline: null }; } }
    if (e.show === 'always') for (const k of order) { const s = src[k](); if (s) return { embed: { platform: k, label: label[k], live: false, src: s }, offline: null }; }
    return { embed: null, offline: { links: plats.filter((x) => x.key === 'kick' || x.key === 'rumble').map((x) => ({ label: x.label, url: x.url })) } };
  }
  async function render(req, res, { u, p }, { status = 200, error, flash, values } = {}) {
    const voices = ctx.voices ? await ctx.voices.enabled(u.id, p).catch(() => []) : [];
    const viewer = auth.currentRealUser ? auth.currentRealUser(req) : auth.currentUser(req);
    const ch = channels(u);
    const plats = platforms(u, p, ch);
    const { embed, offline } = embedFor(u, p, plats, ch);
    H.html(res, status, tipPage({
      u, p, csrf: auth.csrfToken(req, res), platforms: plats, embed, offline,
      audience: ctx.audience ? ctx.audience.cached(u.id, p.audience) : null, pay: payOptions(u, p), error, flash, values,
      chatPlatforms: ctx.chat && ctx.chat.publicChat ? ctx.chat.chatPlatforms(u.id) : [],
      goal: (() => { const g = ctx.studio ? ctx.studio.goalState(u.id) : null; return g && g.target && g.on_tip ? g : null; })(),
      recent: p.show_recent ? store.recentTips(u.id, 10) : null, top: p.show_top ? (ctx.studio ? ctx.studio.leaderboard(u.id) : store.topSupporters(u.id, 5)) : null,
      maxMessageLen: Math.min(cfg.maxMessageLen, 300), voices, viewer: viewer ? { username: viewer.username } : null,
    }), pageCsp);
  }
  const result = (res, t, status, title, text, kind) => H.html(res, status, tipResultPage({ ...t, title, text, kind }));

  // GET /voice-sample/<voice id>: free voice preview (cached, same text for everyone)
  ctx.addDynamic('GET', /^\/voice-sample\/([a-z]{2,20})$/, async (req, res, m) => {
    const r = limits.tipPage.hit('ip:' + ip(req), 120, MIN);
    if (!r.ok) return tooMany(res, r);
    try {
      const a = ctx.voices && await ctx.voices.sample(m[1]);
      if (!a) return H.json(res, 404, { error: 'no sample' });
      H.send(res, 200, a.data, { 'Content-Type': a.mime, 'Cache-Control': 'public, max-age=86400' });
    } catch (e) { log.warn('[voices] sample failed: ' + e.message); H.json(res, 503, { error: 'voice engine unavailable' }); }
  });
  ctx.addDynamic('GET', /^\/refund-policy$/, (req, res) => H.html(res, 200, refundPolicyPage(cfg.stripeConnect.feePercent)));
  // GET /tip/<username>
  ctx.addDynamic('GET', new RegExp(`^/tip/${USER}$`), async (req, res, m) => {
    const r = limits.tipPage.hit('ip:' + ip(req), 120, MIN);
    if (!r.ok) return tooMany(res, r);
    const t = tipUser(m); if (!t) return notFound(req, res);
    const q = req.query;
    const flash = q.get('thanks') === 'held' ? { text: `Thank you! Your card is authorised. It is only charged once ${t.p.display_name || t.u.username} approves the tip.` }
      : q.get('thanks') === 'stripe' ? { text: 'Thank you! Your tip will show on stream once Stripe confirms the payment.' }
      : q.get('cancelled') ? { kind: 'err', text: 'Payment cancelled. Nothing was charged.' } : null;
    if (ctx.audience) await ctx.audience.forProfile(t.u.id, t.p.audience);   // fills the 10-minute cache
    render(req, res, t, { flash });
  });

  // GET /tip/<username>/chat.json?after=<ts>: read-only public multi-platform chat for the tip page (polled, same origin)
  ctx.addDynamic('GET', new RegExp(`^/tip/${USER}/chat\\.json$`), (req, res, m) => {
    const r = limits.tipPage.hit('chat:' + ip(req), 240, MIN);
    if (!r.ok) return tooMany(res, r);
    const t = tipUser(m); if (!t || !ctx.chat) return notFound(req, res);
    const after = Math.max(0, Number(req.query.get('after')) || 0);
    H.json(res, 200, { platforms: ctx.chat.chatPlatforms(t.u.id), msgs: ctx.chat.publicChat(t.u.id, after) }, { 'Cache-Control': 'no-store' });
  });

  // GET /tip/<username>/theme.css : accent color without inline styles (CSP)
  ctx.addDynamic('GET', new RegExp(`^/tip/${USER}/theme\\.css$`), (req, res, m) => {
    const u = store.getUserByUsername(m[1]);
    const css = require('../appearance').themeCss(u ? store.getProfile(u.id) : {});
    H.send(res, 200, css, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' });
  });

  // POST /tip/<username>/checkout : validate, store the pending tip, redirect to PayPal / Stripe
  ctx.addDynamic('POST', new RegExp(`^/tip/${USER}/checkout$`), async (req, res, m) => {
    const t = tipUser(m); if (!t) return notFound(req, res);
    if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) return H.json(res, 415, { error: 'unsupported content type' });
    const f = await H.readForm(req, 8 * 1024);
    if (!auth.csrfOk(req, res, f._csrf)) return render(req, res, t, { status: 403, error: 'Your session expired. Please try again.' });
    const rIp = limits.checkout.hit('ip:' + ip(req), 10, 10 * MIN);
    if (!rIp.ok) return render(req, res, t, { status: 429, error: 'Too many attempts. Please wait a few minutes.' });
    const rUser = limits.checkout.hit('u:' + t.u.id, 120, 60 * MIN);
    if (!rUser.ok) return render(req, res, t, { status: 429, error: 'This tip page is busy. Please try again later.' });
    if (f.website) return render(req, res, t, { status: 400, error: 'Please try again.' });   // honeypot
    const me = auth.currentRealUser ? auth.currentRealUser(req) : auth.currentUser(req);
    const voiceSet = ctx.voices ? new Set((await ctx.voices.enabled(t.u.id, t.p)).map((x) => x.id)) : new Set();
    const v = validateTipForm(f, t.p, cfg.maxMessageLen, { voices: voiceSet, verifiedName: me ? me.username : '' });
    if (v.error) return render(req, res, t, { status: 400, error: v.error, values: f });
    if (v.value.tip_type === 'media' && ctx.mediaShare) { const why = await ctx.mediaShare.blocked(t.p, v.value.media); if (why) return render(req, res, t, { status: 400, error: why, values: f }); }
    const tip = v.value; const base = H.baseUrl(req, cfg);
    const name = t.p.display_name || t.u.username;
    const pageUrl = `${base}/tip/${t.u.username}`;
    try {
      if (tip.provider === 'paypal') {
        const creds = tips.paypalCreds(t.u.id, t.p);
        if (!creds) return render(req, res, t, { status: 400, error: 'PayPal is not available on this page.', values: f });
        const id = store.createPendingTip(t.u.id, { ...tip, currency: t.p.currency });
        let order;
        try {
          order = await ctx.paypal.createOrder(creds, { pendingId: id, amount: tip.amount, currency: t.p.currency, description: `Tip for ${name}`,
            returnUrl: `${pageUrl}/paypal/return?tip=${id}`, cancelUrl: `${pageUrl}?cancelled=1`, brandName: name });
        } catch (e) { store.setPendingStatus(t.u.id, id, 'failed'); throw e; }
        store.setPendingOrder(t.u.id, id, order.orderId);
        return H.redirect(res, order.approveUrl);
      }
      // Prefer Stripe Connect (direct charge on the streamer's connected account, platform key); else the streamer's own key.
      const conn = ctx.stripeConnect && ctx.stripeConnect.accountFor(t.u.id);
      const key = conn ? cfg.stripeConnect.platformKey : tips.stripeKey(t.u.id);
      if (!key) return render(req, res, t, { status: 400, error: 'Card payments are not available on this page.', values: f });
      const id = store.createPendingTip(t.u.id, { ...tip, currency: t.p.currency });
      const hold = V.holdFor(t.p, tip.amount);
      const feePct = conn ? cfg.stripeConnect.feePercent : 0;
      const coverFee = feePct > 0 && f.cover_fee === '1';
      let s;
      try {
        s = await createCheckoutSession({ fetchImpl: ctx.fetchImpl, base: cfg.stripeApiBase, secretKey: key, account: conn ? conn.account : undefined, appFeePercent: feePct, coverFee, pendingId: id, amount: tip.amount, currency: t.p.currency,
          productName: `Tip for ${name}`, donor: tip.donor, message: tip.message, gifId: tip.gif_id, successUrl: `${pageUrl}?thanks=${hold ? 'held' : 'stripe'}`, cancelUrl: `${pageUrl}?cancelled=1`, hold, require3ds: V.cardSafety(t.p).require3ds, username: t.u.username });
      } catch (e) { store.setPendingStatus(t.u.id, id, 'failed'); throw e; }
      store.setPendingOrder(t.u.id, id, s.sessionId);
      if (s.feeMinor) store.db.prepare('UPDATE pending_tips SET fee = ?, fee_covered = ? WHERE id = ?').run(require('../stripe').minorToMajor(s.feeMinor, t.p.currency), s.covered ? 1 : 0, id);
      return H.redirect(res, s.url);
    } catch (e) {
      // server log: provider, HTTP status and Stripe/PayPal error type/code only (never keys or donor data)
      const se = e.stripe || {};
      log.warn(`[tip] user ${t.u.id} ${tip.provider}${tip.provider === 'stripe' && ctx.stripeConnect && ctx.stripeConnect.accountFor(t.u.id) ? ' (connect)' : ''} checkout failed: status ${se.status || e.status || '?'}${se.type ? ' type=' + se.type : ''}${se.code ? ' code=' + se.code : ''}${e.issue ? ' issue=' + e.issue : ''}${!se.status && !e.issue ? ' (' + String(e.message).slice(0, 80) + ')' : ''}`);
      const prov = tip.provider === 'paypal' ? 'PayPal' : 'Stripe';
      const me = auth.currentRealUser ? auth.currentRealUser(req) : null;
      const auth4xx = (se.status || e.status) >= 400 && (se.status || e.status) < 500;
      // the streamer looking at their own page gets the real reason + where to fix it
      const ownerMsg = me && me.id === t.u.id ? ` Streamer: ${prov} said: ${se.hint || se.message || e.message}. Check Settings > Payments ("Test ${prov} connection").` : '';
      return render(req, res, t, { status: 502, error: `${auth4xx ? `${prov} checkout is not available on this page right now` : `${prov} is not reachable right now`}. Nothing was charged; please try again later.${ownerMsg}`, values: f });
    }
  });

  // GET /tip/<username>/paypal/return?tip=<pending id>  (PayPal redirects here after approval; we capture server-side
  // using the order id stored with the pending tip, never the query string's token)
  ctx.addDynamic('GET', new RegExp(`^/tip/${USER}/paypal/return$`), async (req, res, m) => {
    const r = limits.tipPage.hit('ip:' + ip(req), 120, MIN);
    if (!r.ok) return tooMany(res, r);
    const t = tipUser(m); if (!t) return notFound(req, res);
    const pending = store.getPendingTip(t.u.id, req.query.get('tip'));
    if (!pending || pending.provider !== 'paypal' || !pending.order_id) return result(res, t, 404, 'Tip not found', 'This payment link is not valid any more.', 'err');
    if (pending.status === 'captured' || pending.status === 'alerted') return result(res, t, 200, 'Thank you!', 'Your tip was received and will show on stream.');
    if (pending.status === 'failed') return result(res, t, 400, 'Payment failed', 'This payment could not be completed. Nothing was charged.', 'err');
    const creds = tips.paypalCreds(t.u.id, t.p);
    if (!creds) return result(res, t, 503, 'Payment pending', 'PayPal is not configured right now; the streamer has been unable to capture this payment.', 'err');
    if (capturing.has(pending.id)) return result(res, t, 202, 'Processing', 'Your payment is being processed. You can close this page.');
    capturing.add(pending.id);
    try {
      const c = await ctx.paypal.captureOrder(creds, pending.order_id, `cap-${pending.id}`);
      if (c.captureId) store.setPendingCaptured(t.u.id, pending.id, c.captureId);
      if (c.status === 'COMPLETED') {
        // With a webhook id configured the verified webhook raises the alert; without one, the capture response
        // (server-to-server, authenticated) does. Either way a pending tip alerts at most once.
        if (!creds.webhookId) tips.completePending(t.u.id, pending, { amount: c.amount, currency: c.currency, source: 'paypal', extIds: [c.captureId && 'pp_cap:' + c.captureId] });
        return result(res, t, 200, 'Thank you!', 'Your tip was received and will show on stream in a moment.');
      }
      if (c.status === 'PENDING') return result(res, t, 200, 'Payment pending', 'PayPal is still processing your payment. Your tip shows on stream once PayPal completes it.');
      store.setPendingStatus(t.u.id, pending.id, 'failed');
      return result(res, t, 400, 'Payment not completed', 'PayPal did not complete this payment. Nothing was charged.', 'err');
    } catch (e) {
      log.warn(`[paypal] user ${t.u.id} capture failed: ${e.message}`);
      return result(res, t, 502, 'Payment not completed', 'We could not confirm the payment with PayPal. If you were charged, the tip still shows once PayPal confirms it.', 'err');
    } finally { capturing.delete(pending.id); }
  });

  // POST /webhook/paypal/<webhook token>: PAYMENT.CAPTURE.COMPLETED, verified with THIS user's credentials
  const tokenBlocked = (req) => !limits.badToken.blocked(ip(req), 30).ok;
  ctx.addDynamic('POST', new RegExp(`^/webhook/paypal/${TOKEN}$`), async (req, res, m) => {
    if (tokenBlocked(req)) return H.json(res, 429, { error: 'too many requests' });
    const user = store.getUserByWebhookToken(m[1]);
    if (!user) { limits.badToken.hit(ip(req), 30, MIN); return H.json(res, 404, { error: 'not found' }); }
    if (!limits.webhook.hit('u' + user.id, 300, MIN).ok) return H.json(res, 429, { error: 'rate limited' });
    const creds = tips.paypalCreds(user.id);
    if (!creds || !creds.webhookId) return H.json(res, 503, { error: 'paypal not configured for this account' });
    const raw = await H.readRaw(req, MAX_WEBHOOK_BODY);
    if (REQUIRED_WEBHOOK_HEADERS.some((h) => !req.headers[h] || String(req.headers[h]).length > 500)) return H.json(res, 400, { error: 'missing PayPal signature headers' });
    let evt;
    try { evt = JSON.parse(raw.toString('utf8')); } catch { return H.json(res, 400, { error: 'invalid JSON' }); }
    if (!evt || typeof evt !== 'object' || typeof evt.id !== 'string') return H.json(res, 400, { error: 'not a webhook event' });
    let ok;
    try { ok = await ctx.paypal.verifyWebhook(creds, { headers: req.headers, rawBody: raw, webhookId: creds.webhookId }); } catch (e) {
      log.warn(`[paypal] user ${user.id} webhook verification call failed: ${e.message}`);
      return H.json(res, 502, { error: 'verification unavailable' });   // non-2xx: PayPal retries
    }
    if (!ok) return H.json(res, 400, { error: 'bad signature' });
    if (evt.event_type !== 'PAYMENT.CAPTURE.COMPLETED') return H.json(res, 200, { ok: true, ignored: 'event type' });
    const cap = evt.resource || {};
    if (cap.status && cap.status !== 'COMPLETED') return H.json(res, 200, { ok: true, ignored: `status=${cap.status}` });
    if (store.markProcessed(user.id, ['pp_evt:' + evt.id])) return H.json(res, 200, { ok: true, duplicate: true });
    const pending = store.getPendingTip(user.id, cap.custom_id);
    if (!pending || pending.provider !== 'paypal') return H.json(res, 200, { ok: true, ignored: 'no matching tip' });
    const amount = cap.amount ? Number(cap.amount.value) : NaN;
    const out = tips.completePending(user.id, pending, { amount: Number.isFinite(amount) ? amount : undefined, currency: cap.amount && cap.amount.currency_code, source: 'paypal', extIds: [cap.id && 'pp_cap:' + cap.id] });
    if (cap.id) store.setPendingCaptured(user.id, pending.id, String(cap.id).slice(0, 40));
    H.json(res, 200, { ok: true, ...out });
  });

  return {};
};
