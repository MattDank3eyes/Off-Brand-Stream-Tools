'use strict';
// /widget/viewers/<token>: total viewers across platforms + per platform. ?total=0 hides the total,
// ?platforms=kick,rumble limits the list, ?font=32 sets the size, ?offline=1 also lists offline platforms.
(function () {
  const C = window.ChatCommon;
  const root = document.getElementById('root');
  const only = C.qp('platforms') ? C.qp('platforms').split(',') : null;
  document.documentElement.style.setProperty('--chat-font', C.qnum('font', 28, 8, 160) + 'px');
  const fmt = (n) => Number(n || 0).toLocaleString();
  function render(v) {
    root.replaceChildren();
    const rows = Object.entries(v.platforms || {}).filter(([p, x]) => (!only || only.includes(p)) && (x.live || C.qbool('offline', false)));
    if (C.qbool('total', true)) {
      const t = document.createElement('div'); t.className = 'vtotal';
      const n = document.createElement('span'); n.className = 'vnum'; n.textContent = fmt(rows.reduce((s, [, x]) => s + (x.live ? x.count : 0), 0));
      const l = document.createElement('span'); l.className = 'vlabel'; l.textContent = ' watching';
      t.append(n, l); root.append(t);
    }
    for (const [p, x] of rows) {
      const r = document.createElement('div'); r.className = 'vrow' + (x.live ? '' : ' off');
      const n = document.createElement('span'); n.className = 'vnum'; n.textContent = x.live ? fmt(x.count) : 'offline';
      r.append(C.icon(p), n); root.append(r);
    }
  }
  C.connect(`/ws/chat/${C.token()}?role=viewers`, { onMessage(m) { if (m.type === 'viewers') render(m); C.debug('ws ok ' + new Date().toLocaleTimeString()); } });
  render({ platforms: {} });
})();
