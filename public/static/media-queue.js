'use strict';
// Dashboard Media queue card: pause / resume / skip the video playing on stream, and its volume.
(function () {
  const box = document.querySelector('[data-mq]'); if (!box) return;
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const out = box.querySelector('[data-mq-out]');
  const post = async (url, body) => {
    try {
      const r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({})); out.textContent = r.ok ? 'Sent' : (j.error || 'Failed'); setTimeout(() => { out.textContent = ''; }, 1500);
    } catch { out.textContent = 'Network error'; }
  };
  box.querySelectorAll('[data-mq-act]').forEach((b) => b.addEventListener('click', () => {
    const a = b.dataset.mqAct;
    if (a === 'skip') post('/api/overlay/alerts', { action: 'skip' }); else post('/api/overlay/media', { action: a });
  }));
  const vol = box.querySelector('[data-mq-vol]'); let t = 0;
  try { const v = localStorage.getItem('mq-vol'); if (v !== null) vol.value = v; } catch { /* ignore */ }
  vol.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { try { localStorage.setItem('mq-vol', vol.value); } catch { /* ignore */ } post('/api/overlay/media', { action: 'volume', value: Number(vol.value) }); }, 200); });
})();
