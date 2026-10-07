'use strict';
// Off-Brand Stream Tools service worker (version __VERSION__).
// Caches ONLY the static shell: /static/* files and the /offline page. Pages, /api/*, login/logout, webhooks,
// overlays, media and WebSocket/SSE traffic always go to the network and are never stored.
const CACHE = 'obst-shell-__VERSION__';
const SHELL = ['/offline', '/static/style.css', '/static/chat-panel.css', '/static/pwa.js', '/static/nav.js', '/static/dashboard.js', '/static/profile.js', '/static/dash-live.js',
  '/static/chat-common.js', '/static/alert-core.js', '/static/tts-controls.js', '/static/links.js', '/static/icon-192.png', '/static/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('obst-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const isShell = (url) => url.origin === self.location.origin && (url.pathname.startsWith('/static/') || url.pathname === '/offline');

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;                         // never touch POSTs (forms, API, webhooks)
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isShell(url)) {
    // stale-while-revalidate for static files only
    e.respondWith(caches.open(CACHE).then(async (c) => {
      const hit = await c.match(req);
      const net = fetch(req).then((r) => { if (r && r.ok && r.type === 'basic') c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }));
    return;
  }
  if (req.mode === 'navigate') {
    // pages are always live (they carry user data + CSRF tokens); offline -> the cached offline page
    e.respondWith(fetch(req).catch(() => caches.match('/offline')));
  }
  // everything else (API, SSE, media, overlays): default network handling, no caching
});
