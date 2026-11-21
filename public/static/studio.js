'use strict';
// The one overlay: places every widget at its pixel box (layout pushed live on the alert socket's config message,
// event "obst-config" from overlay.js), and keeps goal / top tippers / recent events fresh (state.json poll).
(function () {
  const TOKEN = (location.pathname.match(/^\/studio\/([A-Za-z0-9_-]+)$/) || [])[1] || '';
  const only = new URLSearchParams(location.search).get('only');
  const $ = (id) => document.getElementById(id);
  const W = ['alerts', 'chat', 'media', 'goal', 'viewers', 'emotes', 'top', 'recent'];
  let layoutKey = '', layout = null, goalHasTarget = false, lastGoal = null;
  const fmt = (a, c) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: c, maximumFractionDigits: a % 1 ? 2 : 0 }).format(a); } catch { return a + ' ' + c; } };
  const VERB = { follow: 'followed', sub: 'subscribed', raid: 'raided' };
  const what = (r) => (r.type === 'tip' || r.type === 'rant' ? fmt(r.amount, r.currency) : r.type === 'kicks' ? r.count + ' KICKs' : r.type === 'gift_sub' ? r.count + ' gifted' : VERB[r.type] || r.type);
  function frame(zone, src) {
    if (zone.firstElementChild && zone.firstElementChild.dataset.src === src) return;
    const f = document.createElement('iframe'); f.src = src; f.dataset.src = src; f.setAttribute('allowtransparency', 'true'); f.title = zone.dataset.w;
    zone.replaceChildren(f);
  }
  function applyLayout(l) {
    if (!l || !l.boxes) return;
    document.body.classList.toggle('ov-hidden', !!(l.live && l.live.hidden));   // dashboard master switch (fades)
    const key = JSON.stringify(l.boxes) + '|' + goalHasTarget;
    layout = l;
    if (key === layoutKey) return;
    layoutKey = key;
    for (const w of W) {
      const z = $('z-' + w), b = l.boxes[w]; if (!z || !b) continue;
      if (only && w === only) { z.style.left = '0'; z.style.top = '0'; z.style.width = '100%'; z.style.height = '100%'; }
      else { z.style.left = b.x + 'px'; z.style.top = b.y + 'px'; z.style.width = b.w + 'px'; z.style.height = b.h + 'px'; }
      const selected = only ? w === only : !!b.on;
      z.hidden = !selected || (w === 'goal' && !goalHasTarget && !only);
    }
    const showViewers = only ? only === 'viewers' : l.boxes.viewers.on;
    const showEmotes = only ? only === 'emotes' : l.boxes.emotes.on;
    if (showViewers) frame($('z-viewers'), '/widget/viewers/' + TOKEN + '?fit=1&font=' + Math.max(16, Math.min(96, Math.round(Math.min(l.boxes.viewers.h, l.boxes.viewers.w * 0.25) * 0.55))));
    else $('z-viewers').replaceChildren();
    if (showEmotes) frame($('z-emotes'), '/widget/emotes/' + TOKEN); else $('z-emotes').replaceChildren();
  }
  window.addEventListener('obst-config', (e) => { applyLayout(e.detail && e.detail.layout); if (window.ObstStudio && window.ObstStudio.ready) poll(); });   // settings saved: refresh goal now
  // media share goes into its own box when that widget is on (overlay.js asks)
  window.ObstStudio = { mediaBox: () => (layout && layout.boxes.media.on ? $('z-media') : null) };
  function list(el, rows, empty) {
    const items = rows.map(([a, b]) => { const li = document.createElement('li'); const x = document.createElement('span'); x.className = 'who'; x.textContent = a; const y = document.createElement('span'); y.className = 'what'; y.textContent = b; li.append(x, y); return li; });
    if (!items.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = empty; items.push(li); }
    const k = rows.map((r) => r.join(':')).join('|') || 'empty';
    if (el.dataset.k !== k) { el.dataset.k = k; el.replaceChildren(...items); }
  }
  function apply(s) {
    const g = s.goal; goalHasTarget = !!g.target;
    if (g.target) {
      window.ObstGoal.render($('g-host'), g);
      // celebrate once when the goal is reached (not on first load)
      const key = g.title + '|' + g.target + '|' + g.since;
      if (lastGoal && lastGoal.key === key && !lastGoal.reached && g.reached && g.celebrate) window.ObstGoal.celebrate($('g-host'));
      lastGoal = { key, reached: g.reached };
    }
    applyLayout(s.layout || layout);   // server state is authoritative: also catches a missed socket push
    list($('r-list'), s.recent.map((r) => [r.donor || 'Anonymous', what(r)]), 'No events yet');
    list($('t-list'), (s.top || []).map((t) => [t.donor, fmt(t.total, t.currency)]), 'Be the first!');
  }
  async function poll() { try { const r = await fetch('/studio/' + TOKEN + '/state.json', { cache: 'no-store' }); if (r.ok) apply(await r.json()); } catch { /* retry */ } }
  window.ObstStudio.ready = true; poll(); setInterval(poll, 5000);
})();
