'use strict';
// Stream team chat (dashboard tab + /team-chat pop-out). Live over SSE; send/delete via JSON + CSRF.
(function () {
  const root = document.querySelector('[data-team-chat]'); if (!root) return;
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const ROLE = { owner: 'Owner', admin: 'Admin', mod: 'Mod', editor: 'Editor' };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const list = el('div', 'tc-list'); list.setAttribute('aria-live', 'polite'); list.setAttribute('role', 'log');
  const empty = el('p', 'muted small tc-empty', 'No team messages yet. Say hi to your mods and editors.');
  const form = el('form', 'tc-form'); const inp = el('input'); inp.type = 'text'; inp.maxLength = 500; inp.placeholder = 'Message your team (@name to mention)'; inp.setAttribute('aria-label', 'Team chat message');
  const send = el('button', '', 'Send'); send.type = 'submit'; const err = el('p', 'tc-err small'); err.setAttribute('role', 'status');
  form.append(inp, send); root.append(list, empty, form, err);
  let me = '', role = '', unread = 0, ids = new Set();
  const tabs = document.querySelectorAll('[data-tc-tab]'), badge = document.querySelector('[data-tc-badge]');
  const teamOpen = () => !tabs.length || !document.querySelector('[data-tc-pane="team"]').hidden;
  const setBadge = () => { if (!badge) return; badge.hidden = !unread; badge.textContent = unread > 99 ? '99+' : String(unread); };
  tabs.forEach((b) => b.addEventListener('click', () => {
    const which = b.dataset.tcTab;
    tabs.forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-selected', String(on)); });
    document.querySelectorAll('[data-tc-pane]').forEach((p) => { p.hidden = p.dataset.tcPane !== which; });
    if (which === 'team') {
      const log = document.getElementById('chat-log'); if (log && log.offsetHeight) list.style.height = log.offsetHeight + 'px';
      unread = 0; setBadge(); list.scrollTop = list.scrollHeight;
    }
    try { localStorage.setItem('tc-tab', which); } catch { /* ignore */ }
  }));
  const fmt = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const api = async (body) => {
    const r = await fetch('/api/team-chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Could not send.'); return j;
  };
  function row(m) {
    if (ids.has(m.id)) return; ids.add(m.id);
    const d = el('div', 'tc-msg'); d.dataset.id = m.id;
    const mention = me && new RegExp('(^|\\W)@' + me.replace(/[^\w-]/g, '') + '\\b', 'i').test(m.text);
    if (mention) d.classList.add('mention'); if (m.user === me) d.classList.add('mine');
    const head = el('div', 'tc-head'); head.append(el('b', '', m.user), el('span', 'role-chip r-' + m.role, ROLE[m.role] || m.role));
    const t = el('time', 'muted', fmt(m.ts)); t.dateTime = new Date(m.ts).toISOString(); t.title = new Date(m.ts).toLocaleString(); head.append(t);
    const acts = el('span', 'tc-acts');
    const cp = el('button', 'tc-act', 'Copy'); cp.type = 'button'; cp.addEventListener('click', () => { if (navigator.clipboard) navigator.clipboard.writeText(m.text).then(() => { cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy'; }, 1200); }); }); acts.append(cp);
    if (m.user === me || role === 'owner' || role === 'admin') { const del = el('button', 'tc-act danger', 'Delete'); del.type = 'button'; del.addEventListener('click', () => api({ delete: m.id }).catch((e) => { err.textContent = e.message; })); acts.append(del); }
    head.append(acts);
    const body = el('div', 'tc-text');
    String(m.text).split(/(@[\w-]{2,40})/).forEach((part) => { if (/^@[\w-]{2,40}$/.test(part)) body.append(el('span', 'tc-at', part)); else body.append(document.createTextNode(part)); });
    d.append(head, body);
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.append(d); empty.hidden = true;
    if (atBottom || m.user === me) list.scrollTop = list.scrollHeight;
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); const text = inp.value.trim(); if (!text) return;
    send.disabled = true; err.textContent = '';
    try { const m = await api({ text }); inp.value = ''; row(m); } catch (x) { err.textContent = x.message; }
    send.disabled = false; inp.focus();
  });
  const es = new EventSource('/api/team-chat/stream');
  es.addEventListener('hello', (e) => { const d = JSON.parse(e.data); me = d.me; role = d.role; list.textContent = ''; ids = new Set(); d.messages.forEach(row); empty.hidden = d.messages.length > 0; err.textContent = ''; list.scrollTop = list.scrollHeight; });
  es.addEventListener('msg', (e) => { const m = JSON.parse(e.data); const isNew = !ids.has(m.id); row(m); if (isNew && m.user !== me && !teamOpen()) { unread++; setBadge(); } });
  es.addEventListener('del', (e) => { const { id } = JSON.parse(e.data); const n = list.querySelector(`[data-id="${Number(id)}"]`); if (n) n.remove(); ids.delete(id); empty.hidden = !!list.children.length; });
  es.addEventListener('revoked', () => { es.close(); root.textContent = ''; root.append(el('p', 'tc-err', 'Your access to this team was removed.')); });
  es.onerror = () => { if (es.readyState !== 2) err.textContent = 'Reconnecting\u2026'; };
  es.onopen = () => { err.textContent = ''; };
  try { if (localStorage.getItem('tc-tab') === 'team') { const b = document.querySelector('[data-tc-tab="team"]'); if (b) setTimeout(() => b.click(), 0); } } catch { /* ignore */ }
})();
