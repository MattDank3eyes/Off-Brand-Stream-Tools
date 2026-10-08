'use strict';
// Registers the service worker (installable app). It only caches the static shell, network-first; see /sw.js.
// The worker script itself is never taken from the HTTP cache, and an installed app checks for a new one whenever
// it comes back to the foreground (phones keep PWAs suspended for days).
(() => {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then((reg) => {
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
  });
})();
