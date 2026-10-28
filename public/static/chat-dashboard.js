'use strict';
// /dashboard/chat: combined live chat (Server-Sent Events), platform status with reconnect, viewer counts,
// chat TTS controls (skip / clear / pause), test messages, and Kick moderation where the token allows it.
(function () {
  const C = window.ChatCommon;
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const log = document.getElementById('chat-log');
  const mc = window.Multichat ? window.Multichat.attach(log, document.getElementById('mc-bar')) : { note() {}, reset() {} };
  const statusEl = document.getElementById('chat-status');
  let caps = { deleteMessage: false, ban: false };
  const post = (url, body) => fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) })
    .then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status); return j; });
  const CLS = { connected: 'ok', live: 'ok', not_live: 'warn', connecting: 'warn', reconnecting: 'warn', error: 'err', needs_reauth: 'err', unavailable: 'soon', awaiting_approval: 'soon' };
  const NAMES = { rumble: 'Rumble', kick: 'Kick', x: 'X', antislave: 'AntiSlave', twitch: 'Twitch', youtube: 'YouTube', tiktok: 'TikTok' };

  function addLine(msg, tag) { try { addLineRaw(msg, tag); } catch (e) { setTimeout(() => { throw e; }); } }   // one bad message never breaks the page
  function addLineRaw(msg, tag) {
    if (!msg || typeof msg !== 'object') return;
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const el = C.renderMessage(msg, {});
    mc.note(msg, el);
    if (tag) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = tag === 'queued' ? 'TTS queued' : ''; if (t.textContent) el.append(t); }
    if (msg.platform === 'kick' && msg.kind === 'chat' && caps.deleteMessage) el.append(modBtn('Delete', () => post('/api/chat/moderate', { platform: 'kick', action: 'delete', messageId: msg.id })));
    if (msg.kind === 'chat' && msg.user && ['kick', 'twitch', 'x', 'youtube'].includes(msg.platform) && !(msg.badges || []).includes('broadcaster')) {
      // one person, every platform: bans/timeouts go to every linked account the APIs allow
      el.append(modBtn('Timeout 10m', () => everywhere(msg, 'timeout')));
      el.append(modBtn('Ban everywhere', () => { if (!confirm(`Ban ${msg.displayName || msg.user} on every platform they're linked on?`)) return Promise.reject(new Error('cancelled')); return everywhere(msg, 'ban'); }, true));
      if (msg.platform === 'x') el.append(modBtn('Unmute', () => everywhere(msg, 'unban')));   // X: mutes can be lifted from here
    }
    log.append(el);
    while (log.children.length > 300) log.firstElementChild.remove();
    if (atBottom) log.scrollTop = log.scrollHeight;
  }
  function everywhere(msg, action) {
    return post('/api/chat/mod-everywhere', { platform: msg.platform, user: msg.user, action, minutes: 10 }).then((r) => {
      const ok = r.results.filter((x) => x.ok).map((x) => NAMES[x.platform]); const bad = r.results.filter((x) => !x.ok);
      if (!ok.length) throw new Error(bad.map((x) => NAMES[x.platform] + ': ' + x.error).join('; ') || 'Nothing to do');
      toast((action === 'ban' ? 'Banned on ' : action === 'unban' ? 'Unmuted on ' : 'Timed out on ') + ok.join(', ') + (bad.length ? ' · skipped ' + bad.map((x) => NAMES[x.platform]).join(', ') : ''));
      return r;
    });
  }
  function toast(t) { const d = document.createElement('div'); d.className = 'mod-toast'; d.setAttribute('role', 'status'); d.textContent = t; document.body.append(d); setTimeout(() => d.remove(), 4000); }
  function modBtn(text, fn, danger) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'mod' + (danger ? ' danger' : ''); b.textContent = text;
    b.addEventListener('click', () => { b.disabled = true; fn().then(() => { b.textContent = 'done'; }, (e) => { b.disabled = false; if (e.message === 'cancelled') return; b.textContent = 'failed'; b.title = e.message; }); });
    return b;
  }
  function renderStatus(s) {
    if (!s || !s.adapters) return;
    caps = (s.adapters.kick && s.adapters.kick.capabilities) || caps;
    statusEl.replaceChildren(...Object.entries(s.adapters).map(([k, a]) => {
      const card = document.createElement('div'); card.className = 'card';
      const h = document.createElement('h3'); h.append(C.icon(k), document.createTextNode(NAMES[k] || k));
      const p = document.createElement('span'); p.className = 'pill ' + (CLS[a.state] || ''); p.textContent = String(a.state).replace(/_/g, ' ');
      const d = document.createElement('small'); d.className = 'muted';
      d.textContent = (a.quotaExceeded && a.quotaResetAt ? 'YouTube API quota used up. Resumes ' + new Date(a.quotaResetAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + '.' : '') || a.lastError || (a.account ? a.account.username : '') || (a.viewers && a.viewers.live ? a.viewers.count + ' watching' : '');
      card.append(h, p, d);
      if (['rumble', 'kick'].includes(k) && !['not_configured', 'unavailable'].includes(a.state)) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'secondary'; b.textContent = 'Reconnect';
        b.addEventListener('click', () => post('/api/chat/adapter', { platform: k, action: 'reconnect' }).then(renderOne(k), () => {}));
        card.append(b);
      }
      return card;
    }));
    renderViewers(s.viewers); renderTts(s.tts);
  }
  const renderOne = () => () => refresh();
  function renderViewers(v) {
    if (!v) return;
    document.getElementById('viewers-total').textContent = v.total;
    document.getElementById('viewers-detail').textContent = Object.entries(v.platforms || {}).map(([p, x]) => `${NAMES[p] || p}: ${x.live ? x.count : 'offline'}`).join(' · ');
  }
  const renderTts = (t) => { if (t && window.TtsControls) window.TtsControls.render(t); };   // widget: tts-controls.js
  async function refresh() { try { const r = await fetch('/api/chat/status', { credentials: 'same-origin' }); if (r.ok) renderStatus(await r.json()); } catch { /* ignore */ } }

  const form = document.getElementById('test-msg');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    post('/api/chat/tts', { action: 'test', text: form.text.value }).then((j) => { if (!j.ttsSink && j.tts && j.tts.queued) document.getElementById('tts-now').textContent = 'Queued, but no chat overlay is connected to play it.'; refresh(); }, (err) => { document.getElementById('tts-now').textContent = 'Error: ' + err.message; });
  });

  const es = new EventSource('/api/chat/stream');
  es.addEventListener('status', (e) => renderStatus(JSON.parse(e.data)));
  es.addEventListener('history', (e) => { log.replaceChildren(); mc.reset(); for (const m of JSON.parse(e.data)) addLine(m); log.scrollTop = log.scrollHeight; });
  es.addEventListener('msg', (e) => { const d = JSON.parse(e.data); addLine(d.msg, d.tts); });
  es.addEventListener('delete', (e) => { const id = JSON.parse(e.data).id; const el = log.querySelector(`[data-id="${CSS.escape(id)}"]`); if (el) el.classList.add('deleted'); });
  es.addEventListener('viewers', (e) => renderViewers(JSON.parse(e.data)));
  setInterval(refresh, 3000);
})();
