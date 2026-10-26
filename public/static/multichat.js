'use strict';
// Multichat view controls for a chat log (dashboard live chat + /dashboard/chat): platform filter chips (multi-select,
// "All" resets) with message / unread counts, and a timestamps toggle. View-only: CSS classes on the log hide lines;
// TTS, stats and the overlay still get every message. Settings are remembered per user in localStorage.
(function () {
  const ORDER = ['antislave', 'kick', 'rumble', 'twitch', 'x', 'youtube'];
  function attach(log, bar) {
    if (!log || !bar) return { note() {} };
    const C = window.ChatCommon;
    const user = log.dataset.mcUser || 'me';
    const KEY = 'mc:' + user;
    let st = { only: null, ts: true };
    try { const j = JSON.parse(localStorage.getItem(KEY) || 'null'); if (j && typeof j === 'object') st = { only: Array.isArray(j.only) ? j.only.filter((p) => ORDER.includes(p)) : null, ts: j.ts !== false }; } catch { /* ignore */ }
    if (st.only && !st.only.length) st.only = null;
    const known = new Set((log.dataset.platforms || '').split(',').filter((p) => ORDER.includes(p)));
    if (st.only) st.only.forEach((p) => known.add(p));
    const count = {}, unread = {};
    const xs = log.dataset.xState || ''; const xWait = !!xs && xs !== 'subscribed';
    const group = document.createElement('div'); group.className = 'mc-group'; group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Filter chat by platform (long-press a chip to reorder)');
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } };
    const shown = (p) => !st.only || st.only.includes(p);
    const btn = (cls, label, onClick, kids) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'mc-chip ' + cls; b.setAttribute('aria-label', label); b.append(...kids); b.addEventListener('click', onClick); return b; };
    function apply() {
      for (const p of ORDER) log.classList.toggle('mc-hide-' + p, !shown(p));
      log.classList.toggle('mc-no-ts', !st.ts);
    }
    function render() {
      const list = window.ChipRail ? window.ChipRail.sort('mc:' + user, ORDER.filter((p) => known.has(p))) : ORDER.filter((p) => known.has(p));
      const all = btn('mc-all', 'Show all platforms', () => { st.only = null; for (const p of ORDER) unread[p] = 0; save(); apply(); render(); }, [document.createTextNode('All')]);
      all.setAttribute('aria-pressed', String(!st.only));
      const chips = list.map((p) => {
        const n = document.createElement('span'); n.className = 'mc-n';
        n.textContent = !shown(p) && unread[p] ? '+' + unread[p] : String(count[p] || 0);
        const b = btn('mc-p p-' + p + (!shown(p) && unread[p] ? ' unread' : ''), `${C.PLATFORM_NAMES[p]} chat${shown(p) ? ' (shown)' : ' (hidden)'}`, () => toggle(p), [C.icon(p), document.createTextNode(C.PLATFORM_NAMES[p]), n]);
        b.dataset.p = p;
        if (p === 'x' && xWait) { const w = document.createElement('span'); w.className = 'x-wait'; w.setAttribute('aria-hidden', 'true'); b.append(w); b.title = 'X chat is connected \u2014 waiting on X to approve Livestream access'; b.setAttribute('aria-label', 'X chat (waiting on X approval)'); }
        b.setAttribute('aria-pressed', String(!!st.only && st.only.includes(p)));
        if (!st.only) b.classList.add('all-on');
        return b;
      });
      const ts = btn('mc-ts', 'Show timestamps', () => { st.ts = !st.ts; save(); apply(); render(); }, [document.createTextNode('🕒 Time')]);
      ts.setAttribute('aria-pressed', String(st.ts));
      group.replaceChildren(all, ...chips);
      if (!group.isConnected) { bar.replaceChildren(group, ts); if (window.ChipRail) window.ChipRail.mount(group, { key: 'mc:' + user }); }
      else bar.lastElementChild.replaceWith(ts);
    }
    function toggle(p) {
      // from "All": solo the platform; afterwards each chip toggles on/off; none or every one selected = All
      if (!st.only) st.only = [p];
      else if (st.only.includes(p)) st.only = st.only.filter((x) => x !== p);
      else st.only = st.only.concat(p);
      if (!st.only.length || ORDER.filter((x) => known.has(x)).every((x) => st.only.includes(x))) st.only = null;
      if (shown(p)) unread[p] = 0;
      save(); apply(); render();
    }
    let pending = null;
    function note(msg, line) {
      if (line && !line.querySelector('time.ts')) {
        const t = document.createElement('time'); t.className = 'ts';
        t.textContent = new Date(msg.ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        line.prepend(t);
      }
      const p = msg.platform;
      if (!ORDER.includes(p)) return;
      if (!known.has(p)) known.add(p);
      count[p] = (count[p] || 0) + 1;
      if (!shown(p)) unread[p] = (unread[p] || 0) + 1;
      if (!pending) pending = requestAnimationFrame(() => { pending = null; render(); });
    }
    function reset() { for (const p of ORDER) { count[p] = 0; unread[p] = 0; } render(); }
    apply(); render();
    return { note, reset, state: () => st };
  }
  window.Multichat = { attach };
})();
