'use strict';
// Alerts tab: per-type "Test" buttons -> POST /api/alerts/test (sample event to connected overlays; nothing stored).
(function () {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const out = document.getElementById('test-alert-result');
  document.querySelectorAll('[data-test-alert]').forEach((b) => b.addEventListener('click', async () => {
    const type = b.dataset.testAlert;
    const label = (b.closest('.type-row') && b.closest('.type-row').querySelector('b') || {}).textContent || type;
    b.disabled = true;
    if (out) out.textContent = 'Sending…';
    try {
      const r = await fetch('/api/alerts/test', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ event_type: type }) });
      const j = await r.json().catch(() => ({}));
      if (out) {
        out.textContent = !r.ok ? 'Error: ' + (j.error || r.status)
          : j.delivered ? 'Test ' + label.toLowerCase() + ' sent to your overlay.' : 'No overlay is connected: add the overlay URL in OBS (or open it in a tab) to see tests.';
        out.className = 'muted inline ' + (r.ok && j.delivered ? 'ok' : 'warn');
      }
    } catch (e) { if (out) out.textContent = 'Error: ' + e.message; }
    setTimeout(() => { b.disabled = false; }, 800);
  }));
})();
