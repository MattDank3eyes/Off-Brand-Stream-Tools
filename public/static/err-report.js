'use strict';
// Tiny client error reporter: uncaught errors on logged-in pages are POSTed (CSRF token, rate-limited server-side) to
// /api/client-error and end up in the server log, so errors on real phones are visible. Sends only the error type /
// message (quoted values stripped), script file, line/column and page path: never chat text or form contents.
(() => {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content;
  if (!csrf || !window.fetch) return;
  let sent = 0; const seen = new Set();
  function report(msg, file, line, col) {
    if (sent >= 5) return;
    const m = String(msg || 'error').replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '"…"').slice(0, 200);
    const f = (String(file || '').match(/\/static\/([A-Za-z0-9._-]+\.js)/) || [])[1] || (file ? 'other' : '');
    const key = m + f + line; if (seen.has(key)) return; seen.add(key); sent++;
    fetch('/api/client-error', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ msg: m, file: f, line: Number(line) || 0, col: Number(col) || 0, page: location.pathname.slice(0, 80) }) }).catch(() => {});
  }
  window.addEventListener('error', (e) => { if (e && e.message) report(e.message, e.filename, e.lineno, e.colno); });
  window.addEventListener('unhandledrejection', (e) => { const r = e && e.reason; report('unhandled rejection: ' + (r && (r.name + ': ' + r.message) || typeof r), '', 0, 0); });
})();
