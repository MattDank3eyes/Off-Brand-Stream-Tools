'use strict';
// Local-mode Kick relay client. A local install has no public URL for Kick's webhook, so it can receive the
// user's Kick events from their cloud deployment instead: it opens an authenticated WebSocket to
// <cloud>/ws/kick-relay (Authorization: Bearer <relay token from cloud Settings -> Chat>) and gets every
// verified Kick webhook delivery for that account forwarded VERBATIM (headers + raw body).
// The local app verifies Kick's RSA signature itself, so a compromised cloud cannot inject fake events.
// Read-only: moderation and subscriptions stay with the cloud's Kick connection. Viewer counts are relayed
// from the cloud's poll (not signed by Kick).
const WebSocket = require('ws');
const { broadcasterId } = require('../kick-events');
const { ChatAdapter, fatal } = require('../adapter');

class KickRelayAdapter extends ChatAdapter {
  constructor(opts) {
    super({ ...opts, platform: 'kick' });
    Object.assign(this, { url: opts.relayUrl, token: opts.relayToken, verify: opts.verify, onKickEvent: opts.onKickEvent, WebSocketImpl: opts.WebSocketImpl || WebSocket });
    this.ws = null; this.broadcasterUserId = null; this.lastEventAt = null; this.rejected = 0;
  }
  connect() {
    let u;
    try { u = new URL(this.url); } catch { return Promise.reject(fatal('KICK_RELAY_URL is not a valid URL', 'unavailable')); }
    if (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname))) return Promise.reject(fatal('KICK_RELAY_URL must be wss:// (ws:// only for localhost)', 'unavailable'));
    if (!this.token) return Promise.reject(fatal('KICK_RELAY_TOKEN is not set', 'unavailable'));
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(u.href, { headers: { Authorization: `Bearer ${this.token}` }, handshakeTimeout: 10000, maxPayload: 256 * 1024 });
      this.ws = ws; let opened = false;
      ws.on('open', () => { opened = true; resolve(); });
      ws.on('unexpected-response', (req, res) => {
        const err = res.statusCode === 401 || res.statusCode === 404 ? fatal(`relay refused the token (HTTP ${res.statusCode}) - create a new relay token in the cloud app`, 'needs_reauth') : new Error(`relay HTTP ${res.statusCode}`);
        reject(err); try { ws.terminate(); } catch { /* ignore */ }
      });
      ws.on('error', (e) => { if (!opened) reject(e); });
      ws.on('close', (code) => { if (this.ws === ws) this.ws = null; if (opened) this.lost(new Error(`relay connection closed (${code})`)); });
      ws.on('message', (data) => this._onMessage(data));
    });
  }
  async disconnect() { const ws = this.ws; this.ws = null; if (ws) { try { ws.close(1000); } catch { /* ignore */ } } }
  async _onMessage(data) {
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') { this.broadcasterUserId = Number(m.broadcasterUserId) || null; return; }
    if (m.type === 'viewers') { this.setViewers(m.count, m.live); return; }
    if (m.type !== 'kick_webhook' || typeof m.body !== 'string') return;
    const ok = await this.verify({ messageId: m.messageId, timestamp: m.timestamp, rawBody: m.body, signature: m.signature }).catch(() => false);
    if (!ok) { this.rejected++; return; }
    this.lastEventAt = Date.now();
    let payload; try { payload = JSON.parse(m.body); } catch { return; }
    const bid = broadcasterId(payload);
    if (this.broadcasterUserId && bid !== null && bid !== this.broadcasterUserId) { this.rejected++; return; }
    this.onKickEvent(String(m.eventType || ''), payload, String(m.messageId));
  }
  extraStatus() { return { mode: 'relay', relayHost: (() => { try { return new URL(this.url).host; } catch { return null; } })(), broadcasterUserId: this.broadcasterUserId, lastEventAt: this.lastEventAt, rejectedSignatures: this.rejected, capabilities: { deleteMessage: false, ban: false } }; }
}

module.exports = { KickRelayAdapter };
