'use strict';
// /widget/emotes/<token>: emotes used in chat float up (style "float") or bounce around ("bounce").
// Query params override settings: ?max=40&size=64&duration=8&style=bounce
(function () {
  const C = window.ChatCommon;
  const root = document.getElementById('root');
  let S = { maxOnScreen: 40, size: 64, durationSec: 8, style: 'float' };
  const o = () => ({ max: C.qnum('max', S.maxOnScreen, 1, 200), size: C.qnum('size', S.size, 16, 256), dur: C.qnum('duration', S.durationSec, 2, 60), style: C.qp('style') || S.style });
  const live = [];
  let raf = 0;
  const FRAME = 1000 / 60;   // motion is defined at 60fps; scale by real elapsed time so a slower OBS capture still crosses the screen in `duration`
  function drop(it) {
    const i = live.indexOf(it);
    if (i >= 0) live.splice(i, 1);
    try { it.el.remove(); } catch { /* already gone */ }
  }
  function kick() {
    if (raf || !live.length || document.hidden) return;
    raf = requestAnimationFrame(frame);
  }
  function spawn(e) {
    const { max, size, dur, style } = o();
    while (live.length >= max) drop(live[0]);
    const img = document.createElement('img');
    img.className = 'wall-emote'; img.alt = e.name; img.decoding = 'async';
    img.style.width = size + 'px'; img.style.height = size + 'px';
    const W = window.innerWidth, H = window.innerHeight;
    const now = performance.now();
    const item = { el: img, x: Math.random() * Math.max(1, W - size), y: style === 'bounce' ? Math.random() * Math.max(1, H - size) : H, vx: (Math.random() - 0.5) * 6, vy: style === 'bounce' ? (Math.random() - 0.5) * 6 : -(H + size) / (dur * 60), born: now, t: now, dur: dur * 1000, style, drift: Math.random() * Math.PI * 2, op: '' };
    if (style === 'bounce' && Math.abs(item.vy) < 1) item.vy = 2;
    let failed = false;
    img.onerror = () => { failed = true; drop(item); };
    root.append(img); live.push(item);
    img.src = e.url;   // may fail synchronously; drop() then removes it before we schedule a frame
    if (!failed) kick();
  }
  function frame(t) {
    raf = 0;
    if (document.hidden) return;
    const W = window.innerWidth, H = window.innerHeight, size = o().size;
    for (let i = live.length - 1; i >= 0; i--) {
      const it = live[i]; const age = t - it.born;
      if (age > it.dur) { drop(it); continue; }
      const dt = Math.min(64, Math.max(0, t - it.t)); it.t = t;
      const steps = dt / FRAME;
      if (it.style === 'bounce') {
        it.x += it.vx * steps; it.y += it.vy * steps;
        if (it.x < 0 || it.x > W - size) { it.vx = -it.vx; it.x = Math.max(0, Math.min(W - size, it.x)); }
        if (it.y < 0 || it.y > H - size) { it.vy = -it.vy; it.y = Math.max(0, Math.min(H - size, it.y)); }
      } else { it.y += it.vy * steps; it.x += Math.sin(age / 400 + it.drift) * 0.8 * steps; }
      it.el.style.transform = `translate3d(${it.x.toFixed(1)}px, ${it.y.toFixed(1)}px, 0)`;
      const op = String(Math.min(1, (it.dur - age) / 800));
      if (op !== it.op) { it.op = op; it.el.style.opacity = op; }
    }
    kick();
  }
  document.addEventListener('visibilitychange', kick);
  C.connect(`/ws/chat/${C.token()}?role=emotes`, {
    onMessage(m) {
      if (m.type === 'config' && m.settings && m.settings.emoteWall) S = m.settings.emoteWall;
      else if (m.type === 'emotes') for (const e of m.items.slice(0, 12)) if (/^https:\/\/files\.kick\.com\//.test(e.url)) spawn(e);
    },
  });
})();
