'use strict';
// Logged-in pages (dashboard / settings) and the landing redirect.
const { html, redirect } = require('../http');
const { layout } = require('../views');

module.exports = function pageRoutes(ctx) {
  const { auth } = ctx;
  return {
    'GET /'(req, res) { redirect(res, auth.currentUser(req) ? '/dashboard' : '/login', 302); },
    'GET /dashboard'(req, res) {
      const user = auth.currentUser(req);
      if (!user) return redirect(res, '/login', 302);
      html(res, 200, layout({ title: 'Dashboard', user, csrf: auth.csrfToken(req, res), body: '<section class="card"><h1>Dashboard</h1></section>' }));
    },
  };
};
