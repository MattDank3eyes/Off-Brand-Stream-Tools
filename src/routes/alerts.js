'use strict';
// Alerts tab (/alerts; /settings/alerts still works): overlay URL, alert types + per-type test, default card/TTS,
// GIPHY, custom alert rules (create / edit / delete) and "preview on overlay". The default-card form posts to
// /settings/overlay, alert types to /settings/chat (section=alerts); both come back here.
const H = require('../http');
const { alertsPage, ALERT_TYPES } = require('../views-alerts');
const { errorPage } = require('../views');
const { validateRule, MAX_RULES } = require('../rules');
const { validateGiphySettings } = require('../validate');

const MIN = 60e3;
const FLASH = { viewers: 'Viewer count widget saved.', chat_overlay: 'Chat box saved.', emote_wall: 'Emote wall saved.', studio: 'Overlay saved.', goal: 'Tip goal saved.', goal_new: 'New goal created.', goal_deleted: 'Goal deleted.', goal_active: 'Goal is now active.', goal_reset: 'Goal progress reset.', leaderboard: 'Leaderboard saved.', rule: 'Alert rule saved.', rule_deleted: 'Alert rule deleted.', overlay: 'Alert defaults saved.', types: 'Alert types saved.', giphy: 'GIPHY settings saved.', style: 'Alert style saved. Connected overlays updated.',
  overlay_token: 'New overlay URL created. Update it in OBS; the old one stopped working.' };
// sample events for the per-type test buttons (sent to connected overlays only: never stored or counted)
const SAMPLE = {
  tip: { donor: 'TestDonor', amount: 5, count: 0, message: 'Great stream, keep it up!' },
  rant: { donor: 'TestRanter', amount: 10, count: 0, message: 'This is a test rant.' },
  follow: { donor: 'TestFollower', amount: 0, count: 0, message: '' },
  sub: { donor: 'TestSubscriber', amount: 0, count: 1, message: '' },
  gift_sub: { donor: 'TestGifter', amount: 0, count: 5, message: '' },
  kicks: { donor: 'TestKicker', amount: 0, count: 500, message: 'Test KICKs!' },
  raid: { donor: 'TestRaider', amount: 0, count: 42, message: '' },
};

