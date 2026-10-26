'use strict';
// Per-user realtime hub: overlay WebSockets, offline queue, config push. Events never cross users:
// every operation is keyed by userId and sockets are registered under the user their token resolved to.
const { WebSocketServer } = require('ws');
const { normalize } = require('./events');

const PENDING_MAX = 100;
const PENDING_TTL_MS = 6 * 3600e3;
const HEARTBEAT_MS = 20000;

function settingsForOverlay(s) {
  return { tts: !!s.tts_enabled, maxLen: s.max_length, voice: s.voice, hold: s.hold_ms };
}

function createHub({ store, cfg, log }) {
  const { overlayRules, overlayGiphy } = require('./rules');
  const configMsg = (uid) => ({ type: 'config', settings: settingsForOverlay(store.getSettings(uid)), rules: overlayRules(store, uid), giphy: overlayGiphy(store, uid), style: require('./alert-style').overlayStyle(store, uid), layout: require('./studio').layoutOf(store.getProfile(uid).overlay_cfg) });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const clients = new Map();   // userId -> Set<ws>
  const pending = new Map();   // userId -> [event]  (tips that arrived while no overlay was connected)
  let total = 0; let nextChatId = 1;

  const open = (ws) => ws.readyState === 1;
  const sockets = (uid) => clients.get(uid) || new Set();
  const overlayCount = (uid) => { let n = 0; for (const c of sockets(uid)) if (open(c)) n++; return n; };
  const sendTo = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch { /* socket closing */ } };
  const sendAll = (uid, obj) => { for (const c of sockets(uid)) if (open(c)) sendTo(c, obj); };

  function queue(uid, ev) {
    const q = pending.get(uid) || []; q.push(ev);
    while (q.length > PENDING_MAX) q.shift();
    pending.set(uid, q);
  }

  // Accept an upgraded connection for `user`. Returns false when a limit is hit.
  function attach(req, socket, head, user) {
    if (total >= cfg.maxOverlaysTotal || sockets(user.id).size >= cfg.maxOverlaysPerUser) return false;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const uid = user.id;
      if (!clients.has(uid)) clients.set(uid, new Set());
      clients.get(uid).add(ws); total++;
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('message', () => { ws.alive = true; });     // overlay answers app-level heartbeats with "ping"
      ws.on('error', () => {});
      ws.on('close', () => {
        total--; const set = clients.get(uid);
        if (set) { set.delete(ws); if (!set.size) clients.delete(uid); }
      });
      sendTo(ws, configMsg(uid));
      // flush what arrived while no overlay was connected (oldest first, fresh only)
      const q = pending.get(uid) || []; pending.delete(uid);
      const cutoff = Date.now() - PENDING_TTL_MS;
      for (const ev of q) if (ev.ts >= cutoff) sendTo(ws, ev);
    });
    return true;
  }

  // Publish a tip (persisted, queued if nobody is listening) or an ephemeral chat event.
  let alertFilter = null;   // safety filters (src/safety.js), set by app
  function publish(userId, event) {
    if (event.type === 'chat') {
      const delivered = overlayCount(userId) > 0;
      if (delivered) sendAll(userId, { id: 'c' + nextChatId++, ts: Date.now(), ...event });
      return { delivered, queued: (pending.get(userId) || []).length };
    }
    let ev = { type: 'tip', ts: Date.now(), ...event };
    if (alertFilter) { try { ev = alertFilter(userId, ev); } catch { /* never block an alert on the filter */ } }
    ev.id = store.addAlert(userId, ev);
    if (isPaused(userId)) { const h = held.get(userId) || []; h.push(ev); while (h.length > PENDING_MAX) h.shift(); held.set(userId, h); return { id: ev.id, delivered: false, queued: h.length, paused: true }; }
    if (overlayCount(userId) > 0) sendAll(userId, ev); else queue(userId, ev);
    return { id: ev.id, delivered: overlayCount(userId) > 0, queued: (pending.get(userId) || []).length };
  }

  // Overlay controls: pause holds new alerts server-side (play or discard on resume); skip ends the current one.
  const held = new Map();     // userId -> [event] held while paused
  const isPaused = (uid) => require('./studio').layoutOf(store.getProfile(uid).overlay_cfg).live.paused;
  function release(userId, play) {
    const h = held.get(userId) || []; held.delete(userId);
    if (!play) return { released: 0, discarded: h.length };
    for (const ev of h) { if (overlayCount(userId) > 0) sendAll(userId, ev); else queue(userId, ev); }
    return { released: h.length, discarded: 0 };
  }
  const control = (userId, msg) => { sendAll(userId, { ...msg, ts: Date.now() }); return overlayCount(userId); };
  const skip = (userId) => { sendAll(userId, { type: 'skip', ts: Date.now() }); return { delivered: overlayCount(userId) > 0 }; };
  function pushConfig(userId) {
    sendAll(userId, configMsg(userId));
  }
  // "Preview on overlay": sent to connected overlays only; never stored, never counted in statistics.
  let nextPreviewId = 1;
  function preview(userId, event) {
    const n = overlayCount(userId);
    if (n) sendAll(userId, { type: 'tip', preview: true, id: 'p' + nextPreviewId++, ts: Date.now(), ...event });
    return { delivered: n > 0 };
  }
  // token regenerated: drop every overlay that connected with the old token
  function disconnectUser(userId, code = 4001, reason = 'overlay url regenerated') {
    for (const c of [...sockets(userId)]) { try { c.close(code, reason); } catch { /* ignore */ } }
  }

  const timer = setInterval(() => {
    for (const set of clients.values()) for (const ws of set) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      try { ws.ping(); } catch { /* ignore */ }
      sendTo(ws, { type: 'hb', t: Date.now() });      // app-level heartbeat: browsers cannot see protocol pings
    }
  }, HEARTBEAT_MS);
  timer.unref();

  return {
    setAlertFilter: (fn) => { alertFilter = fn; }, attach, publish, pushConfig, preview, release, skip, control, heldCount: (uid) => (held.get(uid) || []).length, disconnectUser, overlayCount,
    totalOverlays: () => total,
    pendingCount: (uid) => (pending.get(uid) || []).length,
    close() {
      clearInterval(timer);
      for (const set of clients.values()) for (const ws of set) { try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ } }
      wss.close();
    },
  };
}

module.exports = { createHub, settingsForOverlay, normalize };
