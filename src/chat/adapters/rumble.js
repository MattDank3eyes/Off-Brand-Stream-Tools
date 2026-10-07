'use strict';
// Rumble chat adapter. Reuses the existing per-user Rumble poller (src/pollers.js + src/rumble.js): it already
// de-duplicates chat (no item ids in the API, so created_on+username+text) and skips history on the first
// poll. The poller reports every new chat message and the summed `watching_now` here through a chat sink.
// start/stop only switch chat ingestion: the poller keeps running for rants (tip alerts) either way.
// reconnect() restarts the poller (it has its own exponential backoff for HTTP errors).
const crypto = require('crypto');
const { ChatAdapter, fatal } = require('../adapter');

class RumbleAdapter extends ChatAdapter {
  constructor(opts) {
    super({ ...opts, platform: 'rumble' });
    this.pollers = opts.pollers; this.store = opts.store; this.ingesting = false;
  }
  async connect() {
    if (!this.store.getIntegration(this.userId, 'rumble')) throw fatal('Rumble not connected (add your Live Stream API URL in Settings)', 'not_configured');
    this.ingesting = true;
  }
  async disconnect() { this.ingesting = false; }
  // dashboard "reconnect": restart the poller too
  async reconnect() { this.pollers.syncUser(this.userId); return this.refresh(); }
  // re-evaluate configuration only (used when Settings already restarted the poller)
  refresh() { return super.reconnect(); }
  extraStatus() {
    const p = this.pollers.status(this.userId) || {};
    return { poller: { state: p.state, live: p.live, lastError: p.lastError, lastSuccessAt: p.lastSuccessAt } };
  }
  status() {
    const s = super.status();
    if (s.state === 'connected' && s.poller.state === 'error') return { ...s, state: 'error', lastError: s.poller.lastError };
    if (s.state === 'connected' && s.poller.state === 'not_live') return { ...s, state: 'not_live' };
    return s;
  }
  // raw = Rumble API message { username, badges, text, created_on }
  ingest(raw) {
    if (!this.ingesting || !raw) return;
    const user = String(raw.username || '').trim();
    const key = `${raw.created_on || ''}|${user}|${raw.text || ''}`;
    this.emitMessage({
      platform: 'rumble', id: 'rumble-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 16),
      user: user.toLowerCase(), displayName: user, badges: raw.badges, text: raw.text,
      ts: Date.parse(raw.created_on) || Date.now(), kind: 'chat',
    });
  }
  viewersUpdate(count, live) { if (this.ingesting) this.setViewers(count, live); }
}

module.exports = { RumbleAdapter };
