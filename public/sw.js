'use strict';
// Off-Brand Stream Tools service worker (version __VERSION__).
// Caches ONLY the static shell: /static/* files and the /offline page. Pages, /api/*, login/logout, webhooks,
// overlays, media and WebSocket/SSE traffic always go to the network and are never stored.
// Static files are NETWORK-FIRST (the cache is only an offline fallback) and pages request them as /static/x?v=<build>,
// so a new deploy can never be paired with stale JS/CSS. The cache name carries the build id; old caches are deleted
// on activate, and the new worker takes over immediately (skipWaiting + clients.claim).
const BUILD = '__BUILD__';
const CACHE = 'obst-shell-v3-__VERSION__';   // v3: HTML navigations are never cached (no-store)
const FILES = ['/static/style.css', '/static/chat-panel.css', '/static/pwa.js', '/static/nav.js', '/static/dashboard.js', '/static/profile.js', '/static/dash-live.js',
  '/static/chat-common.js', '/static/multichat.js', '/static/alert-core.js', '/static/tts-controls.js', '/static/links.js', '/static/icon-192.png', '/static/icon-512.png'];
const SHELL = FILES.map((u) => `${u}?v=${BUILD}`).concat('/offline');

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).catch(() => {}).then(() => self.skipWaiting()));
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
    // network-first; the cache is only the offline fallback (exact URL first, then any cached copy of the file)
    e.respondWith(fetch(req, { cache: 'no-cache' }).then((r) => {
      if (r && r.ok && r.type === 'basic') { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {})); }
      return r;
    }).catch(async () => (await caches.match(req)) || (await caches.match(req, { ignoreSearch: true })) || Response.error()));
    return;
  }
  if (req.mode === 'navigate') {
    // pages are always live (they carry user data + CSRF tokens); offline -> the cached offline page
    e.respondWith(fetch(req, { cache: 'no-store' }).catch(() => caches.match('/offline')));
  }
  // everything else (API, SSE, media, overlays): default network handling, no caching
});
