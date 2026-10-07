'use strict';
// Per-user chat hub: WebSockets for the chat overlay / widgets (authenticated by the user's overlay token)
// and Server-Sent Events for the logged-in dashboard. Everything is keyed by userId; a socket is registered
// under the user its token resolved to, so messages never cross users.
//
// Roles (?role=):  chat     chat overlay (may also be the TTS sink, ?tts=1 default)
//                  tts      TTS only (no rendering)
//                  viewers  viewer count widget
//                  emotes   emote wall widget
const { WebSocketServer } = require('ws');

const ROLES = ['chat', 'tts', 'viewers', 'emotes'];
const HEARTBEAT_MS = 20000;
const HISTORY = 100;

function createChatHub({ cfg, log, maxPerUser = 12 }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  const clients = new Map();      // userId -> Set<ws>
  const sse = new Map();          // userId -> Set<res>
  const history = new Map();      // userId -> [msg]
  let total = 0;
  let onClientMessage = () => {};
  let onConnect = () => {};
  let onDisconnect = () => {};

  const open = (ws) => ws.readyState === 1;
  const sockets = (uid) => clients.get(uid) || new Set();
  const sendTo = (ws, obj) => { try { ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch { /* closing */ } };

  function attach(req, socket, head, user, { role, tts }) {
    if (!ROLES.includes(role)) return false;
    if (total >= cfg.maxOverlaysTotal || sockets(user.id).size >= maxPerUser) return false;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const uid = user.id;
      ws.role = role; ws.uid = uid; ws.wantsTts = (role === 'tts') || (role === 'chat' && tts);
      ws.voices = null; ws.connectedAt = Date.now(); ws.alive = true;
      if (!clients.has(uid)) clients.set(uid, new Set());
      clients.get(uid).add(ws); total++;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => {});
      ws.on('message', (data) => {
        ws.alive = true;
        let m; try { m = JSON.parse(data.toString()); } catch { return; }
        if (m && typeof m === 'object' && typeof m.type === 'string') { try { onClientMessage(uid, ws, m); } catch (e) { log.error('[chat-hub] message handler:', e.message); } }
      });
      ws.on('close', () => {
        total--; const set = clients.get(uid);
        if (set) { set.delete(ws); if (!set.size) clients.delete(uid); }
        try { onDisconnect(uid, ws); } catch { /* ignore */ }
      });
      try { onConnect(uid, ws); } catch (e) { log.error('[chat-hub] connect handler:', e.message); }
    });
    return true;
  }

  // send to the user's sockets (optionally filtered by role)
  function broadcast(uid, obj, roles) {
    const data = JSON.stringify(obj);
    for (const ws of sockets(uid)) if (open(ws) && (!roles || roles.includes(ws.role))) sendTo(ws, data);
  }
  // The single socket that speaks chat TTS: the oldest connected one that wants TTS.
  function ttsSink(uid) {
    let best = null;
    for (const ws of sockets(uid)) if (open(ws) && ws.wantsTts && (!best || ws.connectedAt < best.connectedAt)) best = ws;
    return best;
  }

  function remember(uid, msg) {
    const h = history.get(uid) || [];
    h.push(msg); if (h.length > HISTORY) h.shift();
    history.set(uid, h);
  }
  function forget(uid, msgId) {
    const h = history.get(uid); if (!h) return;
    const i = h.findIndex((m) => m.id === msgId);
    if (i >= 0) h.splice(i, 1);
  }

  // ---- SSE for the dashboard ----
  function addSse(uid, res) {
    if (!sse.has(uid)) sse.set(uid, new Set());
    const set = sse.get(uid);
    if (set.size >= 5) { const oldest = set.values().next().value; try { oldest.end(); } catch { /* ignore */ } set.delete(oldest); }
    set.add(res);
    res.on('close', () => { set.delete(res); if (!set.size) sse.delete(uid); });
  }
  function sseSend(uid, event, obj) {
    const set = sse.get(uid); if (!set) return;
    const data = `event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`;
    for (const res of set) if (writable(res)) { try { res.write(data); } catch { /* ignore */ } }
  }
  // a response that already ended (server shutdown, client gone) must not be written to: that emits an async error
  const writable = (res) => !res.writableEnded && !res.destroyed;

  const timer = setInterval(() => {
    for (const set of clients.values()) for (const ws of set) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      try { ws.ping(); } catch { /* ignore */ }
      sendTo(ws, { type: 'hb', t: Date.now() });
    }
    for (const set of sse.values()) for (const res of set) if (writable(res)) { try { res.write(': hb\n\n'); } catch { /* ignore */ } }
  }, HEARTBEAT_MS);
  timer.unref();

  return {
    attach, broadcast, sendTo, ttsSink, remember, forget, addSse, sseSend,
    history: (uid) => (history.get(uid) || []).slice(),
    count: (uid, role) => { let n = 0; for (const ws of sockets(uid)) if (open(ws) && (!role || ws.role === role)) n++; return n; },
    sseCount: (uid) => (sse.get(uid) || new Set()).size,
    disconnectUser(uid, code = 4001, reason = 'overlay url regenerated') { for (const ws of [...sockets(uid)]) { try { ws.close(code, reason); } catch { /* ignore */ } } },
    on(handlers) { if (handlers.message) onClientMessage = handlers.message; if (handlers.connect) onConnect = handlers.connect; if (handlers.disconnect) onDisconnect = handlers.disconnect; },
    close() {
      clearInterval(timer);
      for (const set of clients.values()) for (const ws of set) { try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ } }
      for (const set of sse.values()) for (const res of set) { try { res.end(); } catch { /* ignore */ } }
      wss.close();
    },
  };
}

module.exports = { createChatHub, ROLES };
