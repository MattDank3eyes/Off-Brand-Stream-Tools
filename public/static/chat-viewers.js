'use strict';
// /widget/viewers/<token>: viewer count for OBS (transparent).
// Settings -> Chat & TTS -> Viewer count widget sets the defaults; URL params override per browser source:
//   ?separate=1|0 (also ?viewers=per|total): each platform's logo + count, or one combined total next to the Off-Brand logo
//   ?logo_youtube=youtube|youtube-gaming   ?layout=horizontal|vertical   ?total=1|0 (small total in separate mode)   ?platforms=kick,rumble   ?font=32   ?offline=1
(function () {
  const C = window.ChatCommon;
  const root = document.getElementById('root');
  const only = C.qp('platforms') ? C.qp('platforms').split(',') : null;
  document.documentElement.style.setProperty('--chat-font', C.qnum('font', 28, 8, 160) + 'px');
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const NAMES = C.PLATFORM_NAMES || {};
  const name = (p) => NAMES[p] || p;
  let cfg = { separate: false, layout: 'horizontal', showTotal: false };
  try { if (document.body.dataset.vw) cfg = { ...cfg, ...JSON.parse(document.body.dataset.vw) }; } catch { /* defaults */ }   // saved settings (server)
  let last = { platforms: {} };
  function opts() {
    const o = { ...cfg };
    const v = C.qp('viewers'); if (v === 'per' || v === 'separate') o.separate = true; if (v === 'total' || v === 'combined') o.separate = false;
    if (C.qp('separate') !== null && C.qp('separate') !== undefined && C.qp('separate') !== '') o.separate = C.qbool('separate', o.separate);
    const l = C.qp('layout'); if (l === 'horizontal' || l === 'vertical') o.layout = l;
    if (C.qp('total')) o.showTotal = C.qbool('total', o.showTotal);
    return o;
  }
  // Real brand marks (Simple Icons, CC0, vendored as /static/brand-*.svg); AntiSlave is not in Simple Icons: app icon.
  const BRANDS = ['kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube'];
  const VARIANTS = { youtube: ['youtube', 'youtube-gaming'] };   // must match LOGO_VARIANTS in src/chat/settings.js
  function logoFile(p) {
    const list = VARIANTS[p]; if (!list) return p;
    const q = C.qp('logo_' + p); const s = (cfg.logos || {})[p];
    return list.includes(q) ? q : list.includes(s) ? s : list[0];
  }
  // Hard cap even if a stale/missing stylesheet (OBS cache) leaves the SVG unsized: attrs + inline size.
  function capIcon(i) { i.width = 24; i.height = 24; i.style.cssText = 'width:.9em;height:.9em;max-width:.9em;max-height:.9em;flex:none;display:block'; return i; }
  function brandIcon(p) {
    if (!BRANDS.includes(p)) return C.icon(p);
    const i = document.createElement('img'); i.className = 'vw-brand'; capIcon(i); i.src = '/static/brand-' + logoFile(p) + '.svg'; i.alt = name(p); i.title = name(p); return i;
  }
  function item(cls) { const d = document.createElement('span'); d.className = 'vw-item' + (cls ? ' ' + cls : ''); return d; }
  function txt(cls, t) { const s = document.createElement('span'); s.className = cls; s.textContent = t; return s; }
  function render(v) {
    last = v; const o = opts();
    const anyLive = Object.entries(v.platforms || {}).some(([p, x]) => p !== 'test' && x.live);   // a connected platform with no count (X) shows while the stream is on
    const rows = Object.entries(v.platforms || {}).filter(([p, x]) => p !== 'test' && (!only || only.includes(p)) && (x.live || C.qbool('offline', false) || (x.connected && anyLive)))
      .sort((a, b) => name(a[0]).localeCompare(name(b[0]), 'en', { sensitivity: 'base' }));
    const total = rows.reduce((s, [, x]) => s + (x.live ? Number(x.count) || 0 : 0), 0);
    const box = document.createElement('div'); box.className = 'vw vw-' + o.layout; box.dataset.separate = o.separate ? '1' : '0';
    if (!o.separate) {
      const it = item('vw-combined'); const img = document.createElement('img'); img.className = 'vw-logo'; capIcon(img); img.src = '/static/icon-192.png'; img.alt = 'Off-Brand Stream Tools';
      it.append(img, txt('vw-num', fmt(total)), txt('vw-label', 'watching')); box.append(it);
    } else {
      for (const [p, x] of rows) { const it = item(x.live ? '' : 'off'); it.dataset.platform = p; const ic = brandIcon(p); it.append(ic, txt('vw-num', x.live ? fmt(x.count) : x.connected ? '\u2014' : 'offline')); box.append(it); }
      if (o.showTotal && rows.length) { const it = item('vw-total'); it.append(txt('vw-num', fmt(total)), txt('vw-label', 'total')); box.append(it); }
    }
    root.replaceChildren(box);
    if (C.qbool('fit', false)) fit();
  }
  // ?fit=1 (all-in-one overlay): shrink the font until the widget fits its box (vertical lists in a short box stay whole)
  const maxFont = C.qnum('font', 28, 8, 160);
  function fit() {
    let f = maxFont; const r = document.documentElement;
    r.style.setProperty('--chat-font', f + 'px');
    const box = root.firstElementChild; if (!box) return;
    for (let i = 0; i < 30 && f > 8 && (box.scrollWidth + 24 > window.innerWidth || box.scrollHeight + 16 > window.innerHeight); i++) { f = Math.max(8, Math.floor(f * 0.9)); r.style.setProperty('--chat-font', f + 'px'); }
  }
  window.addEventListener('resize', () => { if (C.qbool('fit', false)) fit(); });
  window.__renderViewers = render;   // used by screenshots/tests with sample data
  C.connect(`/ws/chat/${C.token()}?role=viewers`, { onMessage(m) {
    if (m.type === 'viewers') render(m);
    if (m.type === 'config' && m.settings && m.settings.viewerWidget) { cfg = { ...cfg, ...m.settings.viewerWidget }; render(last); }
    C.debug('ws ok ' + new Date().toLocaleTimeString());
  } });
  render({ platforms: {} });
})();
