'use strict';
// Shared browser helpers for the chat overlay, widgets and chat dashboard (no inline scripts: strict CSP).
// Rendering uses textContent / DOM nodes only; colors are set via CSSOM (allowed under style-src 'self').
(function () {
  const PLATFORM_NAMES = { rumble: 'Rumble', kick: 'Kick', x: 'X', antislave: 'AntiSlave', twitch: 'Twitch', youtube: 'YouTube', tiktok: 'TikTok', test: 'Test' };
  const q = new URLSearchParams(location.search);
  const token = () => (location.pathname.match(/\/([A-Za-z0-9_-]{20,100})$/) || [])[1] || '';

  // WebSocket with reconnect + exponential backoff (1 s .. 30 s, jitter) and app-level heartbeat answers.
  function connect(path, handlers) {
    let ws = null; let attempt = 0; let timer = null; let closedByUs = false;
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
    function open() {
      try { ws = new WebSocket(url); } catch (e) { return retry(); }
      ws.onopen = () => { attempt = 0; handlers.onOpen && handlers.onOpen(api); };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'hb') { send({ type: 'ping' }); return; }
        handlers.onMessage && handlers.onMessage(m, api);
      };
      ws.onclose = (ev) => { handlers.onClose && handlers.onClose(ev); if (!closedByUs && ev.code !== 4001) retry(); };
      ws.onerror = () => {};
    }
    function retry() {
      attempt++;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt - 1, 5)) * (0.8 + Math.random() * 0.4);
      clearTimeout(timer); timer = setTimeout(open, delay);
    }
    function send(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch { /* ignore */ } } }
    const api = { send, state: () => (ws ? ws.readyState : 3), close() { closedByUs = true; clearTimeout(timer); if (ws) ws.close(); } };
    open();
    return api;
  }

  function icon(platform) {
    const s = document.createElement('span');
    s.className = 'pi pi-' + (PLATFORM_NAMES[platform] ? platform : 'test');
    s.title = PLATFORM_NAMES[platform] || platform;
    return s;
  }

  // One chat line: [icon] [badges] Name: text/emotes
  function renderMessage(msg, opts = {}) {
    const line = document.createElement('div');
    line.className = 'line' + (msg.kind === 'event' ? ' event' : '');
    line.dataset.id = String(msg.id || ''); line.dataset.platform = String(msg.platform || '');
    if (opts.icons !== false) line.append(icon(msg.platform));
    if (opts.badges !== false && msg.kind !== 'event') {
      for (const b of (Array.isArray(msg.badges) ? msg.badges : []).slice(0, 4)) {
        if (!b || typeof b !== 'object') continue;
        const e = document.createElement('span');
        e.className = 'badge b-' + String(b.type).replace(/[^a-z0-9_-]/gi, '');
        e.textContent = b.text || b.type; line.append(e);
      }
    }
    if (msg.kind !== 'event') {
      const n = document.createElement('span');
      n.className = 'name'; n.textContent = String(msg.displayName || msg.user || '');
      if (/^#[0-9a-f]{3,6}$/i.test(msg.color || '')) n.style.color = msg.color;
      line.append(n);
      const sep = document.createElement('span'); sep.className = 'sep'; sep.textContent = ': '; line.append(sep);
    }
    const body = document.createElement('span'); body.className = 'text';
    for (const f of Array.isArray(msg.fragments) && msg.fragments.length ? msg.fragments : [{ type: 'text', text: String(msg.text || '') }]) {
      if (!f || typeof f !== 'object') continue;
      if (f.type === 'emote' && /^https:\/\/files\.kick\.com\//.test(String(f.url || ''))) {
        const img = document.createElement('img');
        img.className = 'emote'; img.src = f.url; img.alt = f.name; img.title = f.name; img.loading = 'lazy';
        img.onerror = () => { img.replaceWith(document.createTextNode(f.name)); };
        body.append(img);
      } else body.append(document.createTextNode(String(f.text || f.name || '')));
    }
    line.append(body);
    return line;
  }

  const qp = (k) => (q.has(k) ? q.get(k) : null);
  const qbool = (k, d) => { const v = qp(k); return v === null ? d : !/^(0|off|false|no)$/i.test(v); };
  const qnum = (k, d, lo, hi) => { const n = Number(qp(k)); return qp(k) !== null && Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
  const debugEl = document.getElementById('debug');
  if (debugEl && qp('debug')) debugEl.style.display = 'block';
  const debug = (t) => { if (debugEl) debugEl.textContent = t; };

  window.ChatCommon = { connect, renderMessage, icon, token, qp, qbool, qnum, debug, PLATFORM_NAMES };
})();
