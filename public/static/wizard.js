'use strict';
// Setup wizard: "Send test alert" (same endpoint as the dashboard test tip), then reload so the step ticks.
(function () {
  const b = document.getElementById('wz-test'); if (!b) return;
  const out = document.getElementById('wz-test-out');
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  b.addEventListener('click', async () => {
    b.disabled = true; out.textContent = 'Sending\u2026';
    try {
      const r = await fetch('/api/test-tip', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ donor: 'TestDonor', amount: Number(b.dataset.amount) || 5, currency: 'USD', message: 'Your first test alert!' }) });
      const j = await r.json();
      out.textContent = r.ok ? (j.delivered ? 'Sent! Check OBS.' : 'Sent. Open your overlay in OBS to see it.') : 'Error: ' + (j.error || r.status);
      if (r.ok) setTimeout(() => location.reload(), 1500);
    } catch (e) { out.textContent = 'Error: ' + e.message; }
    b.disabled = false;
  });
})();
