'use strict';
// Pop-out chat / OBS chat dock. Signed in: SSE /api/chat/stream. Dock (data-token): WebSocket /ws/chat/<token> (no TTS).
(function () {
  const C = window.ChatCommon;
  const log = document.getElementById('po-log'), jump = document.getElementById('po-jump'), statusEl = document.getElementById('po-status');
  const filtersEl = document.getElementById('po-filters');
  const token = document.body.dataset.token || '';
  const MAX = 500;
  const store = (k, v) => { try { if (v === undefined) return localStorage.getItem('po.' + k); localStorage.setItem('po.' + k, v); } catch { return null; } return null; };
  const hidden = new Set(JSON.parse(store('hidden') || '[]'));
  const seen = new Set();
  const RAIL = 'po:' + (document.body.dataset.mcUser || 'me');
  const xs = document.body.dataset.xState || ''; const xWait = !!xs && xs !== 'subscribed';
  if (window.ChipRail) window.ChipRail.mount(filtersEl, { key: RAIL });
  let follow = true;

  // density
  const dBtn = document.getElementById('po-density');
  function density(d) { document.body.classList.toggle('density-compact', d === 'compact'); document.body.classList.toggle('density-comfortable', d !== 'compact'); dBtn.setAttribute('aria-pressed', String(d === 'compact')); dBtn.textContent = d === 'compact' ? 'Comfortable' : 'Compact'; store('density', d); }
  density(store('density') || 'comfortable');
  dBtn.addEventListener('click', () => density(document.body.classList.contains('density-compact') ? 'comfortable' : 'compact'));

  // platform filters
  function chip(p) {
    if (seen.has(p) || !p) return; seen.add(p);
    const b = document.createElement('button'); b.type = 'button'; b.className = 'po-chip'; b.dataset.p = p;
    b.append(C.icon(p), document.createTextNode((C.PLATFORM_NAMES && C.PLATFORM_NAMES[p]) || p));
    const sync = () => { b.setAttribute('aria-pressed', String(!hidden.has(p))); b.classList.toggle('off', hidden.has(p)); };
    b.addEventListener('click', () => { if (hidden.has(p)) hidden.delete(p); else hidden.add(p); store('hidden', JSON.stringify([...hidden])); sync(); applyFilter(); });
    sync();
    const ORDER = ['antislave', 'kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube', 'test'];   // alphabetical, as everywhere
    const saved = window.ChipRail ? window.ChipRail.load(RAIL) : [];
    const r = (x) => { const i = saved.indexOf(x); if (i >= 0) return i; const j = ORDER.indexOf(x); return 1000 + (j < 0 ? 99 : j); };
    if (p === 'x' && xWait) { const w = document.createElement('span'); w.className = 'x-wait'; w.setAttribute('aria-hidden', 'true'); b.append(w); b.title = 'X chat is connected \u2014 waiting on X to approve Livestream access'; }
    const next = [...filtersEl.children].find((c) => r(c.dataset.p) > r(p));
    filtersEl.insertBefore(b, next || null);
  }
  (document.body.dataset.platforms || '').split(',').filter(Boolean).forEach((p) => chip(p));
  function applyFilter() { log.querySelectorAll('.pm').forEach((el) => { el.hidden = hidden.has(el.dataset.platform); }); if (follow) toEnd(); }

  // copy
  const lineText = (el) => { const l = el.querySelector('.line'); return l ? l.textContent.replace(/\s+/g, ' ').trim() : ''; };
  async function copy(text, btn) {
    try { await navigator.clipboard.writeText(text); }
    catch { const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); try { document.execCommand('copy'); } catch {} t.remove(); }
    if (btn) { const o = btn.textContent; btn.textContent = 'Copied'; btn.classList.add('ok'); setTimeout(() => { btn.textContent = o; btn.classList.remove('ok'); }, 1200); }
  }
  document.getElementById('po-copyall').addEventListener('click', (e) => copy([...log.querySelectorAll('.pm:not([hidden])')].map(lineText).join('\n'), e.currentTarget));
  log.addEventListener('click', (e) => { const b = e.target.closest('.po-copy'); if (b) copy(lineText(b.closest('.pm')), b); });

  // auto-scroll with pause when the user scrolls up
  const atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const toEnd = () => { log.scrollTop = log.scrollHeight; };
  log.addEventListener('scroll', () => { follow = atEnd(); if (follow) jump.hidden = true; });
  jump.addEventListener('click', () => { follow = true; toEnd(); jump.hidden = true; });

  function add(msg) {
    if (!msg) return;
    const empty = log.querySelector('.po-empty'); if (empty) empty.remove();
    chip(msg.platform);
    const wrap = document.createElement('div'); wrap.className = 'pm' + (msg.kind === 'event' ? ' ev' : ''); wrap.dataset.platform = msg.platform || ''; wrap.dataset.id = String(msg.id || '');
    const line = C.renderMessage(msg, { badges: true, icons: true });
    const ts = document.createElement('time'); ts.className = 'po-ts'; ts.textContent = new Date(msg.ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const b = document.createElement('button'); b.type = 'button'; b.className = 'po-copy'; b.textContent = 'Copy'; b.setAttribute('aria-label', 'Copy message');
    wrap.append(ts, line, b);
    wrap.hidden = hidden.has(wrap.dataset.platform);
    log.append(wrap);
    while (log.children.length > MAX) log.firstElementChild.remove();
    if (follow) toEnd(); else if (!wrap.hidden) jump.hidden = false;
  }
  const del = (id) => { const el = log.querySelector(`.pm[data-id="${CSS.escape(String(id))}"]`); if (el) el.classList.add('deleted'); };
  const history = (msgs) => { log.replaceChildren(); for (const m of msgs || []) add(m); follow = true; toEnd(); };
  const say = (t) => { statusEl.textContent = t; statusEl.classList.toggle('show', !!t); };

  const csL = document.getElementById('cs-left'), csR = document.getElementById('cs-right'), csP = document.getElementById('chat-info');
  const cs = window.ChatStats && csL ? window.ChatStats.mount({ left: csL, right: csR, panel: csP, key: 'po-chat-info' }) : { msg() {}, history() {}, viewers() {} };
  if (token) {
    C.connect(`/ws/chat/${token}?role=chat&tts=0`, {
      onOpen() { say(''); }, onClose() { say('Reconnecting\u2026'); },
      onMessage(m) { if (m.type === 'history') { history(m.msgs); cs.history(m.msgs); } else if (m.type === 'msg') { add(m.msg); cs.msg(m.msg); } else if (m.type === 'viewers') cs.viewers(m); else if (m.type === 'delete') del(m.id); },
    });
  } else {
    const es = new EventSource('/api/chat/stream');
    es.onopen = () => say('');
    es.onerror = () => say('Reconnecting\u2026');
    es.addEventListener('history', (e) => { const h = JSON.parse(e.data); history(h); cs.history(h); });
    es.addEventListener('msg', (e) => { const m = JSON.parse(e.data).msg; add(m); cs.msg(m); });
    es.addEventListener('viewers', (e) => cs.viewers(JSON.parse(e.data)));
    es.addEventListener('status', (e) => { const s = JSON.parse(e.data); if (s && s.viewers) cs.viewers(s.viewers); });
    es.addEventListener('delete', (e) => del(JSON.parse(e.data).id));
  }
})();
