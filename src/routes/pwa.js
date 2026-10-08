'use strict';
// Installable web app: manifest, service worker (served from / so its scope covers the whole app) and the offline
// fallback page. All three are public and contain no user data. The service worker itself (public/sw.js) caches only
// the static shell (/static/*, the offline page) and never API, auth, webhook, overlay or page responses.
const fs = require('fs');
const path = require('path');
const H = require('../http');
const { layout } = require('../views');

const SW_FILE = path.join(__dirname, '..', '..', 'public', 'sw.js');
const VERSION = require('../../package.json').version;
const { BUILD_ID } = require('../build');

const MANIFEST = {
  name: 'Off-Brand Stream Tools',
  short_name: 'Stream Tools',
  description: 'Live command center for streamers: combined chat, alerts, TTS controls, viewer counts and stats.',
  id: '/dashboard',
  start_url: '/dashboard',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  background_color: '#0f1117',
  theme_color: '#0f1117',
  icons: [
    { src: '/static/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/static/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/static/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

module.exports = function pwaRoutes() {
  let sw = null;
  return {
    'GET /manifest.webmanifest'(req, res) {
      H.send(res, 200, JSON.stringify(MANIFEST), { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    },
    'GET /sw.js'(req, res) {
      if (!sw) sw = fs.readFileSync(SW_FILE, 'utf8').replace(/__VERSION__/g, `${VERSION}-${BUILD_ID}`).replace(/__BUILD__/g, BUILD_ID);
      H.send(res, 200, sw, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
    },
    'GET /offline'(req, res) {
      H.html(res, 200, layout({ title: 'Offline', body: '<section class="card narrow"><h1>You are offline</h1><p class="muted">Off-Brand Stream Tools needs a connection to your server. Check your network (or that the app is running) and try again.</p><p><a class="btn" href="/dashboard">Retry</a></p></section>' }));
    },
    'GET /favicon.ico'(req, res) { H.redirect(res, '/static/icon-192.png', 301); },
  };
};
module.exports.MANIFEST = MANIFEST;
