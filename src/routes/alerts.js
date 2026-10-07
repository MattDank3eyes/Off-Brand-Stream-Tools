'use strict';
// Settings -> Alerts: custom alert rules (create / edit / delete) and "preview on overlay".
const H = require('../http');
const { alertsPage } = require('../views-alerts');
const { errorPage } = require('../views');
const { validateRule, MAX_RULES } = require('../rules');

const MIN = 60e3;
const FLASH = { rule: 'Alert rule saved.', rule_deleted: 'Alert rule deleted.' };

module.exports = function alertRoutes(ctx) {
  const { store, auth, limits } = ctx;
  const flashFrom = (req) => { const c = req.query.get('saved'); return FLASH[c] ? { text: FLASH[c] } : null; };
  const giphyFor = (p) => (p.giphy_key ? { key: p.giphy_key, rating: p.giphy_rating } : null);
  const back = (res, page, code) => H.redirect(res, `${page}?saved=${code}`);
  const jsonGuard = (req, res) => ctx.jsonGuard(req, res);
  function renderAlerts(req, res, u, { status = 200, error, flash, edit } = {}) {
    H.html(res, status, alertsPage({
      user: u, csrf: auth.csrfToken(req, res), rules: store.listRules(u.id), library: store.listMedia(u.id), edit, giphy: giphyFor(store.getProfile(u.id)),
      error, flash, overlays: ctx.hub.overlayCount(u.id),
    }), H.csp(H.GIPHY_CSP));
  }

  return {
    'GET /settings/alerts'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const editId = req.query.get('edit');
      const edit = editId ? store.getRule(u.id, editId) : null;
      if (editId && !edit) return H.html(res, 404, errorPage(404, 'Alert rule not found.', u, auth.csrfToken(req, res)));
      renderAlerts(req, res, u, { flash: flashFrom(req), edit });
    },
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
      back(res, '/settings/alerts', 'rule');
    },
    async 'POST /settings/alerts/delete'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const rule = store.getRule(p.u.id, p.f.id);
      if (!rule || !store.deleteRule(p.u.id, rule.id)) return H.html(res, 404, errorPage(404, 'Alert rule not found.', p.u, auth.csrfToken(req, res)));
      ctx.hub.pushConfig(p.u.id);
      back(res, '/settings/alerts', 'rule_deleted');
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
      const count = rule.event_type === 'kicks' ? Math.max(100, Math.round(rule.min_amount)) : rule.event_type === 'gift_sub' ? Math.max(1, Math.round(rule.min_amount)) : rule.event_type === 'sub' ? 1 : 0;
      const ev = { platform: 'preview', source: 'preview', event_type: rule.event_type, donor: 'PreviewDonor', amount: money ? Math.max(rule.min_amount, 5) : 0, count,
        currency: store.getProfile(u.id).currency, message: 'This is a preview of your alert.', gif_id: '', rule_id: rule.id };
      H.json(res, 200, { ok: true, ...ctx.hub.preview(u.id, ev) });
    },

  };
};
