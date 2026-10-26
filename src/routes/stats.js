'use strict';
// Statistics: /stats (page with inline SVG chart), /api/stats (JSON) and /api/dashboard/stats (dashboard summary).
// All take ?platform=all|rumble|kick|x|antislave|stripe|paypal and ?tz=<minutes east of UTC>.
const H = require('../http');
const { statsPage } = require('../views-stats');
const { computeStats, dashboardStats, svgChart } = require('../stats');
const { esc } = require('../views');

module.exports = function statsRoutes(ctx) {
  const { store, auth } = ctx;
  const opts = (req) => ({ tz: require('../timezone').tzFor(store, auth.currentUser(req).id), platform: String(req.query.get('platform') || 'all') });
  const live = (u) => (ctx.chat ? ctx.chat.viewersPayload(u.id) : null);
  return {
    'GET /stats'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const stats = computeStats(store, u.id, opts(req));
      const RS = require('../stats-reset'); const TP = require('../team-perms'); const csrf = auth.csrfToken(req, res);
      const canReset = !u.team || TP.can(u.team.role, 'team');
      const r = String(req.query.get('reset') || '');
      const flash = r === 'done' ? { kind: 'ok', text: 'Stats reset. You can undo it for 10 minutes.' } : r === 'undone' ? { kind: 'ok', text: 'Last reset undone.' } : r ? { kind: 'err', text: r.slice(0, 160) } : null;
      H.html(res, 200, statsPage({ user: u, csrf, stats, flash, chart: svgChart(stats.daily, stats.currency, esc), reset: RS.resetCard({ csrf, v: store.getProfile(u.id).stats_reset, canReset, esc }) }));
    },
    'GET /api/stats'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, computeStats(store, u.id, opts(req)));
    },
    'GET /api/dashboard/stats'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, dashboardStats(store, u.id, { ...opts(req), period: String(req.query.get('period') || 'day'), live: live(u) }));
    },
  };
};
