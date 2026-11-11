'use strict';
// Dashboard command center: mobile tabs, live combined chat + viewer counts + events feed (one Server-Sent Events
// stream: /api/chat/stream), alert replay, and live stats refresh with the platform filter. DOM built with
// textContent only (strict CSP, no innerHTML).
(function () {
  const dash = document.getElementById('dash');
  if (!dash) return;
  const setStat = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  const paintBroadcast = (s) => {
    const stats = (s && s.stats) || {};
    setStat('dash-bitrate', stats.bitrate || '—');
    setStat('dash-fps', stats.fps == null ? '—' : String(stats.fps));
    setStat('dash-dropped', stats.dropped == null ? '—' : String(stats.dropped));
    setStat('dash-lagged', stats.lagged == null ? '—' : String(stats.lagged));
    setStat('dash-reconnects', s && s.reconnects != null ? String(s.reconnects) : '0');
    setStat('dash-recording', s && s.recording && s.recording.on ? 'On' : 'Off');
    const line = document.getElementById('dash-outputs');
    if (line) line.textContent = (s && s.outputs && s.outputs.length) ? s.outputs.map((row) => `${row.label || row.id} ${row.state}`).join(' · ') : 'No output yet.';
  };
  if (location.search.includes('stats=1')) {
    paintBroadcast({ stats: { bitrate: '6000kbits/s', fps: 60, dropped: 0, lagged: 1 }, reconnects: 1, recording: { on: true }, outputs: [{ label: 'ingest', state: 'reconnecting' }] });
  } else if (window.bc && window.bc.onStatus) window.bc.onStatus(paintBroadcast);
  const C = window.ChatCommon;
  const statsBox = document.getElementById('dash-stats');
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const NAMES = { rumble: 'Rumble', kick: 'Kick', x: 'X', antislave: 'AntiSlave', twitch: 'Twitch', youtube: 'YouTube', tiktok: 'TikTok', test: 'Test' };
  const EVENT_LABEL = { tip: 'Tip', rant: 'Rant', follow: 'Follow', sub: 'Sub', gift_sub: 'Gifted subs', kicks: 'KICKs' };
  const el = (tag, props = {}, kids = []) => { const n = document.createElement(tag); Object.assign(n, props); for (const k of kids) if (k !== null && k !== undefined) n.append(k); return n; };
  const fmt = (n) => Number(n || 0).toLocaleString();
  const localTime = (ts) => new Date(Number(ts)).toLocaleString();
  const localize = (root) => root.querySelectorAll('time[data-ts]').forEach((t) => { t.textContent = localTime(t.dataset.ts); });
  localize(dash);

  // ---- tabs (only visible on narrow screens; CSS shows every panel on wide screens) ----
  const tabs = [...dash.querySelectorAll('.dash-tabs [data-tab]')];
  function setTab(name) {
    dash.dataset.tab = name;
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.tab === name));
    try { localStorage.setItem('dash-tab', name); } catch { /* private mode */ }
    // deferred: on load the chat log below is not initialised yet (calling scrollChat here threw a ReferenceError
    // when the remembered tab was Chat, which killed this script before the tab handlers existed -> stuck on Chat)
    if (name === 'live') requestAnimationFrame(() => { try { scrollChat(true); } catch { /* ignore */ } });
  }
  // handlers first, so nothing that fails later can leave the tabs dead
  for (const t of tabs) t.addEventListener('click', () => setTab(t.dataset.tab));
  dash.classList.add('js');
  let saved = 'stats'; try { saved = localStorage.getItem('dash-tab') || 'stats'; } catch { /* ignore */ }
  setTab(tabs.some((t) => t.dataset.tab === saved) ? saved : 'stats');

  // ---- live chat ----
  const log = document.getElementById('chat-log');
  const conn = document.getElementById('chat-conn');
  const mc = window.Multichat ? window.Multichat.attach(log, document.getElementById('mc-bar')) : { note() {}, reset() {} };
  function scrollChat(force) { if (force || log.scrollHeight - log.scrollTop - log.clientHeight < 60) log.scrollTop = log.scrollHeight; }
  // one bad message must never break the page: render errors are contained (and reported by err-report.js)
  const safe = (fn) => function () { try { return fn.apply(this, arguments); } catch (e) { setTimeout(() => { throw e; }); } };
  const addLine = safe(addLineRaw);
  function addLineRaw(msg) {
    if (!msg || typeof msg !== 'object') return;
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const ph = log.querySelector('p.muted'); if (ph) ph.remove();
    const line = C.renderMessage(msg, {});
    mc.note(msg, line); if (cs) cs.msg(msg);
    log.append(line);
    while (log.children.length > 200) log.firstElementChild.remove();
    if (stick) log.scrollTop = log.scrollHeight;
  }

  // ---- viewers ----
  const strip = document.getElementById('viewer-strip');
  const csL = document.getElementById('cs-left'), csR = document.getElementById('cs-right'), csP = document.getElementById('chat-info');
  const cs = window.ChatStats && csL && csR && csP ? window.ChatStats.mount({ left: csL, right: csR, panel: csP, key: 'dash-chat-info' }) : null;
  function renderViewers(v) {
    if (!v) return;
    const ps = v.platforms || {};
    const total = document.getElementById('viewers-total'); if (total) total.textContent = fmt(v.total);
    for (const p of ['antislave', 'kick', 'rumble', 'twitch', 'x', 'youtube']) {
      const b = dash.querySelector(`[data-viewers="${p}"]`);
      if (b) b.textContent = ps[p] && ps[p].live ? fmt(ps[p].count) : 'offline';
    }
    // one pill per platform: Live only when that platform's API positively reported a live stream; no data = Not connected
    const chips = ['antislave', 'kick', 'rumble', 'twitch', 'x', 'youtube'].map((p) => {
      const x = ps[p]; const live = !!(x && x.live === true);
      const name = (C.PLATFORM_NAMES && C.PLATFORM_NAMES[p]) || p;
      if (!live && !x) return el('span', { className: 'vchip na', title: name + ': not connected', ariaLabel: name + ' not connected' }, [C.icon(p)]);   // compact: icon only
      if (live && x.url && /^https:\/\/(x|twitter)\.com\//.test(x.url)) return el('a', { className: 'vchip live', href: x.url, target: '_blank', rel: 'noopener', title: name + ': live' + (x.title ? ' \u00b7 ' + x.title : '') }, [C.icon(p), el('b', { textContent: 'LIVE ' + fmt(x.count) })]);
      return el('span', { className: 'vchip' + (live ? ' live' : ' offline'), title: name + (live ? ': live' + (x.title ? ' \u00b7 ' + x.title : '') : ': offline') },
        [C.icon(p), el('b', { textContent: live ? 'LIVE ' + fmt(x.count) : 'Offline' })]);
    });
    if (cs) cs.viewers(v);
    // studio top bar: LIVE badge, total viewers, uptime (since = earliest live start across platforms)
    const sv = document.getElementById('studio-viewers'); if (sv) sv.textContent = fmt(v.total);
    const anyLive = Object.values(ps).some((x) => x && x.live === true);
    const badge = document.querySelector('[data-studio-badge]'); if (badge) { badge.textContent = anyLive ? 'LIVE' : 'OFFLINE'; badge.classList.toggle('on', anyLive); }
    const up = document.getElementById('studio-uptime'); if (up) up.dataset.since = anyLive && v.since ? String(v.since) : '';
    if (strip) strip.replaceChildren(el('span', { className: 'vchip total' }, [el('span', { textContent: 'Viewers ' }), el('b', { textContent: fmt(v.total) })]), ...chips);
    const tile = dash.querySelector('[data-stat="viewers"]');
    const sp = statsBox.dataset.platform;
    if (tile && sp !== 'stripe' && sp !== 'paypal') tile.textContent = fmt(sp === 'all' ? v.total : (ps[sp] && ps[sp].live ? ps[sp].count : 0));
  }

  // ---- events feed + replay ----
  const events = document.getElementById('events');
  const replayOut = document.getElementById('replay-result');
  function eventRow(a) {
    const type = a.event_type || 'tip';
    const what = window.AlertCore ? window.AlertCore.amountText(a, (x, c) => Number(x).toFixed(2) + ' ' + c) : '';
    const via = a.platform && a.platform !== 'any' ? a.platform : a.source;
    const top = el('div', {}, [el('b', { className: 'ev-who', textContent: a.donor || 'Anonymous' }), ' ', el('span', { className: 'pill ev-type', textContent: EVENT_LABEL[type] || type }),
      what ? ' ' : null, what ? el('b', { className: 'ev-amt', textContent: what }) : null]);
    const meta = el('small', { className: 'muted' }, [el('time', { textContent: localTime(a.ts) }), ` · ${a.platform} / ${a.source}`]);
    const main = el('div', { className: 'ev-main' }, [top, a.message ? el('div', { className: 'ev-msg', textContent: a.message }) : null, meta]);
    const btn = el('button', { type: 'button', className: 'secondary small ev-replay', textContent: 'Replay', title: 'Show this alert on the overlay again' });
    btn.dataset.replay = String(a.id);
    const li = el('li', { className: 'ev new ev-' + type.replace(/[^a-z_]/g, '') }, [C.icon(NAMES[via] ? via : 'test'), main, btn]);
    li.dataset.id = String(a.id);
    return li;
  }
  function addEvent(a) {
    if (events.querySelector(`[data-id="${Number(a.id)}"]`)) return;
    const none = document.getElementById('no-events'); if (none) none.remove();
    events.prepend(eventRow(a));
    while (events.children.length > 50) events.lastElementChild.remove();
    scheduleStats(1500);
  }
  events.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-replay]'); if (!b) return;
    b.disabled = true;
    try {
      const r = await fetch('/api/alerts/replay', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ id: Number(b.dataset.replay) }) });
      const j = await r.json().catch(() => ({}));
      replayOut.textContent = r.ok ? (j.delivered ? 'Replayed on your overlay.' : 'No overlay is connected right now, so nothing was shown.') : 'Replay failed: ' + (j.error || r.status);
    } catch (err) { replayOut.textContent = 'Replay failed: ' + err.message; }
    setTimeout(() => { b.disabled = false; }, 1500);
  });

  // ---- one SSE stream for chat, viewers, events ----
  function stream() {
    const es = new EventSource('/api/chat/stream');
    es.onopen = () => { conn.textContent = 'live'; conn.className = 'muted inline ok'; };
    es.onerror = () => { conn.textContent = 'reconnecting…'; conn.className = 'muted inline warn'; };
    es.addEventListener('history', safe((e) => { log.replaceChildren(); mc.reset(); const h = JSON.parse(e.data); if (!h.length) log.append(el('p', { className: 'muted', textContent: 'No chat yet. Messages from every connected platform show up here.' })); for (const m of h) addLine(m); scrollChat(true); }));
    es.addEventListener('msg', safe((e) => addLine(JSON.parse(e.data).msg)));
    es.addEventListener('delete', safe((e) => { const id = JSON.parse(e.data).id; const n = log.querySelector(`[data-id="${CSS.escape(String(id))}"]`); if (n) n.classList.add('deleted'); }));
    es.addEventListener('viewers', safe((e) => renderViewers(JSON.parse(e.data))));
    es.addEventListener('status', safe((e) => { const s = JSON.parse(e.data); if (s && s.viewers) renderViewers(s.viewers); }));
    es.addEventListener('alert', safe((e) => addEvent(JSON.parse(e.data))));
  }
  stream();

  // ---- stats: browser time zone, platform filter, periodic refresh ----
  const tz = String(-new Date().getTimezoneOffset());
  statsBox.querySelectorAll('a[href^="/dashboard?"]').forEach((a) => { const u = new URL(a.href); u.searchParams.set('tz', tz); a.href = u.pathname + '?' + u.searchParams.toString(); });
  // stat tile: compact currency ($85.00) so it never wraps; the table keeps "85.00 USD"
  const cash = (t) => { const e = Object.entries(t || {}); if (!e.length) return '0'; return e.map(([c, v]) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: c }).format(v); } catch { return Number(v).toFixed(2) + ' ' + c; } }).join(' + '); };
  const money = (t) => { const e = Object.entries(t || {}); return e.length ? e.map(([c, v]) => Number(v).toFixed(2) + ' ' + c).join(' + ') : '0.00'; };
  const set = (sel, v) => { const n = statsBox.querySelector(sel); if (n) n.textContent = v; };
  function renderStats(d) {
    set('[data-stat="tips"]', cash(d.tips.totals)); set('[data-stat-sub="tips"]', `${fmt(d.tips.count)} tip${d.tips.count === 1 ? '' : 's'}`);
    if (d.chat) { set('[data-stat="chat"]', fmt(d.chat.messages)); set('[data-stat-sub="viewers"]', 'peak ' + fmt(d.chat.peakViewers)); }
    if (d.viewers !== null && d.viewers !== undefined) set('[data-stat="viewers"]', fmt(d.viewers));
    set('[data-stat="follows"]', fmt(d.events.follow)); set('[data-stat="subs"]', fmt(d.events.sub + d.events.gift_sub)); set('[data-stat-sub="subs"]', fmt(d.events.gift_sub) + ' gifted');
    set('[data-stat="kicks"]', fmt(d.events.kicks)); set('[data-stat="rants"]', fmt(d.events.rant));
    for (const b of d.breakdown || []) {
      const row = statsBox.querySelector(`tr[data-row="${b.key}"]`); if (!row) continue;
      const cell = (c, v) => { const n = row.querySelector(`[data-col="${c}"]`); if (n) n.textContent = v; };
      cell('tips', `${money(b.tips.totals)} (${fmt(b.tips.count)})`); cell('follows', fmt(b.events.follow)); cell('subs', fmt(b.events.sub + b.events.gift_sub));
      cell('chat', b.chat ? fmt(b.chat.messages) : '–'); cell('viewers', b.viewers === null ? '–' : fmt(b.viewers));
    }
  }
  async function loadStats() {
    if (document.hidden) return;
    const q = new URLSearchParams({ platform: statsBox.dataset.platform, period: statsBox.dataset.period, tz });
    try { const r = await fetch('/api/dashboard/stats?' + q, { credentials: 'same-origin' }); if (r.ok) renderStats(await r.json()); } catch { /* offline */ }
  }
  let statsTimer = null;
  function scheduleStats(ms) { clearTimeout(statsTimer); statsTimer = setTimeout(loadStats, ms); }
  if (statsBox.dataset.tz !== tz) loadStats();
  setInterval(loadStats, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadStats(); });
})();
