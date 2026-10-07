'use strict';
// Manages one Rumble poller per user (each independent: own URL, state, dedupe, backoff).
// Global limits: MAX_RUMBLE_POLLERS running pollers, MAX_CONCURRENT_RUMBLE_FETCHES in-flight requests,
// staggered start-up so a restart does not fire every poll at once.
const { createRumblePoller, configFromSettings } = require('./rumble');
const { normalize } = require('./events');

function createPollerManager({ store, cr, hub, cfg, log, fetchImpl }) {
  const pollers = new Map();   // userId -> { poller }
  const skipped = new Map();   // userId -> reason (configured but not running)
  let running = false;
  let chatSink = null;         // src/chat: receives every new Rumble chat message + viewer count

  // shared fetch semaphore
  let active = 0; const waiters = [];
  const baseFetch = fetchImpl || globalThis.fetch;
  async function limitedFetch(...args) {
    if (active >= cfg.maxConcurrentFetches) await new Promise((r) => waiters.push(r));
    active++;
    try { return await baseFetch(...args); } finally { active--; const w = waiters.shift(); if (w) w(); }
  }

  const userLogger = (uid) => ({
    info: (...a) => log.info(`[user ${uid}]`, ...a),
    warn: (...a) => log.warn(`[user ${uid}]`, ...a),
    error: (...a) => log.error(`[user ${uid}]`, ...a),
  });

  function stopUser(userId) {
    const p = pollers.get(userId);
    if (p) { p.poller.stop(); pollers.delete(userId); }
    skipped.delete(userId);
  }

  // (Re)start the poller for a user from DB state. Call after the Rumble URL changes.
  function syncUser(userId, { initialDelayMs = 0 } = {}) {
    stopUser(userId);
    if (!running) return;
    const integ = store.getIntegration(userId, 'rumble');
    if (!integ) return;
    if (pollers.size >= cfg.maxPollers) { skipped.set(userId, 'server limit of running Rumble connections reached'); return; }
    let url;
    try { url = cr.decrypt(integ.secret_enc, `u${userId}:rumble`); } catch { skipped.set(userId, 'stored key unreadable (APP_SECRET changed?) - re-enter it'); return; }
    const s = store.getSettings(userId);
    const config = configFromSettings({ url, chatMode: s.chat_tts_mode, maxLen: s.max_length, intervalSec: cfg.rumblePollIntervalSec, allowLoopback: cfg.rumbleAllowLoopback });
    const entry = {};
    const current = () => pollers.get(userId) === entry;     // ignore late callbacks from a replaced poller
    entry.poller = createRumblePoller({
      config, logger: userLogger(userId), fetch: limitedFetch, initialDelayMs,
      onRant(r) {
        if (!current()) return;
        const { event, error } = normalize({ platform: 'rumble', source: 'rant', event_type: 'rant', donor: r.username, amount: r.amountCents / 100, currency: 'USD', message: r.text }, {}, cfg.maxMessageLen);
        if (error) return log.warn(`[user ${userId}] [rumble] rant dropped: ${error}`);
        hub.publish(userId, event);
      },
      onChat(c) {
        if (!current()) return;
        hub.publish(userId, { type: 'chat', platform: 'rumble', source: 'chat', user: c.username, message: c.text });
      },
      onMessage(m) { if (current() && chatSink) chatSink.message(userId, m); },
      onViewers(n, live) { if (current() && chatSink) chatSink.viewers(userId, n, live); },
    });
    pollers.set(userId, entry);
    if (!entry.poller.start()) { pollers.delete(userId); skipped.set(userId, (entry.poller.getStatus().lastError) || 'invalid configuration'); }
  }

  // chat-mode / max-length change: update in place (no restart => no missed rants)
  function updateSettings(userId) {
    const p = pollers.get(userId);
    if (!p) return;
    const s = store.getSettings(userId);
    p.poller.setChat(s.chat_tts_mode, s.max_length);
  }

  // Whitelisted status for the dashboard (never the URL/key).
  function status(userId) {
    if (!store.getIntegration(userId, 'rumble')) return { state: 'not_configured' };
    if (skipped.has(userId)) return { state: 'error', lastError: skipped.get(userId) };
    const p = pollers.get(userId);
    if (!p) return { state: running ? 'stopped' : 'starting' };
    const s = p.poller.getStatus();
    return {
      state: s.state, live: s.live, lastPollAt: s.lastPollAt, lastSuccessAt: s.lastSuccessAt, lastError: s.lastError,
      consecutiveErrors: s.consecutiveErrors, streams: s.streams, rantsEmitted: s.counters.rantsEmitted, chatEmitted: s.counters.chatEmitted,
      chat: s.chat,
    };
  }

  return {
    syncUser, stopUser, updateSettings, status,
    setChatSink(sink) { chatSink = sink; },
    count: () => pollers.size,
    start() {
      running = true;
      const ids = store.usersWithIntegration('rumble');
      const spread = Math.max(1000, cfg.rumblePollIntervalSec * 1000);
      ids.forEach((id, i) => syncUser(id, { initialDelayMs: Math.floor((i / Math.max(1, ids.length)) * spread) }));
      if (ids.length) log.info(`[rumble] started ${pollers.size} poller(s)${skipped.size ? `, ${skipped.size} skipped` : ''}`);
    },
    stopAll() { running = false; for (const id of [...pollers.keys()]) stopUser(id); },
  };
}

module.exports = { createPollerManager };
