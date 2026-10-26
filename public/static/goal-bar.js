'use strict';
// Shared tip-goal bar renderer (overlay, tip page, Settings preview, layout editor). DOM + CSSOM only (strict CSP).
// ObstGoal.render(host, goal) where goal = { title, target, current, currency, pct, ends, style, fill, track, text, show, celebrate }
(function () {
  const fmt = (a, c) => { if (!c) return new Intl.NumberFormat().format(Math.round(a || 0)); try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: c || 'USD', maximumFractionDigits: a % 1 ? 2 : 0 }).format(a); } catch { return a + ' ' + c; } };
  const el = (tag, cls) => { const n = document.createElement(tag); n.className = cls; return n; };
  function left(ends) {
    if (!ends) return '';
    let s = Math.floor((ends - Date.now()) / 1000);
    if (s <= 0) return 'Goal ended';
    const d = Math.floor(s / 86400); s -= d * 86400; const h = Math.floor(s / 3600); s -= h * 3600; const m = Math.floor(s / 60); s -= m * 60;
    const p2 = (n) => String(n).padStart(2, '0');
    return 'Ends in ' + (d ? d + 'd ' + h + 'h' : h ? h + 'h ' + p2(m) + 'm' : m + 'm ' + p2(s) + 's');
  }
  function build(host) {
    const root = el('div', 'gb'); const top = el('div', 'gb-top');
    top.append(el('span', 'gb-title'), el('span', 'gb-num'));
    const bar = el('div', 'gb-bar'); bar.append(el('div', 'gb-fill'), el('div', 'gb-segs'));
    const foot = el('div', 'gb-foot'); foot.append(el('span', 'gb-pct'), el('span', 'gb-time'));
    root.append(top, bar, foot); host.replaceChildren(root); return root;
  }
  function render(host, g) {
    const root = host.querySelector(':scope > .gb') || build(host);
    root.className = 'gb gb-' + (g.style || 'glow') + (g.pct >= 100 ? ' done' : '') + (g.ends && Date.now() >= g.ends ? ' ended' : '');
    root.style.setProperty('--gb-fill', g.fill || '#8b5cf6'); root.style.setProperty('--gb-track', g.track || '#1b1f2a'); root.style.setProperty('--gb-text', g.text || '#ffffff');
    const pct = Math.max(0, Math.min(100, Number(g.pct) || 0));
    root.querySelector('.gb-title').textContent = g.title || 'Tip goal';
    const amount = fmt(g.current || 0, g.currency) + ' / ' + fmt(g.target || 0, g.currency) + (!g.currency && g.unit ? ' ' + g.unit : ''), p = Math.round(pct) + '%';
    root.querySelector('.gb-num').textContent = g.show === 'pct' ? p : amount;
    root.querySelector('.gb-pct').textContent = g.show === 'both' ? p : '';
    root.querySelector('.gb-time').textContent = left(g.ends);
    root.querySelector('.gb-fill').style.width = pct + '%';
    root.dataset.ends = g.ends || '';
    return root;
  }
  function celebrate(host) {
    const root = host.querySelector('.gb'); if (!root) return;
    root.classList.remove('gb-party'); void root.offsetWidth; root.classList.add('gb-party');
    const box = el('div', 'gb-confetti');
    const colors = [getComputedStyle(root).getPropertyValue('--gb-fill') || '#8b5cf6', '#ffd54a', '#ff5f6d', '#6aa8ff', '#ffffff'];
    for (let i = 0; i < 36; i++) {
      const c = el('i', ''); c.style.left = (Math.random() * 100) + '%'; c.style.background = colors[i % colors.length];
      c.style.animationDelay = (Math.random() * 0.4) + 's'; c.style.setProperty('--dx', (Math.random() * 160 - 80) + 'px'); c.style.setProperty('--rot', (Math.random() * 720 - 360) + 'deg');
      box.append(c);
    }
    root.append(box);
    setTimeout(() => { box.remove(); root.classList.remove('gb-party'); }, 3200);
  }
  // keep countdowns ticking
  setInterval(() => { document.querySelectorAll('.gb[data-ends]').forEach((r) => { const e = Number(r.dataset.ends); if (e) r.querySelector('.gb-time').textContent = left(e); }); }, 1000);
  window.ObstGoal = { render, celebrate, fmt };
})();
