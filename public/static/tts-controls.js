'use strict';
// Chat TTS controls widget (dashboard + chat panel): play/pause, skip, clear, speech rate, interval between messages.
// Every change is saved server-side (per user) and pushed to the connected chat overlays.
(() => {
  const root = document.getElementById('tts-controls');
  if (!root) return;
  const $ = (id) => document.getElementById(id);
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const toggle = $('tts-toggle'), rate = $('tts-rate'), iv = $('tts-interval');
  let paused = root.dataset.paused === '1';
  let editing = 0, lastEdit = 0, timer = null;   // don't move a slider under the user's finger
  const post = (body) => fetch('/api/chat/tts', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) })
    .then((r) => r.json().then((j) => (r.ok ? j : Promise.reject(new Error(j.error || 'HTTP ' + r.status)))));
  const showError = (e) => { $('tts-error').textContent = e ? 'Could not save: ' + e.message : ''; };
  const labels = () => { $('tts-rate-val').textContent = Number(rate.value).toFixed(2) + 'x'; $('tts-interval-val').textContent = iv.value + ' s'; };

  window.addEventListener('tts-status', (e) => render(e.detail));
  function render(t) {
    if (!t) return;
    paused = !!t.paused;
    root.dataset.paused = paused ? '1' : '0';
    toggle.textContent = paused ? '\u25B6 Play' : '\u275A\u275A Pause';
    toggle.setAttribute('aria-pressed', String(paused));
    $('tts-now').textContent = t.playing ? `Reading: ${t.playing.user}: ${t.playing.text}`
      : paused ? `Paused${t.queueLength ? ` - ${t.queueLength} waiting` : ''}.`
        : t.priorityHoldMs ? 'Waiting for a tip alert to finish.'
          : t.nextInMs && t.queueLength ? `Next message in ${Math.ceil(t.nextInMs / 1000)} s.` : 'Idle.';
    const c = t.counters || {};
    $('tts-queue').textContent = `Queue: ${t.queueLength}${c.spoken !== undefined ? ` · spoken ${c.spoken} · dropped ${c.dropped}` : ''}`;
    if (!editing && Date.now() - lastEdit > 1500) {
      if (t.rate !== undefined) rate.value = t.rate;
      if (t.intervalSec !== undefined) iv.value = t.intervalSec;
      labels();
    }
  }
  window.TtsControls = { render };

  root.querySelectorAll('[data-ttsc]').forEach((b) => b.addEventListener('click', () => {
    const a = b.dataset.ttsc === 'toggle' ? (paused ? 'resume' : 'pause') : b.dataset.ttsc;
    post({ action: a }).then((t) => { showError(null); render(t); }, showError);
  }));

  const send = () => { clearTimeout(timer); timer = setTimeout(() => post({ action: 'controls', rate: Number(rate.value), intervalSec: Number(iv.value) }).then((t) => { showError(null); render(t); }, showError), 250); };
  for (const el of [rate, iv]) {
    el.addEventListener('pointerdown', () => { editing++; });
    el.addEventListener('pointerup', () => { editing = Math.max(0, editing - 1); });
    el.addEventListener('input', () => { lastEdit = Date.now(); labels(); send(); });
  }

  const poll = () => { if (document.hidden) return; fetch('/api/chat/status', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).then((s) => s && render(s.tts), () => {}); };
  poll();
  setInterval(poll, 2000);
})();
