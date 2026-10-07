'use strict';
// /widget/emotes/<token>: emotes used in chat float up (style "float") or bounce around ("bounce").
// Query params override settings: ?max=40&size=64&duration=8&style=bounce
(function () {
  const C = window.ChatCommon;
  const root = document.getElementById('root');
  let S = { maxOnScreen: 40, size: 64, durationSec: 8, style: 'float' };
  const o = () => ({ max: C.qnum('max', S.maxOnScreen, 1, 200), size: C.qnum('size', S.size, 16, 256), dur: C.qnum('duration', S.durationSec, 2, 60), style: C.qp('style') || S.style });
  const live = [];
  function spawn(e) {
    const { max, size, dur, style } = o();
    while (live.length >= max) { const old = live.shift(); old.el.remove(); }
    const img = document.createElement('img');
    img.className = 'wall-emote'; img.src = e.url; img.alt = e.name;
    img.style.width = size + 'px'; img.style.height = size + 'px';
    const W = window.innerWidth, H = window.innerHeight;
    const item = { el: img, x: Math.random() * Math.max(1, W - size), y: style === 'bounce' ? Math.random() * Math.max(1, H - size) : H, vx: (Math.random() - 0.5) * 6, vy: style === 'bounce' ? (Math.random() - 0.5) * 6 : -(H + size) / (dur * 60), born: performance.now(), dur: dur * 1000, style, drift: Math.random() * Math.PI * 2 };
    if (style === 'bounce' && Math.abs(item.vy) < 1) item.vy = 2;
    img.onerror = () => { img.remove(); };
    root.append(img); live.push(item);
  }
  function frame(t) {
    const W = window.innerWidth, H = window.innerHeight, size = o().size;
    for (let i = live.length - 1; i >= 0; i--) {
      const it = live[i]; const age = t - it.born;
      if (age > it.dur) { it.el.remove(); live.splice(i, 1); continue; }
      if (it.style === 'bounce') {
        it.x += it.vx; it.y += it.vy;
        if (it.x < 0 || it.x > W - size) { it.vx = -it.vx; it.x = Math.max(0, Math.min(W - size, it.x)); }
        if (it.y < 0 || it.y > H - size) { it.vy = -it.vy; it.y = Math.max(0, Math.min(H - size, it.y)); }
      } else { it.y += it.vy; it.x += Math.sin(age / 400 + it.drift) * 0.8; }
      it.el.style.transform = `translate(${it.x.toFixed(1)}px, ${it.y.toFixed(1)}px)`;
      it.el.style.opacity = String(Math.min(1, (it.dur - age) / 800));
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  C.connect(`/ws/chat/${C.token()}?role=emotes`, {
    onMessage(m) {
      if (m.type === 'config' && m.settings && m.settings.emoteWall) S = m.settings.emoteWall;
      else if (m.type === 'emotes') for (const e of m.items.slice(0, 12)) if (/^https:\/\/files\.kick\.com\//.test(e.url)) spawn(e);
    },
  });
})();
