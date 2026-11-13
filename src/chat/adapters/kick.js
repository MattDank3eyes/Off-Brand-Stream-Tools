'use strict';
// Kick adapter (per user, OAuth 2.1 + PKCE user token). Kick pushes events to ONE app-level webhook
// (/webhook/kick, verified and routed by broadcaster user_id in src/chat/index.js); this adapter keeps the
// user's side healthy:
//   connect():   valid token (refreshed when < 2 min left) -> event subscriptions present -> viewer polling
//   every 30 min the subscriptions are re-checked (Kick drops subscriptions whose webhook fails for > 1 day)
//   network/5xx errors -> exponential backoff (ChatAdapter); refresh rejected -> state needs_reauth (fatal)
const { ChatAdapter, fatal } = require('../adapter');
const { KICK_EVENTS } = require('../kick-events');

const RECHECK_MS = 30 * 60e3;

async function refreshBroker(broker) {
  const r = await fetch(broker.origin.replace(/\/+$/, '') + '/auth/desktop/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ platform: 'kick', device_id: broker.device_id, device_secret: broker.device_secret }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'refresh failed'), { needs_reauth: !!j.needs_reauth || r.status === 401 });
  return j;
}

class KickAdapter extends ChatAdapter {
  constructor(opts) {
    super({ ...opts, platform: 'kick' });
    Object.assign(this, { chatStore: opts.chatStore, cr: opts.cr, api: opts.api, kickCfg: opts.kickCfg });
    this.subs = { ok: [], missing: [], errors: [], checkedAt: null };
    this.live = null; this.pollError = null; this._poll = null; this._refreshing = null; this.lastEventAt = null;
  }
  account() { return this.chatStore.getKick(this.userId); }
  aad() { return `u${this.userId}:kick`; }
  readToken(acct) {
    try { return JSON.parse(this.cr.decrypt(acct.token_enc, this.aad())); }
    catch { throw fatal('Stored Kick token unreadable (APP_SECRET changed?) - reconnect Kick', 'needs_reauth'); }
  }
  // tip page counters (src/audience.js); needs the channel:read scope
  async channelInfo() { return this.call((tok) => this.api.channel(tok)); }
  async refreshNow() {
    const acct = this.account();
    if (!acct) return { state: 'not_connected' };
    const t = this.readToken(acct);
    t.expires_at = 0;
    this.chatStore.setKickToken(this.userId, this.cr.encrypt(JSON.stringify(t), this.aad()), acct.scopes);
    const accessToken = await this.token();
    const next = this.readToken(this.account());
    return { state: 'connected', expiresAt: next.expires_at || 0, ok: !!accessToken };
  }
  async token() {
    const acct = this.account();
    if (!acct) throw fatal('Kick not connected', 'not_configured');
    const t = this.readToken(acct);
    if (t.expires_at - Date.now() > 120e3) return t.access_token;
    if (!this._refreshing) {
      this._refreshing = (async () => {
        if (t.broker) {
          try {
            const j = await refreshBroker(t.broker);
            const next = Object.assign({}, t, { access_token: j.access_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 });
            this.chatStore.setKickToken(this.userId, this.cr.encrypt(JSON.stringify(next), this.aad()), next.scope || acct.scopes);
            this.log.info('[kick] access token refreshed through the website');
            return next.access_token;
          } catch (e) {
            if (e.needs_reauth) throw fatal('Kick revoked this connection. Connect again.', 'needs_reauth');
            throw e;
          }
        }
        if (!t.refresh_token) throw fatal('Kick token expired and no refresh token - reconnect Kick', 'needs_reauth');
        let fresh;
        try { fresh = await this.api.refresh(t.refresh_token); }
        catch (e) {
          if (e.status === 400 || e.status === 401 || e.status === 403) throw fatal('Kick refused the token refresh - reconnect Kick', 'needs_reauth');
          throw e;
        }
        if (!fresh.refresh_token) fresh.refresh_token = t.refresh_token;
        this.chatStore.setKickToken(this.userId, this.cr.encrypt(JSON.stringify(fresh), this.aad()), fresh.scope || acct.scopes);
        this.log.info('[kick] access token refreshed');
        return fresh.access_token;
      })().finally(() => { this._refreshing = null; });
    }
    return this._refreshing;
  }
  // with one retry after a forced refresh when Kick answers 401
  async call(fn) {
    try { return await fn(await this.token()); }
    catch (e) {
      if (e.status !== 401) throw e;
      const acct = this.account();
      if (!acct) throw fatal('Kick not connected', 'not_configured');
      const t = this.readToken(acct);
      t.expires_at = 0;
      this.chatStore.setKickToken(this.userId, this.cr.encrypt(JSON.stringify(t), this.aad()), acct.scopes);
      return fn(await this.token());
    }
  }

  async ensureSubscriptions() {
    const acct = this.account();
    const existing = await this.call((tok) => this.api.listSubscriptions(tok));
    const have = new Set(existing.filter((s) => !s.broadcaster_user_id || Number(s.broadcaster_user_id) === acct.broadcaster_user_id).map((s) => s.event));
    const missing = KICK_EVENTS.filter((e) => !have.has(e));
    const errors = [];
    if (missing.length) {
      const res = await this.call((tok) => this.api.subscribe(tok, missing, acct.broadcaster_user_id));
      for (const r of res) if (r && r.error) errors.push(`${r.name}: ${String(r.error).slice(0, 100)}`);
      if (res.length) this.log.info(`[kick] subscribed to ${missing.length - errors.length}/${missing.length} event(s)`);
    }
    this.subs = { ok: KICK_EVENTS.filter((e) => !errors.some((x) => x.startsWith(e + ':'))), missing: [], errors, checkedAt: Date.now() };
    if (errors.length === KICK_EVENTS.length) throw new Error('Kick rejected every event subscription: ' + errors[0]);
  }

  async connect() {
    if (!this.kickCfg.enabled) throw fatal('Kick app is not configured on this server (KICK_CLIENT_ID / KICK_CLIENT_SECRET / KICK_REDIRECT_URI)', 'unavailable');
    if (!this.account()) throw fatal('Kick not connected', 'not_configured');
    await this.token();
    await this.ensureSubscriptions();
    this._startPolling();
  }
  async disconnect() { if (this._poll) { clearTimeout(this._poll); this._poll = null; } this.live = null; }

  _startPolling() {
    if (this._poll) clearTimeout(this._poll);
    let lastCheck = Date.now();
    const tick = async () => {
      this._poll = null;
      if (!this.running || this.state !== 'connected' && this.state !== 'connecting') return;
      try {
        const acct = this.account(); if (!acct) return;
        const ls = await this.call((tok) => this.api.livestream(tok, acct.broadcaster_user_id));
        this.live = ls.live; this.pollError = null;
        this.setViewers(ls.viewers, ls.live);
        if (Date.now() - lastCheck > RECHECK_MS) { lastCheck = Date.now(); await this.ensureSubscriptions(); }
      } catch (e) {
        this.pollError = String(e.message).slice(0, 200);
        if (e.fatal) return this.lost(e);
      }
      if (this.running) { this._poll = setTimeout(tick, this.kickCfg.viewerPollMs); if (this._poll.unref) this._poll.unref(); }
    };
    this._poll = setTimeout(tick, 50);
    if (this._poll.unref) this._poll.unref();
  }

  noteEvent() { this.lastEventAt = Date.now(); }
  setLive(live) { this.live = live; if (!live) this.setViewers(0, false); }

  capabilities() {
    const acct = this.account();
    const scopes = String((acct && acct.scopes) || '').split(/\s+/);
    return { deleteMessage: scopes.includes('moderation:chat_message:manage'), ban: scopes.includes('moderation:ban'), chatWrite: scopes.includes('chat:write'), channelWrite: scopes.includes('channel:write') };
  }
  async deleteMessage(messageId) {
    if (!this.capabilities().deleteMessage) throw Object.assign(new Error('Reconnect Kick with the "delete messages" permission (scope moderation:chat_message:manage)'), { status: 403 });
    await this.call((tok) => this.api.deleteMessage(tok, messageId));
  }
  async ban(userId, durationMin, reason) {
    if (!this.capabilities().ban) throw Object.assign(new Error('Reconnect Kick with the "ban users" permission (scope moderation:ban)'), { status: 403 });
    const acct = this.account();
    await this.call((tok) => this.api.ban(tok, { broadcasterUserId: acct.broadcaster_user_id, userId, durationMin, reason }));
  }

  extraStatus() {
    const acct = this.account();
    return {
      account: acct ? { username: acct.username, broadcasterUserId: acct.broadcaster_user_id, scopes: acct.scopes } : null,
      subscriptions: this.subs, live: this.live, pollError: this.pollError, lastEventAt: this.lastEventAt,
      webhookUrl: this.kickCfg.webhookUrl || null, publicUrlMissing: !this.kickCfg.webhookUrl,
      capabilities: acct ? this.capabilities() : null,
    };
  }
}

module.exports = { KickAdapter };
