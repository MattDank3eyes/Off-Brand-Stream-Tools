'use strict';
// All-in-one overlay: places the widgets (layout from Settings), keeps the tip goal bar and recent events fresh.
(function () {
  const TOKEN = (location.pathname.match(/^\/studio\/([A-Za-z0-9_-]+)$/) || [])[1] || '';
  const $ = (id) => document.getElementById(id);
  let layoutKey = '';
  const fmt = (a, c) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: c, maximumFractionDigits: a % 1 ? 2 : 0 }).format(a); } catch { return a + ' ' + c; } };
  const VERB = { follow: 'followed', sub: 'subscribed', gift_sub: 'gifted subs', kicks: 'KICKs' };
  function what(r) {
    if (r.type === 'tip' || r.type === 'rant') return fmt(r.amount, r.currency);
    if (r.type === 'kicks') return r.count + ' KICKs';
    if (r.type === 'gift_sub') return r.count + ' gifted';
    return VERB[r.type] || r.type;
  }
  function apply(s) {
    const key = JSON.stringify(s.layout);
    if (key !== layoutKey) {
      layoutKey = key;
      for (const w of ['alerts', 'chat', 'goal', 'recent']) {
        const z = $('z-' + w), c = s.layout[w];
        z.className = 'zone pos-' + c.pos; z.hidden = !c.on;
      }
    }
    const g = s.goal;
    if (s.layout.goal.on) $('z-goal').hidden = !g.target;
    if (g.target) {
      $('g-title').textContent = g.title || 'Tip goal';
      $('g-num').textContent = fmt(g.current, g.currency) + ' / ' + fmt(g.target, g.currency);
      $('g-fill').style.width = g.pct + '%';
      $('g-fill').parentNode.parentNode.classList.toggle('done', g.pct >= 100);
    }
    const list = $('r-list');
    const items = s.recent.map((r) => { const li = document.createElement('li'); const a = document.createElement('span'); a.className = 'who'; a.textContent = r.donor || 'Anonymous';
      const b = document.createElement('span'); b.className = 'what'; b.textContent = what(r); li.append(a, b); li.dataset.k = r.ts + r.donor; return li; });
    if (!items.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No events yet'; items.push(li); }
    const keys = items.map((x) => x.dataset.k || 'empty').join('|');
    if (list.dataset.keys !== keys) { list.dataset.keys = keys; list.replaceChildren(...items); }
  }
  async function poll() {
    try { const r = await fetch('/studio/' + TOKEN + '/state.json', { cache: 'no-store' }); if (r.ok) apply(await r.json()); } catch { /* retry */ }
  }
  poll(); setInterval(poll, 8000);
})();
