'use strict';
// Twitch EventSub over WebSocket (connected streamers only): follows, subs, resubs, gift subs, cheers -> alerts;
// Helix GET /streams polled every 60 s -> live flag + viewer count.
const EVENTSUB_WS = 'wss://eventsub.wss.twitch.tv/ws';
const HELIX = 'https://api.twitch.tv/helix';
const TYPES = [['channel.follow', '2', true], ['channel.subscribe', '1'], ['channel.subscription.message', '1'], ['channel.subscription.gift', '1'], ['channel.cheer', '1']];

function twitchEventToAlert(type, e) {
  const name = (k) => (e[`${k}_user_name`] || e[`${k}_user_login`] || 'Anonymous');
  switch (type) {
    case 'channel.follow': return { event_type: 'follow', donor: name('user'), message: '', count: 0, line: `${name('user')} followed` };
    case 'channel.subscribe': if (e.is_gift) return null; return { event_type: 'sub', donor: name('user'), message: '', count: 1, line: `${name('user')} subscribed` };
    case 'channel.subscription.message': return { event_type: 'sub', donor: name('user'), message: String((e.message && e.message.text) || '').slice(0, 300), count: Number(e.cumulative_months) || 1, line: `${name('user')} resubscribed (${Number(e.cumulative_months) || 1} months)` };
    case 'channel.subscription.gift': { const d = e.is_anonymous ? 'Anonymous' : name('user'); const n = Number(e.total) || 1; return { event_type: 'gift_sub', donor: d, message: `Gifted ${n} sub${n === 1 ? '' : 's'}`, count: n, line: `${d} gifted ${n} sub${n === 1 ? '' : 's'}` }; }
    case 'channel.cheer': { const d = e.is_anonymous ? 'Anonymous' : name('user'); const n = Number(e.bits) || 0; return { event_type: 'tip', donor: d, message: String(e.message || '').slice(0, 300), bits: n, amount: Math.round(n) / 100, line: `${d} cheered ${n} bits` }; }
    default: return null;
  }
}

class TwitchEvents {
  constructor({ uid, auth, onAlert, onViewers, onState, log, WebSocketImpl, fetchImpl = globalThis.fetch, wsUrl, helix }) {
    Object.assign(this, { uid, auth, onAlert, onViewers, onState: onState || (() => {}), log, fetchImpl, wsUrl: wsUrl || EVENTSUB_WS, helix: helix || HELIX });
    this.WS = WebSocketImpl || require('ws'); this.ws = null; this.state = 'stopped'; this.subs = []; this.lastError = null; this.stopped = true; this.seen = new Set();
  }
  async helixCall(method, path, body) {
    const token = await this.auth.bearer(this.uid);
    const r = await this.fetchImpl(this.helix + path, { method, headers: { 'Client-Id': this.auth.clientId(this.uid), Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`Helix ${r.status} ${String(j.message || '').slice(0, 80)}`), { status: r.status });
    return j;
  }
  start() { if (!this.stopped) return; this.stopped = false; this.open(this.wsUrl); this.pollViewers(); }
  stop() { this.stopped = true; clearTimeout(this.vt); clearTimeout(this.rt); const ws = this.ws; this.ws = null; if (ws) { ws.removeAllListeners('close'); ws.on('error', () => {}); try { ws.close(); } catch { /* ignore */ } } this.state = 'stopped'; }
  open(url) {
    if (this.stopped) return;
    let ws; try { ws = new this.WS(url, { handshakeTimeout: 15000, maxPayload: 512 * 1024 }); } catch (e) { return this.retry(e); }
    const old = this.ws; this.ws = ws; this.state = 'connecting';
    ws.on('message', (d) => { let m; try { m = JSON.parse(String(d)); } catch { return; } this.handle(m, ws, old).catch((e) => { this.lastError = e.message; this.log.warn(`[twitch-eventsub] ${e.message}`); }); });
    ws.on('close', () => { if (this.ws === ws) { this.ws = null; this.state = 'reconnecting'; this.onState(); this.retry(new Error('EventSub closed')); } });
    ws.on('error', () => {});
  }
  retry(e) { if (this.stopped) return; this.lastError = e && e.message; clearTimeout(this.rt); this.rt = setTimeout(() => this.open(this.wsUrl), 10000 + Math.floor(Math.random() * 5000)); if (this.rt.unref) this.rt.unref(); }
  async handle(m, ws, old) {
    const type = m.metadata && m.metadata.message_type;
    if (type === 'session_welcome') {
      if (old && old !== ws) { old.removeAllListeners('close'); try { old.close(); } catch { /* ignore */ } }
      if (m.payload.session.status === 'connected' && !this.reconnecting) await this.subscribe(m.payload.session.id);
      this.reconnecting = false; this.state = 'connected'; this.onState();
    } else if (type === 'session_reconnect') { this.reconnecting = true; this.open(m.payload.session.reconnect_url); }
    else if (type === 'notification') {
      const id = m.metadata.message_id; if (this.seen.has(id)) return; this.seen.add(id); if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
      const a = twitchEventToAlert(m.payload.subscription.type, m.payload.event || {}); if (a) this.onAlert(a, id);
    }
  }
  async subscribe(sessionId) {
    const acct = this.auth.account(this.uid); if (!acct) throw new Error('Twitch not connected');
    this.subs = [];
    for (const [type, version, mod] of TYPES) {
      const condition = { broadcaster_user_id: acct.user_id, ...(mod ? { moderator_user_id: acct.user_id } : {}) };
      try { await this.helixCall('POST', '/eventsub/subscriptions', { type, version, condition, transport: { method: 'websocket', session_id: sessionId } }); this.subs.push(type); }
      catch (e) { this.log.warn(`[twitch-eventsub] user ${this.uid} ${type}: ${e.message}`); }   // e.g. subs need Affiliate/Partner
    }
  }
  async pollViewers() {
    if (this.stopped) return;
    try {
      const acct = this.auth.account(this.uid);
      if (acct) { const j = await this.helixCall('GET', `/streams?user_id=${acct.user_id}`); const s = j.data && j.data[0]; this.onViewers({ count: s ? Number(s.viewer_count) || 0 : 0, live: !!s }); }
    } catch (e) { this.lastError = e.message; }
    this.vt = setTimeout(() => this.pollViewers(), 60e3); if (this.vt.unref) this.vt.unref();
  }
  status() { return { state: this.state, events: this.subs.slice(), lastError: this.lastError }; }
}
module.exports = { TwitchEvents, twitchEventToAlert };
