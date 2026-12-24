'use strict';
// "Connect Twitch" (OAuth authorization code flow). Per-streamer refresh token stored encrypted (integration twitch_oauth).
// Scopes: follows (moderator:read:followers), subs (channel:read:subscriptions), bits (bits:read). Chat itself is read
// via anonymous IRC (works with or without connecting). Env: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET.
// Redirect URI to register at dev.twitch.tv: <PUBLIC_URL>/auth/twitch/callback
const AUTH = 'https://id.twitch.tv/oauth2/authorize';
const TOKEN = 'https://id.twitch.tv/oauth2/token';
const VALIDATE = 'https://id.twitch.tv/oauth2/validate';
const SCOPES = ['moderator:read:followers', 'channel:read:subscriptions', 'bits:read', 'channel:manage:broadcast', 'channel:read:stream_key', 'user:write:chat', 'moderator:manage:banned_users', 'clips:edit'];   // clips:edit: auto-clip hype moments (/recap)   // moderator:manage:banned_users: ban / timeout everywhere
   // user:write:chat: chat commands bot   // channel:manage:broadcast: Stream info editor   // channel:read:stream_key: Destinations ingest

function createTwitchAuth({ cfg, store, tips, cr, fetchImpl = globalThis.fetch }) {
  const t = () => cfg.twitchOAuth || {};
  const enabled = () => !!(t().clientId && t().clientSecret);
  const access = new Map();
  const authFailed = new Set();
  const rec = (uid) => { const s = tips.readSecret(uid, 'twitch_oauth'); if (!s) return null; try { return JSON.parse(s); } catch { return null; } };
  const authorizeUrl = ({ state, redirectUri }) => { const u = new URL(cfg.twitchAuthUrl || AUTH); u.search = new URLSearchParams({ client_id: t().clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '), state, force_verify: 'true' }).toString(); return u.toString(); };
  async function post(form) {
    const r = await fetchImpl(cfg.twitchTokenUrl || TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`Twitch token error ${r.status} ${String(j.message || '').slice(0, 60)}`), { status: r.status });
    return j;
  }
  async function validate(token) {
    const r = await fetchImpl(cfg.twitchValidateUrl || VALIDATE, { headers: { Authorization: `OAuth ${token}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('Twitch token invalid');
    return r.json();
  }
  // code -> tokens + identity, without saving (Sign in with Twitch decides the account first)
  async function exchangeRaw(code, redirectUri) {
    const j = await post({ client_id: t().clientId, client_secret: t().clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri });
    const v = await validate(j.access_token);
    if (!/^\d{1,20}$/.test(String(v.user_id))) throw new Error('Twitch: no user id');
    return { j, v, id: String(v.user_id), name: String(v.login || '') };
  }
  async function exchange(uid, code, redirectUri) { const r = await exchangeRaw(code, redirectUri); return saveTokens(uid, r); }
  function saveTokens(uid, { j, v }) {
    store.putIntegration(uid, 'twitch_oauth', cr.encrypt(JSON.stringify({ refresh_token: j.refresh_token, user_id: String(v.user_id), login: String(v.login || '').slice(0, 25), scopes: Array.isArray(v.scopes) ? v.scopes.slice(0, 30) : [] }), `u${uid}:twitch_oauth`));
    access.set(uid, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60e3 });
    return { login: v.login };
  }
  // Advanced: the streamer's own Twitch app Client ID + a user access token they generated for it (encrypted)
  const manual = (uid) => { const s = tips.readSecret(uid, 'twitch_manual'); if (!s) return null; try { return JSON.parse(s); } catch { return null; } };
  async function saveManual(uid, clientId, token) {
    const v = await validate(token);
    if (String(v.client_id) !== clientId) throw new Error('That token was not created for this Client ID');
    store.putIntegration(uid, 'twitch_manual', cr.encrypt(JSON.stringify({ client_id: clientId, token, user_id: String(v.user_id), login: String(v.login || '').slice(0, 25), scopes: Array.isArray(v.scopes) ? v.scopes.slice(0, 30) : [] }), `u${uid}:twitch_manual`));
    return v;
  }
  async function bearer(uid) {
    const mm = !(enabled() && rec(uid)) && manual(uid); if (mm) return mm.token;
    const a = access.get(uid); if (a && a.exp > Date.now()) return a.token;
    const r = rec(uid); if (!r) return null;
    if (r.broker) {
      try {
        const res = await fetchImpl(String(r.broker.origin).replace(/\/+$/, '') + '/auth/desktop/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ platform: 'twitch', device_id: r.broker.device_id, device_secret: r.broker.device_secret }) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (j.needs_reauth === true) store.deleteIntegration(uid, 'twitch_oauth');
          else if (r.access_token) {
            access.set(uid, { token: r.access_token, exp: Date.now() + 60e3 });
            return r.access_token;
          }
          throw Object.assign(new Error(j.error || 'Twitch refresh failed'), { status: res.status, needs_reauth: j.needs_reauth === true });
        }
        access.set(uid, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60e3 });
        authFailed.delete(uid);
        return j.access_token;
      } catch (e) { if (e.needs_reauth) throw e; throw e; }
    }
    try {
      const j = await post({ client_id: t().clientId, client_secret: t().clientSecret, grant_type: 'refresh_token', refresh_token: r.refresh_token });
      const exp = Date.now() + (Number(j.expires_in) || 3600) * 1000 - 5 * 60e3;
      store.putIntegration(uid, 'twitch_oauth', cr.encrypt(JSON.stringify({ ...r, refresh_token: j.refresh_token || r.refresh_token, expires_at: exp }), `u${uid}:twitch_oauth`));
      access.set(uid, { token: j.access_token, exp });
      authFailed.delete(uid);
      return j.access_token;
    } catch (e) { if (e.status === 400 || e.status === 401) throw Object.assign(e, { needs_reauth: true }); throw e; }
  }
  const account = (uid) => { const r = rec(uid); if (r && r.broker) return r; return (enabled() && r) || manual(uid) || null; };   // { user_id, login } | null
  const clientIdFor = (uid) => {
    const r = rec(uid);
    if (r && r.client_id) return r.client_id;
    if (enabled() && r) return t().clientId;
    return (manual(uid) || {}).client_id || t().clientId || '';
  };
  const removeManual = (uid) => store.deleteIntegration(uid, 'twitch_manual');
  async function revoke(uid) {
    const a = access.get(uid); access.delete(uid); store.deleteIntegration(uid, 'twitch_oauth');
    if (a) fetchImpl('https://id.twitch.tv/oauth2/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: t().clientId, token: a.token }).toString() }).catch(() => {});
  }
  const scopes = (uid) => { const a = account(uid); return a && Array.isArray(a.scopes) ? a.scopes : []; };
  const invalidate = (uid) => access.delete(uid);   // drop the cached access token so the next bearer() refreshes
  const expiry = (uid) => { const a = access.get(uid); if (a) return a.exp; const r = rec(uid); return r && r.expires_at || 0; };
  return { invalidate, expiry, exchangeRaw, saveTokens, scopes, enabled, authorizeUrl, exchange, bearer, account, revoke, saveManual, removeManual, clientId: clientIdFor, noteAuthFailure: (uid) => authFailed.add(uid), authFailure: (uid) => authFailed.has(uid), clearAuthFailure: (uid) => authFailed.delete(uid), mode: (uid) => { const r = rec(uid); if (r && r.broker) return 'oauth'; return enabled() && r ? 'oauth' : manual(uid) ? 'manual' : null; } };
}
module.exports = { createTwitchAuth, SCOPES };
