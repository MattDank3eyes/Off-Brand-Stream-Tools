'use strict';
// ChipRail: makes a row of filter chips horizontally scrollable without a scrollbar (mouse drag, touch swipe, mouse wheel),
// with fade edges + arrows when it overflows, and lets the user reorder chips ([data-p]) by long-press then drag.
// Order is saved per user in localStorage ('cr:<key>'). Used by the dashboard chat, /dashboard/chat, pop-out and OBS dock.
(function () {
  const LONG = 380, MOVE = 6;
  // order is saved to the account (profiles.ui_prefs.chip_order via POST /api/ui/prefs) and rendered into <meta name="chip-order">;
  // localStorage is only a fallback (e.g. the OBS dock, which has no session and can't save)
  const meta = () => document.querySelector('meta[name="chip-order"]');
  const load = (key) => {
    const m = meta(); if (m && m.content) return m.content.split(',').filter(Boolean);
    try { const j = JSON.parse(localStorage.getItem('cr:' + key) || '[]'); return Array.isArray(j) ? j.map(String) : []; } catch { return []; }
  };
  const save = (key, list) => {
    list = list.concat(load(key).filter((x) => !list.includes(x)));   // keep positions of chips not shown right now
    try { localStorage.setItem('cr:' + key, JSON.stringify(list)); } catch { /* ignore */ }
    const m = meta(); if (m) m.content = list.join(',');
    const csrf = (document.querySelector('meta[name="csrf"]') || {}).content;
    if (csrf) fetch('/api/ui/prefs', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ chip_order: list }) }).catch(() => {});
  };
  // sort ids by the saved order; unknown ids keep their incoming (alphabetical) order after known ones' slots
  function sort(key, ids) {
    const saved = load(key); const rank = (p) => { const i = saved.indexOf(p); return i < 0 ? 1000 + ids.indexOf(p) : i; };
    return ids.slice().sort((a, b) => rank(a) - rank(b));
  }
  function mount(scroll, { key, onReorder } = {}) {
    if (!scroll || scroll.dataset.crOn) return null; scroll.dataset.crOn = '1';
    const wrap = document.createElement('div'); wrap.className = 'cr-wrap';
    scroll.parentNode.insertBefore(wrap, scroll); wrap.append(scroll); scroll.classList.add('cr-scroll');
    const arrow = (dir) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'cr-arrow cr-' + dir; b.tabIndex = -1; b.setAttribute('aria-hidden', 'true'); b.textContent = dir === 'l' ? '\u2039' : '\u203a';
      b.addEventListener('click', () => scroll.scrollBy({ left: (dir === 'l' ? -1 : 1) * Math.max(120, scroll.clientWidth * 0.6), behavior: 'smooth' })); return b; };
    wrap.append(arrow('l'), arrow('r'));
    const update = () => { const max = scroll.scrollWidth - scroll.clientWidth; wrap.classList.toggle('cr-over', max > 1); wrap.classList.toggle('cr-at-l', scroll.scrollLeft > 2); wrap.classList.toggle('cr-at-r', scroll.scrollLeft < max - 2); };
    scroll.addEventListener('scroll', update, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(update).observe(scroll);
    new MutationObserver(update).observe(scroll, { childList: true, subtree: true });
    window.addEventListener('resize', update); update();
    scroll.addEventListener('wheel', (e) => {
      if (scroll.scrollWidth <= scroll.clientWidth + 1 || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      scroll.scrollLeft += e.deltaY; e.preventDefault();
    }, { passive: false });
    let g = null, suppress = false;
    const chips = () => [...scroll.querySelectorAll('[data-p]')];
    scroll.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const chip = e.target.closest('[data-p]');
      g = { id: e.pointerId, x: e.clientX, left: scroll.scrollLeft, type: e.pointerType, mode: '', chip, timer: 0 };
      if (chip) g.timer = setTimeout(() => { if (!g || g.mode) return; g.mode = 'reorder'; chip.classList.add('cr-drag'); wrap.classList.add('cr-reordering'); try { scroll.setPointerCapture(g.id); } catch { /* ignore */ } if (navigator.vibrate) navigator.vibrate(15); }, LONG);
    });
    scroll.addEventListener('pointermove', (e) => {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x;
      if (!g.mode && Math.abs(dx) > MOVE) {
        clearTimeout(g.timer);
        if (g.type === 'mouse') { g.mode = 'scroll'; wrap.classList.add('cr-grab'); try { scroll.setPointerCapture(g.id); } catch { /* ignore */ } } else { g = null; return; }   // touch: native swipe
      }
      if (g.mode === 'scroll') { scroll.scrollLeft = g.left - dx; suppress = true; }
      else if (g.mode === 'reorder') {
        suppress = true;
        const others = chips().filter((c) => c !== g.chip);
        const before = others.find((c) => { const r = c.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
        if (before) { if (g.chip.nextElementSibling !== before) scroll.insertBefore(g.chip, before); }
        else { const last = others[others.length - 1]; if (last && last.nextElementSibling !== g.chip) last.after(g.chip); }
        const r = scroll.getBoundingClientRect();   // auto-scroll near the edges
        if (e.clientX < r.left + 24) scroll.scrollLeft -= 8; else if (e.clientX > r.right - 24) scroll.scrollLeft += 8;
      }
    });
    const end = (e) => {
      if (!g || (e && e.pointerId !== g.id)) return;
      clearTimeout(g.timer);
      if (g.mode === 'reorder') { g.chip.classList.remove('cr-drag'); const order = chips().map((c) => c.dataset.p); if (key) save(key, order); if (onReorder) onReorder(order); suppress = true; }
      wrap.classList.remove('cr-grab', 'cr-reordering'); g = null;
      setTimeout(() => { suppress = false; }, 0);
    };
    scroll.addEventListener('pointerup', end); scroll.addEventListener('pointercancel', end);
    scroll.addEventListener('click', (e) => { if (suppress) { e.stopPropagation(); e.preventDefault(); suppress = false; } }, true);
    scroll.addEventListener('touchmove', (e) => { if (g && g.mode === 'reorder') e.preventDefault(); }, { passive: false });
    scroll.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-p]')) e.preventDefault(); });
    return { update };
  }
  window.ChipRail = { mount, sort, load };
})();
