'use strict';
// Alerts -> Widget settings: show one widget's panel at a time. Tabs, layout-editor selection (le-select) and #hash
// (#w-chat, #goal, #viewer-widget...) all pick the panel. Without JS every panel stays visible.
(function () {
  const card = document.getElementById('widgets'); if (!card) return;
  const tabs = [...card.querySelectorAll('.wp-tab')]; const panels = [...card.querySelectorAll('.wpanel')];
  card.classList.add('wp-js');
  function show(k, scroll) {
    if (!panels.some((p) => p.dataset.wpanel === k)) return false;
    for (const p of panels) p.hidden = p.dataset.wpanel !== k;
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.wp === k));
    if (scroll) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }
  tabs.forEach((t) => t.addEventListener('click', () => show(t.dataset.wp)));
  document.addEventListener('le-select', (e) => show(e.detail.widget));
  function fromHash() {
    const id = location.hash.slice(1); if (!id) return false;
    const el = document.getElementById(id); const p = el && el.closest('.wpanel');
    if (p && show(p.dataset.wpanel)) { requestAnimationFrame(() => el.scrollIntoView({ block: 'start' })); return true; }
    return false;
  }
  if (!fromHash()) show(tabs[0] && tabs[0].dataset.wp);
  window.addEventListener('hashchange', fromHash);
})();
