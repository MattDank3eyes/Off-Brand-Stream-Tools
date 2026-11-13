'use strict';
// Twitch EventSub over WebSocket (connected streamers only): follows, subs, resubs, gift subs, cheers, raids -> alerts;
// stream.online/offline trigger an immediate live/viewer refresh; keepalive watchdog reconnects silent sockets;
// Helix GET /streams polled every 60 s -> live flag + viewer count.
const EVENTSUB_WS = 'wss://eventsub.wss.twitch.tv/ws';
const HELIX = 'https://api.twitch.tv/helix';
// [type, version, condition kind, scope needed]. channel.raid / stream.online / stream.offline need no scope.
const TYPES = [['channel.follow', '2', 'mod', 'moderator:read:followers'], ['channel.subscribe', '1', 'b', 'channel:read:subscriptions'], ['channel.subscription.message', '1', 'b', 'channel:read:subscriptions'],
  ['channel.subscription.gift', '1', 'b', 'channel:read:subscriptions'], ['channel.cheer', '1', 'b', 'bits:read'], ['channel.raid', '1', 'raid', null], ['stream.online', '1', 'b', null], ['stream.offline', '1', 'b', null]];
const LABELS = { 'channel.follow': 'follows', 'channel.subscribe': 'subs', 'channel.subscription.message': 'resubs', 'channel.subscription.gift': 'gift subs', 'channel.cheer': 'bits', 'channel.raid': 'raids', 'stream.online': 'go-live', 'stream.offline': 'end of stream' };

function twitchEventToAlert(type, e) {
  const name = (k) => (e[`${k}_user_name`] || e[`${k}_user_login`] || 'Anonymous');
  switch (type) {
    case 'channel.follow': return { event_type: 'follow', donor: name('user'), message: '', count: 0, line: `${name('user')} followed` };
    case 'channel.subscribe': if (e.is_gift) return null; return { event_type: 'sub', donor: name('user'), message: '', count: 1, line: `${name('user')} subscribed` };
    case 'channel.subscription.message': return { event_type: 'sub', donor: name('user'), message: String((e.message && e.message.text) || '').slice(0, 300), count: Number(e.cumulative_months) || 1, line: `${name('user')} resubscribed (${Number(e.cumulative_months) || 1} months)` };
    case 'channel.subscription.gift': { const d = e.is_anonymous ? 'Anonymous' : name('user'); const n = Number(e.total) || 1; return { event_type: 'gift_sub', donor: d, message: `Gifted ${n} sub${n === 1 ? '' : 's'}`, count: n, line: `${d} gifted ${n} sub${n === 1 ? '' : 's'}` }; }
    case 'channel.cheer': { const d = e.is_anonymous ? 'Anonymous' : name('user'); const n = Number(e.bits) || 0; return { event_type: 'tip', donor: d, message: String(e.message || '').slice(0, 300), bits: n, amount: Math.round(n) / 100, line: `${d} cheered ${n} bits` }; }
    case 'channel.raid': { const d = e.from_broadcaster_user_name || e.from_broadcaster_user_login || 'Someone'; const n = Number(e.viewers) || 0; return { event_type: 'raid', donor: d, message: '', count: n, line: `${d} raided with ${n} viewer${n === 1 ? '' : 's'}` }; }
    default: return null;
  }
}

