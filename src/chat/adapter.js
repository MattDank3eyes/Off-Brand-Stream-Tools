'use strict';
// Per-platform chat adapter interface + shared reconnect logic.
//
// Every adapter exposes:   start()  stop()  status()  reconnect()
// Subclasses implement:    async connect()      -> resolve when connected, throw on failure
//                          async disconnect()   -> release sockets/timers (must not throw)
//                          extraStatus()        -> platform-specific, secret-free status fields
// and call this.lost(err) when an established connection drops, this.emitMessage(raw) for chat,
// this.setViewers(n, live) for viewer counts.
//
// Reconnect: exponential backoff with jitter (minMs * factor^(attempt-1), capped at maxMs, +-jitter),
// reset after a successful connect. Errors marked { fatal: true } (not configured, re-auth needed,
// awaiting approval) stop retrying until reconnect() or start() is called again.

const DEFAULT_BACKOFF = { minMs: 1000, maxMs: 60000, factor: 2, jitter: 0.2 };

function backoffDelay(attempt, opts = {}, random = Math.random) {
  const o = { ...DEFAULT_BACKOFF, ...opts };
  const base = Math.min(o.maxMs, o.minMs * o.factor ** Math.max(0, attempt - 1));
  const j = 1 - o.jitter + 2 * o.jitter * random();
  return Math.max(0, Math.min(o.maxMs, Math.round(base * j)));
}

const fatal = (message, state = 'error') => Object.assign(new Error(message), { fatal: true, state });

class ChatAdapter {
  constructor({ platform, userId, log, backoff, timers, random, onMessage, onViewers, onStatus } = {}) {
    this.platform = platform;
    this.userId = userId;
    this.log = log || { info() {}, warn() {}, error() {} };
    this.backoffOpts = { ...DEFAULT_BACKOFF, ...(backoff || {}) };
    this.timers = timers || { setTimeout, clearTimeout };
    this.random = random || Math.random;
    this.onMessage = onMessage || (() => {});
    this.onViewers = onViewers || (() => {});
    this.onStatus = onStatus || (() => {});
    this.running = false;
    this.state = 'stopped';     // stopped | connecting | connected | reconnecting | error | not_configured | awaiting_approval | unavailable
    this.attempts = 0;
    this.lastError = null;
    this.nextRetryAt = null;
    this.connectedAt = null;
    this.lastMessageAt = null;
    this.viewers = null;        // { count, live, updatedAt }
    this.counters = { messages: 0, connects: 0, failures: 0 };
    this._timer = null;
    this._gen = 0;              // bumps on stop/reconnect so stale async attempts are ignored
  }

  // ---- to override ----
  async connect() { throw fatal('not implemented', 'unavailable'); }
  async disconnect() {}
  extraStatus() { return {}; }

  // ---- lifecycle ----
  async start() {
    if (this.running) return;
    this.running = true; this.attempts = 0;
    await this._attempt(this._gen);
  }
  async stop() {
    this.running = false; this._gen++;
    this._clearTimer();
    try { await this.disconnect(); } catch { /* ignore */ }
    this._setState('stopped');
    this.nextRetryAt = null; this.connectedAt = null;
  }
  async reconnect() {
    this._gen++; this._clearTimer(); this.attempts = 0;
    try { await this.disconnect(); } catch { /* ignore */ }
    this.running = true;
    await this._attempt(this._gen);
  }
  // called by subclasses when a live connection breaks
  lost(err) {
    if (!this.running || this.state !== 'connected') return;   // an attempt in progress handles its own failure
    const gen = ++this._gen;                                     // the old connection's late callbacks become stale
    this.connectedAt = null;
    this._setState('reconnecting');
    Promise.resolve().then(() => this.disconnect()).catch(() => {}).then(() => this._scheduleRetry(err || new Error('connection lost'), gen));
  }

  async _attempt(gen) {
    if (!this.running || gen !== this._gen) return;
    this._clearTimer();
    this._setState(this.attempts ? 'reconnecting' : 'connecting');
    try {
      await this.connect();
      if (!this.running || gen !== this._gen) { try { await this.disconnect(); } catch { /* ignore */ } return; }
      if (this.attempts) this.log.info(`[${this.platform}] reconnected after ${this.attempts} failed attempt(s)`);
      this.attempts = 0; this.lastError = null; this.nextRetryAt = null;
      this.connectedAt = Date.now(); this.counters.connects++;
      this._setState('connected');
    } catch (e) {
      if (gen !== this._gen) return;
      this._scheduleRetry(e, gen);
    }
  }
  _scheduleRetry(e, gen) {
    if (!this.running || gen !== this._gen) return;
    this.counters.failures++;
    this.lastError = String((e && e.message) || e || 'error').slice(0, 300);
    if (e && e.fatal) { this.nextRetryAt = null; this._setState(e.state || 'error'); return; }
    this.attempts++;
    let delay = backoffDelay(this.attempts, this.backoffOpts, this.random);
    if (e && Number.isFinite(e.retryAfterMs) && e.retryAfterMs > delay) delay = Math.min(e.retryAfterMs, 10 * 60e3);
    this.nextRetryAt = Date.now() + delay;
    this._setState('reconnecting');
    if (this.attempts === 1 || this.attempts % 10 === 0) this.log.warn(`[${this.platform}] ${this.lastError}; retry #${this.attempts} in ${Math.round(delay / 1000)}s`);
    this._timer = this.timers.setTimeout(() => { this._timer = null; this._attempt(gen); }, delay);
    if (this._timer && this._timer.unref) this._timer.unref();
  }
  _clearTimer() { if (this._timer) { this.timers.clearTimeout(this._timer); this._timer = null; } }
  _setState(s) { if (this.state !== s) { this.state = s; try { this.onStatus(this.status()); } catch { /* ignore */ } } }

  emitMessage(msg) {
    this.lastMessageAt = Date.now(); this.counters.messages++;
    this.onMessage(msg);
  }
  setViewers(count, live) {
    const n = Number(count);
    this.viewers = { count: Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0, live: !!live, updatedAt: Date.now() };
    this.onViewers(this.viewers);
  }

  status() {
    return {
      platform: this.platform, state: this.state, running: this.running, lastError: this.lastError,
      attempts: this.attempts, nextRetryAt: this.nextRetryAt, connectedAt: this.connectedAt,
      lastMessageAt: this.lastMessageAt, viewers: this.viewers, counters: { ...this.counters },
      ...this.extraStatus(),
    };
  }
}

module.exports = { ChatAdapter, backoffDelay, fatal, DEFAULT_BACKOFF };
