'use strict';
// Minimal Kick API client (official public API). Endpoints re-checked against docs.kick.com on 2026-10-07:
//   OAuth (host id.kick.com)  GET /oauth/authorize, POST /oauth/token (code | refresh_token), POST /oauth/revoke
//        https://docs.kick.com/getting-started/generating-tokens-oauth2-flow
//   GET  /public/v1/users                         token owner when no id is given (scope user:read)
//   GET/POST/DELETE /public/v1/events/subscriptions  (scope events:subscribe) https://docs.kick.com/events/subscribe-to-events
//   GET  /public/v1/users/livestreams?user_id=    viewer_count; added 03/07/2026. /public/v1/livestreams is
//        DEPRECATED since 23/06/2026 (changelog) and only used as a fallback. https://docs.kick.com/apis/livestreams
//   GET  /public/v1/public-key                    webhook signing key (no auth) https://docs.kick.com/apis/public-key
//   DELETE /public/v1/chat/{message_id}           scope moderation:chat_message:manage  https://docs.kick.com/apis/chat
//   POST /public/v1/moderation/bans               scope moderation:ban                  https://docs.kick.com/apis/moderation
const crypto = require('crypto');

const TIMEOUT_MS = 10000;
const MAX_BODY = 1024 * 1024;

class KickApiError extends Error {
  constructor(message, status, retryAfterMs) { super(message); this.status = status; if (retryAfterMs) this.retryAfterMs = retryAfterMs; }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
function pkcePair() {
  const verifier = b64url(crypto.randomBytes(48));                     // 64 chars, RFC 7636 43-128
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function createKickApi({ clientId, clientSecret, redirectUri, apiBase = 'https://api.kick.com', idBase = 'https://id.kick.com', fetchImpl = globalThis.fetch }) {
  async function request(base, method, path, { token, form, json, query } = {}) {
    const url = new URL(path, base);
    if (query) for (const [k, v] of Object.entries(query)) for (const x of [].concat(v)) url.searchParams.append(k, String(x));
    const headers = { Accept: 'application/json', 'User-Agent': 'off-brand-stream-tools' };
    let body;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    let res;
    try { res = await fetchImpl(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); }
    catch (e) { throw new KickApiError(`Kick ${method} ${url.pathname}: ${e.name === 'TimeoutError' ? 'timed out' : (e.cause && e.cause.code) || e.message}`, 0); }
    const text = await res.text();
    if (text.length > MAX_BODY) throw new KickApiError('Kick response too large', res.status);
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'));
      const msg = (data && (data.message || data.error)) || text.slice(0, 120) || res.statusText;
      // never echo tokens: messages come from Kick's error body only
      throw new KickApiError(`Kick ${method} ${url.pathname} HTTP ${res.status}: ${String(msg).slice(0, 160)}`, res.status, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
    }
    return data;
  }
  const api = (method, path, opts) => request(apiBase, method, path, opts);

  function tokenFromResponse(d) {
    if (!d || typeof d.access_token !== 'string' || !d.access_token) throw new KickApiError('Kick token response without access_token', 502);
    const exp = Number(d.expires_in);
    return {
      access_token: d.access_token, refresh_token: typeof d.refresh_token === 'string' ? d.refresh_token : '',
      expires_at: Date.now() + (Number.isFinite(exp) && exp > 0 ? exp * 1000 : 3600e3), scope: typeof d.scope === 'string' ? d.scope : '',
    };
  }

  return {
    authorizeUrl({ state, challenge, scopes }) {
      const u = new URL('/oauth/authorize', idBase);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', clientId);
      // Kick's front end rewrites the FIRST "127.0.0.1" in the URL to "localhost" (documented Next.js bug);
      // a sacrificial parameter before redirect_uri absorbs it.
      if (/^https?:\/\/127\.0\.0\.1[:/]/.test(redirectUri)) u.searchParams.set('redirect', '127.0.0.1');
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('scope', scopes.join(' '));
      u.searchParams.set('code_challenge', challenge);
      u.searchParams.set('code_challenge_method', 'S256');
      u.searchParams.set('state', state);
      return u.href;
    },
    async exchangeCode(code, verifier) {
      return tokenFromResponse(await request(idBase, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: verifier } }));
    },
    async refresh(refreshToken) {
      return tokenFromResponse(await request(idBase, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret } }));
    },
    async revoke(token, hint = 'access_token') {
      // documented with query parameters + form content type
      await request(idBase, 'POST', '/oauth/revoke', { query: { token, token_hint_type: hint }, form: {} });
    },
    async me(token) {
      const d = await api('GET', '/public/v1/users', { token });
      const u = d && Array.isArray(d.data) ? d.data[0] : null;
      if (!u || !Number.isSafeInteger(Number(u.user_id))) throw new KickApiError('Kick /users returned no user', 502);
      return { userId: Number(u.user_id), name: String(u.name || '').slice(0, 64) };
    },
    async listSubscriptions(token) {
      const d = await api('GET', '/public/v1/events/subscriptions', { token });
      return d && Array.isArray(d.data) ? d.data : [];
    },
    async subscribe(token, events, broadcasterUserId) {
      const d = await api('POST', '/public/v1/events/subscriptions', { token, json: { events: events.map((name) => ({ name, version: 1 })), method: 'webhook', broadcaster_user_id: broadcasterUserId } });
      return d && Array.isArray(d.data) ? d.data : [];
    },
    async unsubscribe(token, ids) {
      if (!ids.length) return;
      await api('DELETE', '/public/v1/events/subscriptions', { token, query: { id: ids } });
    },
    // Channel of the authorised user (scope channel:read). Only documented counters are returned.
    async channel(token) {
      const d = await api('GET', '/public/v1/channels', { token });
      const c = d && Array.isArray(d.data) ? d.data[0] : null;
      if (!c) return null;
      const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
      return { slug: typeof c.slug === 'string' ? c.slug.slice(0, 25) : '', subs: n(c.active_subscribers_count) };
    },
    // Stream URL and key. Kick fills stream.url and stream.key only with streamkey:read.
    async streamIngest(token) {
      const d = await api('GET', '/public/v1/channels', { token });
      const c = d && Array.isArray(d.data) ? d.data[0] : null;
      const stream = c && c.stream && typeof c.stream === 'object' ? c.stream : null;
      const key = stream && typeof stream.key === 'string' ? stream.key.trim() : '';
      let server = stream && typeof stream.url === 'string' ? stream.url.trim() : '';
      if (key && server.endsWith('/' + key)) server = server.slice(0, -(key.length + 1));
      if (!key) return null;
      return { server, key };
    },
    // { live, viewers, title } for one broadcaster
    async livestream(token, broadcasterUserId) {
      let d;
      try { d = await api('GET', '/public/v1/users/livestreams', { token, query: { user_id: broadcasterUserId } }); }
      catch (e) {
        if (e.status !== 404 && e.status !== 405) throw e;
        d = await api('GET', '/public/v1/livestreams', { token, query: { broadcaster_user_id: broadcasterUserId } });   // deprecated v1
      }
      const list = d && Array.isArray(d.data) ? d.data : [];
      const s = list.find((x) => Number((x.broadcaster_user && x.broadcaster_user.id) ?? x.broadcaster_user_id) === Number(broadcasterUserId));
      if (!s || s.is_live === false) return { live: false, viewers: 0 };
      const v = Number(s.viewer_count);
      return { live: true, viewers: Number.isFinite(v) && v >= 0 ? v : 0, title: String(s.title || s.stream_title || '').slice(0, 140) };
    },
    // Stream info editor: current title/category (scope channel:read), PATCH (scope channel:write), category search
    async channelInfo(token) {
      const d = await api('GET', '/public/v1/channels', { token });
      const c = d && Array.isArray(d.data) ? d.data[0] : null; if (!c) return null;
      const k = (c.category && (c.category.id || c.category.name)) ? c.category : (c.stream && c.stream.category) || null;   // offline channels may only carry it on stream
      return { title: String(c.stream_title || '').slice(0, 200), category: k && (k.id || k.name) ? { id: k.id ? String(k.id) : '', name: String(k.name || '').slice(0, 100) } : null, live: !!(c.stream && c.stream.is_live) };
    },
    async patchChannel(token, { title, categoryId }) {
      const json = {}; if (title) json.stream_title = title; if (categoryId) json.category_id = Number(categoryId);
      await api('PATCH', '/public/v1/channels', { token, json });
    },
    async sendChat(token, { broadcasterUserId, content }) {   // POST /public/v1/chat (chat:write), as the connected user
      return api('POST', '/public/v1/chat', { token, json: { type: 'user', broadcaster_user_id: Number(broadcasterUserId), content: String(content).slice(0, 500) } });
    },
    async searchCategories(token, q) {
      let d;
      try { d = await api('GET', '/public/v2/categories', { token, query: { name: q, limit: 10 } }); }
      catch (e) { if (e.status !== 404) throw e; d = await api('GET', '/public/v1/categories', { token, query: { q } }); }
      return (d && Array.isArray(d.data) ? d.data : []).slice(0, 10).map((c) => ({ id: String(c.id), name: String(c.name || '').slice(0, 100) }));
    },
    async publicKey() {
      const d = await api('GET', '/public/v1/public-key');
      // documented shape { data: { public_key }, message }; the docs' Go sample treats the body as raw PEM
      const pem = d && d.data && typeof d.data.public_key === 'string' ? d.data.public_key : null;
      if (!pem || !pem.includes('PUBLIC KEY')) throw new KickApiError('Kick public key response without a PEM key', 502);
      return pem;
    },
    async deleteMessage(token, messageId) {
      await api('DELETE', `/public/v1/chat/${encodeURIComponent(messageId)}`, { token });
    },
    async ban(token, { broadcasterUserId, userId, durationMin, reason }) {
      const json = { broadcaster_user_id: Number(broadcasterUserId), user_id: Number(userId) };
      if (durationMin) json.duration = durationMin;
      if (reason) json.reason = String(reason).slice(0, 100);
      await api('POST', '/public/v1/moderation/bans', { token, json });
    },
  };
}

module.exports = { createKickApi, pkcePair, KickApiError };
