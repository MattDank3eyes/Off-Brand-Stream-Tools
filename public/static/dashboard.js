'use strict';
// Dashboard / settings behaviour (no inline scripts: strict CSP). Everything rendered with textContent.
(function () {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';

  // copy buttons
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const input = document.getElementById(b.dataset.copy);
    try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand && document.execCommand('copy'); }
    const t = b.textContent; b.textContent = 'Copied'; setTimeout(() => { b.textContent = t; }, 1500);
  }));
  // confirmation for destructive forms
  document.querySelectorAll('form[data-confirm]').forEach((f) => f.addEventListener('submit', (e) => {
    if (!window.confirm(f.dataset.confirm)) e.preventDefault();
  }));

  const form = document.getElementById('test-tip');
  if (!form) return;   // settings page stops here
  const out = document.getElementById('test-result');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    d.amount = Number(d.amount); d.currency = 'USD';
    out.textContent = 'sending...';
    try {
      const r = await fetch('/api/test-tip', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(d) });
      const j = await r.json();
      out.textContent = r.ok ? (j.delivered ? 'Sent to your overlay.' : 'Queued: no overlay is connected right now; it will show when OBS connects.') : 'Error: ' + (j.error || r.status);
      refresh();
    } catch (err) { out.textContent = 'Error: ' + err.message; }
  });

  const cls = { live: 'ok', configured: 'ok', not_live: 'warn', idle: 'warn', starting: 'warn', stopped: 'warn', error: 'err', disabled: 'err' };
  function setPill(id, state) {
    const el = document.getElementById(id);
    const p = document.createElement('span');
    p.className = 'pill ' + (cls[state] || ''); p.dataset.state = state; p.textContent = state.replace(/_/g, ' ');
    el.replaceChildren(p);
  }
  const time = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
  async function refresh() {
    let s;
    try { const r = await fetch('/api/status', { credentials: 'same-origin' }); if (!r.ok) return; s = await r.json(); } catch { return; }
    const oc = document.getElementById('overlay-count'); if (oc) oc.textContent = s.overlays;
    const rb = s.integrations.rumble; const rm = (s.integrations.monitors || {}).rumble;
    if (document.getElementById('rumble-state') && !(rb.state === 'not_configured' && rm)) {     // username-only Rumble: the server-rendered row stays
      setPill('rumble-state', rb.state);
      document.getElementById('rumble-detail').textContent = rb.lastError || (rb.state === 'not_configured' ? 'Add your channel or API key in Settings.' : rb.lastSuccessAt ? 'Last poll OK: ' + time(rb.lastSuccessAt) + (rb.live ? ' (live)' : '') : '');
    }
    const st = s.integrations.stripe;
    setPill('stripe-state', st.configured ? 'configured' : 'not_configured');
    document.getElementById('stripe-detail').textContent = st.lastEventAt ? 'Last tip: ' + time(st.lastEventAt) : st.configured ? 'No Stripe tips received yet.' : 'Add your webhook signing secret in Settings.';
    const table = document.getElementById('alerts'), none = document.getElementById('no-alerts');
    if (table && s.recent.length) {      // legacy alerts table (the dashboard events feed is live via dash-live.js)
      if (none) none.remove();
      table.hidden = false;
      if (!table.tHead) { const h = table.createTHead().insertRow(); for (const t of ['Time', 'From', 'Amount', 'Source', 'Message']) { const th = document.createElement('th'); th.textContent = t; h.append(th); } }
      const body = table.tBodies[0] || table.createTBody();
      body.replaceChildren(...s.recent.map((a) => {
        const tr = document.createElement('tr');
        for (const v of [time(a.ts), a.donor, (window.AlertCore ? (window.AlertCore.amountText(a, (x, c) => Number(x).toFixed(2) + ' ' + c) || a.event_type) : Number(a.amount).toFixed(2) + ' ' + a.currency), a.platform + ' / ' + a.source, a.message]) { const td = document.createElement('td'); td.textContent = v; tr.append(td); }
        return tr;
      }));
    }
  }
  setInterval(refresh, 5000);
})();

// Settings › Time zone: "Use this device's"
(function () {
  const b = document.querySelector('[data-tz-detect]'), s = document.querySelector('[data-tz-select]'); if (!b || !s) return;
  b.addEventListener('click', () => { try { const z = Intl.DateTimeFormat().resolvedOptions().timeZone; if ([...s.options].some((o) => o.value === z)) s.value = z; } catch { /* ignore */ } });
})();