class TwitchEvents {
  constructor({ uid, auth, onAlert, onViewers, onState, log, WebSocketImpl, fetchImpl = globalThis.fetch, wsUrl, helix }) {
    Object.assign(this, { uid, auth, onAlert, onViewers, onState: onState || (() => {}), log, fetchImpl, wsUrl: wsUrl || EVENTSUB_WS, helix: helix || HELIX });
    this.WS = WebSocketImpl || require('ws'); this.ws = null; this.state = 'stopped'; this.subs = []; this.lastError = null; this.stopped = true; this.seen = new Set();
  }
  failAuth() {
    if (this.authFailed) return;
    this.authFailed = true;
    this.lastError = 'Reconnect Twitch.';
    this.stopped = true;
    clearTimeout(this.rt); clearTimeout(this.vt); clearTimeout(this.kt);
    const ws = this.ws; this.ws = null;
    if (ws) { ws.removeAllListeners('close'); ws.on('error', () => {}); try { ws.close(); } catch { /* already closed */ } }
    this.state = 'needs_reconnect';
    if (typeof this.auth.noteAuthFailure === 'function') this.auth.noteAuthFailure(this.uid);
    try { this.onState(); } catch { /* the page can be gone */ }
  }
  async helixCall(method, path, body, retried) {
    if (this.authFailed) throw Object.assign(new Error('Reconnect Twitch.'), { status: 401 });
    const clientId = this.auth.clientId(this.uid);
    if (!clientId) { this.failAuth(); throw Object.assign(new Error('Helix 401 Client ID is missing'), { status: 401 }); }
    const token = await this.auth.bearer(this.uid);
    const r = await this.fetchImpl(this.helix + path, { method, headers: { 'Client-Id': clientId, Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && !retried && typeof this.auth.invalidate === 'function') { this.auth.invalidate(this.uid); return this.helixCall(method, path, body, true); }   // access token revoked/expired early: refresh once
    if ((r.status === 401 || r.status === 403) && retried) { this.failAuth(); throw Object.assign(new Error('Reconnect Twitch.'), { status: r.status }); }
    if (!r.ok) throw Object.assign(new Error(`Helix ${r.status} ${String(j.message || '').slice(0, 80)}`), { status: r.status });
    return j;
  }
  start() { if (!this.stopped) return; this.stopped = false; this.open(this.wsUrl); this.pollViewers(); }
  stop() { this.stopped = true; clearTimeout(this.vt); clearTimeout(this.rt); clearTimeout(this.kt); const ws = this.ws; this.ws = null; if (ws) { ws.removeAllListeners('close'); ws.on('error', () => {}); try { ws.close(); } catch { /* ignore */ } } this.state = 'stopped'; }
  open(url) {
    if (this.stopped) return;
    let ws; try { ws = new this.WS(url, { handshakeTimeout: 15000, maxPayload: 512 * 1024 }); } catch (e) { return this.retry(e); }
    const old = this.ws; this.ws = ws; this.state = 'connecting';
    ws.on('message', (d) => { let m; try { m = JSON.parse(String(d)); } catch { return; } this.handle(m, ws, old).catch((e) => { this.lastError = e.message; this.log.warn(`[twitch-eventsub] ${e.message}`); }); });
    ws.on('close', () => { if (this.ws === ws) { this.ws = null; this.state = 'reconnecting'; this.onState(); this.retry(new Error('EventSub closed')); } });
    ws.on('error', () => {});
  }
  // Twitch sends a keepalive every ~10 s; silence past keepalive_timeout means the socket is dead (reconnect).
  armKeepalive(ws) {
    clearTimeout(this.kt); if (!this.keepaliveMs || this.stopped) return;
    this.kt = setTimeout(() => { if (this.ws !== ws || this.stopped) return; this.ws = null; this.state = 'reconnecting'; ws.removeAllListeners('close'); ws.on('error', () => {}); try { ws.terminate ? ws.terminate() : ws.close(); } catch { /* ignore */ } this.onState(); this.retry(new Error('EventSub keepalive timed out')); }, this.keepaliveMs);
    if (this.kt.unref) this.kt.unref();
  }
  retry(e) { if (this.stopped || this.authFailed) return; this.lastError = e && e.message; clearTimeout(this.rt); this.rt = setTimeout(() => this.open(this.wsUrl), 10000 + Math.floor(Math.random() * 5000)); if (this.rt.unref) this.rt.unref(); }
  async handle(m, ws, old) {
    const type = m.metadata && m.metadata.message_type;
    if (ws === this.ws) this.armKeepalive(ws);
    if (type === 'session_welcome') {
      if (old && old !== ws) { old.removeAllListeners('close'); try { old.close(); } catch { /* ignore */ } }
      const ka = Number(m.payload.session.keepalive_timeout_seconds); if (ka > 0) { this.keepaliveMs = (ka + 10) * 1000; this.armKeepalive(ws); }
      if (m.payload.session.status === 'connected' && !this.reconnecting) await this.subscribe(m.payload.session.id);
      this.reconnecting = false; this.state = 'connected'; this.onState();
    } else if (type === 'session_reconnect') { this.reconnecting = true; this.open(m.payload.session.reconnect_url); }
    else if (type === 'notification') {
      const id = m.metadata.message_id; if (this.seen.has(id)) return; this.seen.add(id); if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
      const st = m.payload.subscription.type;
      if (st === 'stream.online' || st === 'stream.offline') { clearTimeout(this.vt); this.vt = setTimeout(() => this.pollViewers(), st === 'stream.online' ? 5000 : 0); if (this.vt.unref) this.vt.unref(); return; }
      const a = twitchEventToAlert(st, m.payload.event || {}); if (a) this.onAlert(a, id);
    } else if (type === 'revocation') {
      const st = m.payload && m.payload.subscription; if (!st) return;
      this.subs = this.subs.filter((x) => x !== st.type);
      this.lastError = st.status === 'authorization_revoked' || st.status === 'user_removed' ? 'Twitch access was revoked. Reconnect Twitch in Settings.' : `Twitch stopped sending ${LABELS[st.type] || st.type} (${st.status}).`;
      this.onState();
    }
  }
  async subscribe(sessionId) {
    const acct = this.auth.account(this.uid); if (!acct) throw new Error('Twitch not connected');
    this.subs = []; this.missing = [];
    const have = typeof this.auth.scopes === 'function' ? this.auth.scopes(this.uid) : null;
    for (const [type, version, kind, scope] of TYPES) {
      if (scope && Array.isArray(have) && have.length && !have.includes(scope)) { this.missing.push({ type, label: LABELS[type], why: 'reconnect' }); continue; }
      const condition = kind === 'raid' ? { to_broadcaster_user_id: acct.user_id } : { broadcaster_user_id: acct.user_id, ...(kind === 'mod' ? { moderator_user_id: acct.user_id } : {}) };
      try { await this.helixCall('POST', '/eventsub/subscriptions', { type, version, condition, transport: { method: 'websocket', session_id: sessionId } }); this.subs.push(type); }
      catch (e) {
        this.log.warn(`[twitch-eventsub] user ${this.uid} ${type}: ${e.message}`);   // e.g. subs need Affiliate/Partner
        this.missing.push({ type, label: LABELS[type], why: e.status === 401 || e.status === 403 ? 'reconnect' : 'unavailable' });
      }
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
  status() { return { state: this.state, events: this.subs.slice(), missing: (this.missing || []).slice(), needsReconnect: !!this.authFailed || (this.missing || []).some((x) => x.why === 'reconnect'), authFailed: !!this.authFailed, lastError: this.lastError }; }
}
module.exports = { TwitchEvents, twitchEventToAlert };
