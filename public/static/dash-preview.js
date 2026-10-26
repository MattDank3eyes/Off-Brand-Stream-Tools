'use strict';
// Dashboard Preview panel: 16:9 stage = stream player (first live platform, picker for the others, offline card
// otherwise) + the streamer's own /studio overlay scaled on top. Muted. On/off and mode are remembered per user.
(function () {
  const card = document.getElementById('pv'); if (!card) return;
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const body = document.getElementById('pv-body'), stage = document.getElementById('pv-stage');
  const player = document.getElementById('pv-player'), ov = document.getElementById('pv-ov');
  const sel = document.getElementById('pv-src'), onBox = document.getElementById('pv-on');
  let data = null, mode = card.dataset.mode || 'stream', loaded = false, current = '';
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const save = (patch) => fetch('/api/dash/preview/prefs', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(patch) }).catch(() => {});
  function scale() {   // the overlay is a 1920x1080 page: scale it to the stage width
    const w = stage.clientWidth; if (!w) return;
    const f = ov.querySelector('iframe'); if (f) f.style.transform = 'scale(' + (w / 1920) + ')';
  }
  function frame(src, title, cls) { const f = document.createElement('iframe'); f.src = src; f.title = title; if (cls) f.className = cls; f.setAttribute('allow', 'autoplay; fullscreen'); f.setAttribute('allowfullscreen', ''); f.referrerPolicy = 'strict-origin-when-cross-origin'; return f; }
  function showPlayer() {
    sel.hidden = mode !== 'stream' || !data || data.sources.length < 2;
    stage.classList.toggle('ov-only', mode === 'overlay');
    if (mode !== 'stream' || !data) { player.replaceChildren(); current = ''; return; }
    const s = data.sources.find((x) => x.platform === sel.value) || data.sources[0];
    if (!s) {
      current = '';
      const off = el('div', 'pv-off'); off.append(el('b', '', 'No stream to show'), el('span', 'muted', 'Add your Kick, Rumble or Twitch link in Profile to preview your stream here.'));
      player.replaceChildren(off); return;
    }
    if (current === s.src) return;
    current = s.src;
    const badge = el('span', 'pv-badge' + (s.live ? ' live' : ''), s.live ? 'LIVE \u00B7 ' + s.label : 'Offline \u00B7 ' + s.label);
    if (!s.live) {   // offline card (the player would only show a placeholder)
      const off = el('div', 'pv-off'); off.append(el('b', '', s.label + ' is offline'), el('span', 'muted', 'The player appears here as soon as you go live.'));
      player.replaceChildren(off, badge); return;
    }
    player.replaceChildren(frame(s.src, s.label + ' player', 'pv-frame'), badge);
  }
  async function load() {
    try { const r = await fetch('/api/dash/preview', { credentials: 'same-origin', cache: 'no-store' }); if (!r.ok) return; data = await r.json(); } catch { return; }
    const prev = sel.value;
    sel.replaceChildren(...data.sources.map((s) => { const o = el('option', '', s.label + (s.live ? ' (live)' : '')); o.value = s.platform; return o; }));
    if (prev && data.sources.some((s) => s.platform === prev)) sel.value = prev;
    if (!ov.firstChild) { ov.append(frame(data.overlay, 'Your overlay', 'pv-ov-frame')); }
    loaded = true; showPlayer(); scale();
  }
  function setOn(on) {
    body.hidden = !on; card.classList.toggle('on', on);
    if (on && !loaded) load();
    if (!on) { player.replaceChildren(); ov.replaceChildren(); loaded = false; current = ''; }   // stop streams when hidden
    setTimeout(scale, 0);
  }
  onBox.addEventListener('change', () => { setOn(onBox.checked); save({ on: onBox.checked }); });
  card.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    mode = b.dataset.mode; card.querySelectorAll('[data-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    showPlayer(); save({ mode });
  }));
  sel.addEventListener('change', showPlayer);
  if (window.ResizeObserver) new ResizeObserver(scale).observe(stage); else window.addEventListener('resize', scale);
  setInterval(() => { if (onBox.checked) load(); }, 60000);   // live status changes
  // reflect the Overlay controls (hidden / paused) on the preview
  const flags = el('div', 'pv-flags'); card.querySelector('.card-head h2').after(flags);
  window.addEventListener('ovc-state', (e) => {
    const st = e.detail || {}; flags.replaceChildren();
    if (st.hidden) flags.append(el('span', 'pv-flag', 'Overlay hidden'));
    if (st.paused) flags.append(el('span', 'pv-flag amber', 'Alerts paused' + (st.held ? ' \u00B7 ' + st.held + ' held' : '')));
  });
  setOn(onBox.checked);
})();
