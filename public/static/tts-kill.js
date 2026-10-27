'use strict';
// One-tap TTS kill switch: stops the message being read, empties the queue, pauses chat TTS and cuts any alert
// that is speaking. Press Play in the Chat TTS card to start again.
(() => {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const btns = [...document.querySelectorAll('[data-tts-kill]')]; if (!btns.length) return;
  const set = (state, label) => btns.forEach((b) => { b.dataset.state = state; b.querySelector('span').textContent = label; });
  btns.forEach((b) => b.addEventListener('click', () => {
    set('busy', 'Stopping…');
    fetch('/api/chat/tts', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ action: 'kill' }) })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((t) => { set('done', 'TTS off'); try { window.dispatchEvent(new CustomEvent('tts-status', { detail: t })); } catch {} setTimeout(() => set('', 'Kill TTS'), 4000); })
      .catch(() => { set('fail', 'Try again'); setTimeout(() => set('', 'Kill TTS'), 3000); });
  }));
})();
