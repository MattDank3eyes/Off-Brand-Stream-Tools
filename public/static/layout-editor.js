'use strict';
// Alerts > Overlay layout: 16:9 canvas = 1920x1080. Drag to move, corner handle to resize, snap to a 20 px grid,
// arrow keys nudge (Shift = 10x), presets, reset. Save -> POST /api/studio/layout (pushed live to OBS).
(function () {
  const root = document.getElementById('le'); if (!root) return;
  const canvas = document.getElementById('le-canvas'), sel = document.getElementById('le-sel'), status = document.getElementById('le-status');
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const W = 1920, H = 1080, GRID = 20, MIN_W = 80, MIN_H = 40;
  const NAMES = { alerts: 'Alerts', chat: 'Chat box', media: 'Media share', goal: 'Tip goal', viewers: 'Viewer count', emotes: 'Emote wall', top: 'Top tippers', recent: 'Recent events' };
  const DEF = JSON.parse(root.dataset.defaults);
  let boxes = JSON.parse(root.dataset.layout);
  let current = null, dirty = false;
  const snapOn = () => document.getElementById('le-snap').checked;
  const scale = () => canvas.clientWidth / W;
  const snap = (v) => (snapOn() ? Math.round(v / GRID) * GRID : Math.round(v));
  const clamp = (b) => { b.w = Math.max(MIN_W, Math.min(W, b.w)); b.h = Math.max(MIN_H, Math.min(H, b.h)); b.x = Math.max(0, Math.min(W - b.w, b.x)); b.y = Math.max(0, Math.min(H - b.h, b.y)); return b; };
  const say = (t) => { status.textContent = t; };
  const mark = () => { dirty = true; say('Unsaved changes'); };

  // sample content per widget (DOM only, no HTML strings)
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  function sample(k) {
    const s = el('div', 'le-sample s-' + k);
    if (k === 'alerts') { const c = el('div', 'ab theme-neon in le-ab'); const h = el('div', 'head'); h.append(el('span', 'donor', 'TestDonor'), document.createTextNode(' tipped '), el('span', 'amount', '$25.00')); c.append(h, el('div', 'msg', 'Great stream!')); s.append(c); }
    else if (k === 'chat') { for (const [p, n, t] of [['kick', 'NeoGamer', 'lets gooo'], ['rumble', 'Patriot88', 'first time here, love it'], ['twitch', 'pixel_pat', 'GG that was insane'], ['youtube', 'Sam R', 'hi from YouTube!'], ['x', 'dev_anna', 'clip that!']]) { const l = el('div', 'le-line'); const i = el('span', 'pi pi-' + p); l.append(i, el('b', '', n + ': '), document.createTextNode(t)); s.append(l); } }
    else if (k === 'media') { const m = el('div', 'le-media'); m.append(el('span', '', '\u25B6'), el('small', '', 'Media share')); s.append(m); }
    else if (k === 'goal') { if (window.ObstGoal) { try { window.ObstGoal.render(s, JSON.parse(root.dataset.goal)); } catch { /* sample */ } } }
    else if (k === 'viewers') {   // mirrors the saved viewer widget settings (Widget settings -> Viewer count)
      let v = null; try { v = root.dataset.viewer ? JSON.parse(root.dataset.viewer) : null; } catch { v = null; }
      if (!v) { s.append(el('b', 'le-big', '\uD83D\uDC41 1,284')); return s; }
      const box = el('div', 'vw vw-' + (v.layout === 'vertical' ? 'vertical' : 'horizontal')); box.dataset.separate = v.separate ? '1' : '0';
      const sample = [['antislave', 'AntiSlave', 12], ['kick', 'Kick', 342], ['rumble', 'Rumble', 87], ['tiktok', 'TikTok', 1204], ['twitch', 'Twitch', 561], ['x', 'X', 45], ['youtube', 'YouTube', 930]];
      const total = sample.reduce((a, r) => a + r[2], 0); const n = (x) => x.toLocaleString('en-US');
      const item = (cls) => el('span', 'vw-item' + (cls ? ' ' + cls : ''));
      if (!v.separate) { const it = item('vw-combined'); const img = el('img', 'vw-logo'); img.width = 24; img.height = 24; img.src = '/static/icon-192.png'; img.alt = ''; it.append(img, el('span', 'vw-num', n(total)), el('span', 'vw-label', 'watching')); box.append(it); }
      else {
        for (const [p, name, c] of sample) {
          const it = item(); let ic;
          if (p === 'antislave') ic = el('span', 'pi pi-antislave'); else { ic = el('img', 'vw-brand'); ic.width = 24; ic.height = 24; ic.src = '/static/brand-' + (p === 'youtube' && v.logos && v.logos.youtube === 'youtube-gaming' ? 'youtube-gaming' : p) + '.svg'; ic.alt = name; }
          it.append(ic, el('span', 'vw-num', n(c))); box.append(it);
        }
        if (v.showTotal) { const it = item('vw-total'); it.append(el('span', 'vw-num', n(total)), el('span', 'vw-label', 'total')); box.append(it); }
      }
      s.classList.add('le-vw'); s.append(box);
    }
    else if (k === 'emotes') { for (let i = 0; i < 14; i++) s.append(el('span', 'le-emo e' + (i % 7), ['\uD83D\uDD25', '\uD83D\uDE02', '\u2764\uFE0F', 'PogU', '\uD83D\uDE4C', 'GG', '\uD83D\uDE80'][i % 7])); }
    else if (k === 'top' || k === 'recent') { s.append(el('div', 'le-ph', k === 'top' ? 'Top tippers' : 'Recent')); for (const [a, b] of k === 'top' ? [['Maverick', '$250'], ['Neo', '$120'], ['Sam', '$60']] : [['Neo', '$5.00'], ['Patriot88', 'followed'], ['pixel_pat', '500 KICKs']]) { const r = el('div', 'le-row'); r.append(el('span', '', a), el('b', '', b)); s.append(r); } }
    return s;
  }
  const nodes = {};
  function build() {
    canvas.replaceChildren();
    for (const k of Object.keys(NAMES)) {
      const n = el('div', 'le-box le-c-' + k); n.dataset.w = k; n.tabIndex = -1;
      n.append(el('span', 'le-tag', NAMES[k]), sample(k), el('span', 'le-handle'));
      n.querySelector('.le-handle').setAttribute('aria-hidden', 'true');
      canvas.append(n); nodes[k] = n;
    }
    render();
  }
  function render() {
    const sc = scale();
    for (const [k, n] of Object.entries(nodes)) {
      const b = boxes[k]; n.hidden = !b.on;
      n.style.left = b.x * sc + 'px'; n.style.top = b.y * sc + 'px'; n.style.width = b.w * sc + 'px'; n.style.height = b.h * sc + 'px';
      n.style.setProperty('--sc', sc); n.classList.toggle('on', k === current);
    }
    canvas.style.setProperty('--grid', GRID * sc + 'px');
    canvas.classList.toggle('snap', snapOn());
    if (current && boxes[current]) { const b = boxes[current]; sel.textContent = `${NAMES[current]}: ${b.w} \u00D7 ${b.h} px at x ${b.x}, y ${b.y}`; }
  }
  function select(k) { current = k; render(); if (k) nodes[k].focus({ preventScroll: true }); if (k) document.dispatchEvent(new CustomEvent('le-select', { detail: { widget: k } })); }

  // drag / resize with pointer events
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    const n = e.target.closest('.le-box'); if (!n) { select(null); return; }
    const k = n.dataset.w; select(k);
    drag = { k, mode: e.target.classList.contains('le-handle') ? 'size' : 'move', sx: e.clientX, sy: e.clientY, b: { ...boxes[k] } };
    canvas.setPointerCapture(e.pointerId); e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const sc = scale(), dx = (e.clientX - drag.sx) / sc, dy = (e.clientY - drag.sy) / sc, b = { ...drag.b };
    if (drag.mode === 'move') { b.x = snap(drag.b.x + dx); b.y = snap(drag.b.y + dy); } else { b.w = snap(drag.b.w + dx); b.h = snap(drag.b.h + dy); }
    boxes[drag.k] = clamp(b); mark(); render();
  });
  const end = () => { drag = null; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('keydown', (e) => {
    if (!current || !/^Arrow/.test(e.key)) return;
    const step = e.shiftKey ? 10 : 1, b = { ...boxes[current] };
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (e.altKey) { b.w += d[0]; b.h += d[1]; } else { b.x += d[0]; b.y += d[1]; }
    boxes[current] = clamp(b); mark(); render(); e.preventDefault();
  });
  root.querySelectorAll('.le-tog input').forEach((c) => c.addEventListener('change', () => { boxes[c.dataset.w].on = c.checked; mark(); if (c.checked) select(c.dataset.w); else render(); }));
  const sync = () => root.querySelectorAll('.le-tog input').forEach((c) => { c.checked = !!boxes[c.dataset.w].on; });
  const PRESETS = {
    'chat-right': { chat: { on: true, x: 1440, y: 360, w: 440, h: 680 }, alerts: { on: true, x: 560, y: 40, w: 800, h: 320 }, goal: { on: true, x: 560, y: 920, w: 800, h: 130 } },
    'chat-left': { chat: { on: true, x: 40, y: 360, w: 440, h: 680 }, alerts: { on: true, x: 560, y: 40, w: 800, h: 320 }, recent: { on: true, x: 1500, y: 40, w: 380, h: 300 } },
    'alerts-top': { alerts: { on: true, x: 460, y: 20, w: 1000, h: 360 } },
    minimal: Object.fromEntries(Object.keys(NAMES).map((k) => [k, { ...boxes[k], on: k === 'alerts' }])),
  };
  root.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => { const p = b.dataset.preset === 'minimal' ? Object.fromEntries(Object.keys(NAMES).map((k) => [k, { ...boxes[k], on: k === 'alerts' }])) : PRESETS[b.dataset.preset]; for (const [k, v] of Object.entries(p)) boxes[k] = clamp({ ...boxes[k], ...v }); sync(); mark(); render(); }));
  document.getElementById('le-reset').addEventListener('click', () => { boxes = JSON.parse(JSON.stringify(DEF)); sync(); mark(); select(null); });
  document.getElementById('le-snap').addEventListener('change', render);
  document.getElementById('le-save').addEventListener('click', async () => {
    say('Saving\u2026');
    try {
      const r = await fetch('/api/studio/layout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ boxes }) });
      const j = await r.json();
      if (!r.ok) return say('Error: ' + (j.error || r.status));
      boxes = j.boxes; dirty = false; render();
      say(j.overlays ? 'Saved. OBS updated live.' : 'Saved. Open your overlay in OBS to see it.');
    } catch (e) { say('Error: ' + e.message); }
  });
  window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('resize', render);
  build();
})();