module.exports = function alertRoutes(ctx) {
  const { store, auth, limits } = ctx;
  const flashFrom = (req) => { const c = req.query.get('saved'); return FLASH[c] ? { text: FLASH[c] } : null; };
  const giphyFor = (p) => (p.giphy_key ? { key: p.giphy_key, rating: p.giphy_rating } : null);
  const back = (res, page, code) => H.redirect(res, `${page}?saved=${code}`);
  const jsonGuard = (req, res) => ctx.jsonGuard(req, res);
  function renderAlerts(req, res, u, { status = 200, error, flash, edit } = {}) {
    // saved Vertical viewer widget with a short layout box (saved before this existed): fix the box once
    try { if (ctx.chat && ctx.studio && ctx.studio.fitViewerBox) { const vw = ctx.chat.getSettings(u.id).viewerWidget; if (vw.layout === 'vertical') ctx.studio.fitViewerBox(u.id, 'vertical'); } } catch { /* keep the page up */ }
    const profile = store.getProfile(u.id);
    H.html(res, status, alertsPage({
      safetyHtml: require('../safety').card({ csrf: auth.csrfToken(req, res), s: require('../safety').safetyOf(profile.ui_prefs), esc: require('../views').esc }),
      studioLayout: require('../studio').layoutOf(profile.overlay_cfg), goal: ctx.studio ? ctx.studio.goalState(u.id) : null, alertStyle: profile.alert_style, currency: profile.currency || 'USD',
      user: u, csrf: auth.csrfToken(req, res), rules: store.listRules(u.id), library: store.listMedia(u.id), edit, giphy: giphyFor(profile),
      error, flash, overlays: ctx.hub.overlayCount(u.id), overlayUrl: `${H.baseUrl(req, ctx.cfg)}/overlay/${u.overlay_token}`,
      viewerWidget: ctx.chat ? ctx.chat.getSettings(u.id).viewerWidget : null,
      widgetPanels: (() => {
        const csrf = auth.csrfToken(req, res); const esc = require('../views').esc; const hid = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
        const base = H.baseUrl(req, ctx.cfg); const token = u.overlay_token; const CV = require('../chat/views'); const VS = require('../views-studio');
        const cs = ctx.chat ? ctx.chat.getSettings(u.id) : null; const sel = req.query.get('goal');
        return {
          alerts: `<p class="muted">How alerts look and which events pop up: <a href="#style">Alert style</a> &middot; <a href="#types">Alert types</a> &middot; <a href="#rules">Custom alerts</a> &middot; <a href="#defaults">Default card &amp; voice</a>.</p>`,
          chat: (cs ? CV.chatOverlayPanel({ hidden: hid, o: cs.overlay, base, token }) : '') + VS.studioCard({ csrf, base, token, layout: require('../studio').layoutOf(profile.overlay_cfg) }) + VS.dockCard({ base, token }),
          media: `<p class="muted">Paid media share (viewers tip to play a YouTube video or Twitch clip) is turned on and priced in <a href="/settings/profile#media-share">Profile &rarr; Media share</a>; uploads live in <a href="/settings/media">Media</a>. Approve or skip requests on the <a href="/dashboard">Dashboard</a>.</p>`,
          goal: VS.goalCard({ csrf, goals: require('../goal').goalsOf(profile.goal), state: ctx.studio.goalState(u.id), selected: sel }),
          viewers: cs ? CV.viewerWidgetCard({ hidden: hid, w: cs.viewerWidget, base, token }) : '',
          emotes: cs ? CV.emoteWallPanel({ hidden: hid, e: cs.emoteWall, base, token }) : '',
          top: VS.leaderboardCard({ csrf, lb: require('../goal').leaderboardOf(profile.ui_prefs) }),
          recent: '<p class="muted">Shows your latest tips, follows, subs and KICKs. Place and size it in the layout above; no other options.</p>',
        };
      })(),
      viewerWidgetHtml: ctx.chat ? require('../chat/views').viewerWidgetCard({ hidden: `<input type="hidden" name="_csrf" value="${require('../views').esc(auth.csrfToken(req, res))}">`, w: ctx.chat.getSettings(u.id).viewerWidget, base: H.baseUrl(req, ctx.cfg), token: u.overlay_token }) : '',
      settings: store.getSettings(u.id), kickAlerts: ctx.chat ? ctx.chat.getSettings(u.id).kickAlerts : null,
      profile: { gifs_enabled: profile.gifs_enabled, giphy_key: profile.giphy_key, giphy_rating: profile.giphy_rating }, maxLen: ctx.cfg.maxMessageLen,
    }), H.csp(H.GIPHY_CSP));
  }
  ctx.renderAlerts = renderAlerts;    // used by /settings/overlay, /settings/regenerate and /settings/chat (section=alerts)
  function showAlerts(req, res) {
    const u = ctx.requireUser(req, res); if (!u) return;
    const editId = req.query.get('edit');
    const edit = editId ? store.getRule(u.id, editId) : null;
    if (editId && !edit) return H.html(res, 404, errorPage(404, 'Alert rule not found.', u, auth.csrfToken(req, res)));
    renderAlerts(req, res, u, { flash: flashFrom(req), edit });
  }

  return {
    'GET /alerts': showAlerts,
    'GET /settings/alerts': showAlerts,      // old address (bookmarks, docs)
    async 'POST /settings/alerts'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const id = p.f.id ? Number(p.f.id) : null;
      const existing = id ? store.getRule(p.u.id, id) : null;
      if (id && !existing) return H.html(res, 404, errorPage(404, 'Alert rule not found.', p.u, auth.csrfToken(req, res)));
      const v = validateRule(p.f, { store, userId: p.u.id });
      if (v.error) return renderAlerts(req, res, p.u, { status: 400, error: v.error, edit: existing ? { ...existing, ...p.f, id } : null });
      if (!id && store.countRules(p.u.id) >= MAX_RULES) return renderAlerts(req, res, p.u, { status: 400, error: `Up to ${MAX_RULES} alert rules.` });
      store.saveRule(p.u.id, { ...v.value, id });
      ctx.hub.pushConfig(p.u.id);
      back(res, '/alerts', 'rule');
    },
    async 'POST /settings/alerts/delete'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const rule = store.getRule(p.u.id, p.f.id);
      if (!rule || !store.deleteRule(p.u.id, rule.id)) return H.html(res, 404, errorPage(404, 'Alert rule not found.', p.u, auth.csrfToken(req, res)));
      ctx.hub.pushConfig(p.u.id);
      back(res, '/alerts', 'rule_deleted');
    },
    async 'POST /settings/alert-style'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = require('../alert-style').validateStyle(p.f, { ownsSound: (id) => { const m = store.mediaMeta(id); return !!m && m.user_id === p.u.id && m.kind === 'sound'; }, ownsImage: (id) => { const m = store.mediaMeta(id); return !!m && m.user_id === p.u.id && m.kind === 'image'; } });
      if (v.error) return renderAlerts(req, res, p.u, { status: 400, error: v.error });
      store.updateProfile(p.u.id, { alert_style: v.value });
      ctx.hub.pushConfig(p.u.id);
      H.redirect(res, '/alerts?saved=style#style');
    },
    async 'POST /settings/giphy'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = validateGiphySettings(p.f);
      if (v.error) return renderAlerts(req, res, p.u, { status: 400, error: v.error });
      store.updateProfile(p.u.id, v.value);
      ctx.hub.pushConfig(p.u.id);            // the overlay loads rule GIFs with this key
      H.redirect(res, '/alerts?saved=giphy#giphy-card');
    },
    // Per-type test button: a sample event to connected overlays (the overlay picks the matching rule). Not stored.
    async 'POST /api/alerts/test'(req, res) {
      const u = jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      const r = limits.testTip.hit('u' + u.id, 20, MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many tests' }, { 'Retry-After': String(r.retryAfter) });
      const body = await H.readJson(req);
      const type = String(body.event_type || '');
      if (!ALERT_TYPES.some((t) => t.type === type)) return H.json(res, 400, { error: 'unknown alert type' });
      const x = SAMPLE[type];
      const ev = { platform: 'preview', source: 'test', event_type: type, donor: x.donor, amount: x.amount, count: x.count, currency: store.getProfile(u.id).currency || 'USD', message: x.message, gif_id: '', test: true };
      if (type === 'kicks') ev.kicks = x.count;
      H.json(res, 200, { ok: true, ...ctx.hub.preview(u.id, ev) });
    },
    async 'POST /api/alerts/preview'(req, res) {
      const u = jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      const r = limits.testTip.hit('u' + u.id, 20, MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many previews' }, { 'Retry-After': String(r.retryAfter) });
      const body = await H.readJson(req);
      const rule = store.getRule(u.id, body.rule_id);
      if (!rule) return H.json(res, 404, { error: 'rule not found' });
      const money = rule.event_type === 'tip' || rule.event_type === 'rant';
      const count = rule.event_type === 'kicks' ? Math.max(100, Math.round(rule.min_amount)) : rule.event_type === 'gift_sub' ? Math.max(1, Math.round(rule.min_amount)) : rule.event_type === 'sub' ? 1 : rule.event_type === 'raid' ? Math.max(1, Math.round(rule.min_amount)) : 0;
      const ev = { platform: 'preview', source: 'preview', event_type: rule.event_type, donor: 'PreviewDonor', amount: money ? Math.max(rule.min_amount, 5) : 0, count,
        currency: store.getProfile(u.id).currency, message: 'This is a preview of your alert.', gif_id: '', rule_id: rule.id };
      H.json(res, 200, { ok: true, ...ctx.hub.preview(u.id, ev) });
    },

  };
};
