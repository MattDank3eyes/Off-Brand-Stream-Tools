'use strict';
// Cozy UI: chat density toggle (saved per user on the server) + collapsible side panel (saved on this device).
(function () {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  document.querySelectorAll('.density').forEach((g) => {
    g.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-density]'); if (!b) return;
      const d = b.dataset.density === 'compact' ? 'compact' : 'cozy';
      g.querySelectorAll('button[data-density]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      document.querySelectorAll('.chat-log').forEach((l) => { l.classList.toggle('density-compact', d === 'compact'); l.classList.toggle('density-cozy', d !== 'compact'); });
      fetch('/api/prefs/density', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ density: d }) }).catch(() => {});
    });
  });
  const page = document.querySelector('.chat-page'); const t = document.querySelector('[data-side-toggle]');
  if (page && t) {
    const set = (hidden) => { page.classList.toggle('side-hidden', hidden); t.setAttribute('aria-expanded', String(!hidden)); t.textContent = hidden ? 'Show panel' : 'Hide panel'; };
    let saved = false; try { saved = localStorage.getItem('obst.chatSide') === 'hidden'; } catch { /* private mode */ }
    set(saved);
    t.addEventListener('click', () => { const h = !page.classList.contains('side-hidden'); set(h); try { localStorage.setItem('obst.chatSide', h ? 'hidden' : 'shown'); } catch { /* ignore */ } });
  }
}());
