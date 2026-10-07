'use strict';
// Tip statistics: /stats (page with inline SVG chart) and /api/stats (JSON).
const H = require('../http');
const { statsPage } = require('../views-stats');
const { computeStats, svgChart } = require('../stats');
const { esc } = require('../views');

module.exports = function statsRoutes(ctx) {
  const { store, auth } = ctx;
  return {
    'GET /stats'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const stats = computeStats(store, u.id, { tz: parseInt(req.query.get('tz') || '0', 10) });
      H.html(res, 200, statsPage({ user: u, csrf: auth.csrfToken(req, res), stats, chart: svgChart(stats.daily, stats.currency, esc) }));
    },
    'GET /api/stats'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, computeStats(store, u.id, { tz: parseInt(req.query.get('tz') || '0', 10) }));
    },
  };
};
