'use strict';
// Streamer-only chat header bits (dashboard chat card + pop-out chat/dock): a "Stream info" toggle that slides a
// per-platform panel down above the messages, and compact pills: live viewers (total; per-platform on hover/click)
// and active chatters (unique chatters in the last 5 or 10 minutes; click to switch, remembered).
// Never loaded on the public tip page.
(function () {
  const ORDER = ['antislave', 'kick', 'rumble', 'twitch', 'x', 'youtube'];
  const NAMES = { antislave: 'AntiSlave', kick: 'Kick', rumble: 'Rumble', twitch: 'Twitch', x: 'X', youtube: 'YouTube' };
  const get = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const fmt = (n) => Number(n || 0).toLocaleString();
  const icon = (p) => (window.ChatCommon && window.ChatCommon.icon ? window.ChatCommon.icon(p) : mk('span', 'pi pi-' + p));

  function mount({ left, right, panel, key = 'chat-info' }) {
    // Stream info toggle (top-left)
    const btn = mk('button', 'cs-info-btn'); btn.type = 'button';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v6M12 7.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    btn.append(mk('span', '', 'Stream info'));
    if (panel.id) btn.setAttribute('aria-controls', panel.id);
    panel.classList.add('cs-panel');
    const setOpen = (o) => { btn.setAttribute('aria-expanded', String(o)); panel.classList.toggle('open', o); panel.setAttribute('aria-hidden', String(!o)); put(key, o ? '1' : '0'); };
    btn.addEventListener('click', () => setOpen(btn.getAttribute('aria-expanded') !== 'true'));
    setOpen(get(key, '0') === '1');
    left.prepend(btn);
    const inner = mk('div', 'cs-inner'); const list = mk('ul', 'cs-plats'); inner.append(list); panel.append(inner);
    if (window.StreamInfoEditor && document.querySelector('meta[name="csrf"]')) window.StreamInfoEditor.mount(inner);

    // pills (top-right)
    const pills = mk('div', 'cs-pills');
    const vWrap = mk('div', 'cs-vwrap');
    const vBtn = mk('button', 'cs-pill cs-viewers'); vBtn.type = 'button'; vBtn.setAttribute('aria-expanded', 'false');
    const vNum = mk('b', '', '0'); vBtn.append(mk('span', 'cs-dot'), vNum, mk('span', 'cs-lbl', ' viewers'));
    const pop = mk('div', 'cs-pop'); pop.hidden = true; pop.setAttribute('role', 'tooltip');
    const showPop = (o) => { pop.hidden = !o; vBtn.setAttribute('aria-expanded', String(o)); };
    vBtn.addEventListener('click', (e) => { e.stopPropagation(); showPop(pop.hidden); });
    vWrap.addEventListener('mouseenter', () => showPop(true)); vWrap.addEventListener('mouseleave', () => showPop(false));
    document.addEventListener('click', () => showPop(false));
    vWrap.append(vBtn, pop);
    const cBtn = mk('button', 'cs-pill cs-chatters'); cBtn.type = 'button';
    const cNum = mk('b', '', '0'), cWin = mk('span', 'cs-lbl');
    cBtn.append(cNum, mk('span', 'cs-lbl', ' chatting'), cWin);
    let win = get('chat-active-min', '5') === '10' ? 10 : 5;
    cBtn.addEventListener('click', () => { win = win === 5 ? 10 : 5; put('chat-active-min', String(win)); recount(); });
    pills.append(vWrap, cBtn); right.append(pills);

    // active chatters
    const seen = new Map();   // platform:user -> last ts
    function recount() {
      const cut = Date.now() - win * 60e3; let n = 0;
      for (const [k, t] of seen) { if (t >= cut) n++; else if (t < Date.now() - 11 * 60e3) seen.delete(k); }
      cNum.textContent = fmt(n); cWin.textContent = ' · ' + win + 'm';
      cBtn.title = `Unique chatters in the last ${win} minutes (click for ${win === 5 ? 10 : 5})`;
      cBtn.setAttribute('aria-label', `${n} active chatters in the last ${win} minutes. Switch to ${win === 5 ? 10 : 5} minutes`);
    }
    function msg(m) {
      if (!m || m.system || m.type === 'system') return;
      const who = m.userId || m.user || m.displayName; if (!who) return;
      const ts = Number(m.ts) || Date.now();
      const k = (m.platform || '') + ':' + String(who).toLowerCase();
      if (!seen.has(k) || seen.get(k) < ts) seen.set(k, ts);
      recount();
    }
    setInterval(recount, 15e3); recount();

    function viewers(v) {
      if (!v) return; const ps = v.platforms || {};
      vNum.textContent = fmt(v.total);
      const anyLive = ORDER.some((p) => ps[p] && ps[p].live === true);
      vBtn.classList.toggle('live', anyLive);
      vBtn.setAttribute('aria-label', `${fmt(v.total)} live viewers. Show per-platform`);
      const rows = ORDER.map((p) => {
        const x = ps[p]; const live = !!(x && x.live === true);
        const li = mk('li', live ? 'live' : x ? 'off' : 'na'); li.append(icon(p), mk('span', '', NAMES[p]), mk('b', '', live ? fmt(x.count) : x ? 'offline' : 'not connected'));
        return li;
      });
      pop.replaceChildren(mk('strong', '', 'Live viewers'), ...rows.map((r) => r.cloneNode(true)));
      list.replaceChildren(...rows);
    }
    return { msg, history: (ms) => { for (const m of ms || []) msg(m); }, viewers };
  }
  window.ChatStats = { mount };
})();
