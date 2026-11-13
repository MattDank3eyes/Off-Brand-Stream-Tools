'use strict';
// Per-streamer YouTube credentials for live chat, in priority order:
//   1. "Connect YouTube" (Google OAuth, youtube.readonly): the streamer's own refresh token (encrypted); uses the quota of
//      OUR Google Cloud project (OAuth client), but per-user live detection via liveBroadcasts.list?mine=true (cheap, 1 unit).
//   2. The streamer's own pasted YouTube Data API key (encrypted): their own project + quota.
//   3. The server-wide YOUTUBE_API_KEY fallback.
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const WRITE_SCOPE = 'https://www.googleapis.com/auth/youtube';   // Stream info editor: update the live broadcast's title/category

function createYouTubeAuth({ cfg, store, tips, fetchImpl = globalThis.fetch, cr }) {
  const g = () => cfg.googleOAuth || {};
  const enabled = () => !!(g().clientId && g().clientSecret);
  const tokenUrl = () => cfg.googleTokenUrl || GOOGLE_TOKEN;
  const access = new Map();   // uid -> { token, exp }
  const oauthRec = (uid) => { const s = tips.readSecret(uid, 'youtube_oauth'); if (!s) return null; try { return JSON.parse(s); } catch { return null; } };
  function authorizeUrl({ state, redirectUri }) {
    const u = new URL(cfg.googleAuthUrl || GOOGLE_AUTH);
    u.search = new URLSearchParams({ client_id: g().clientId, redirect_uri: redirectUri, response_type: 'code', scope: `${SCOPE} ${WRITE_SCOPE}`, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state }).toString();
    return u.toString();
  }
  async function tokenPost(form) {
    const r = await fetchImpl(tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`Google token error ${r.status} ${String(j.error || '').slice(0, 40)}`), { code: j.error });
    return j;
  }
  async function exchangeRaw(code, redirectUri) {
    const j = await tokenPost({ code, client_id: g().clientId, client_secret: g().clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' });
    const r = await fetchImpl(`${cfg.youtubeApiBase || 'https://www.googleapis.com/youtube/v3'}/channels?part=id,snippet&mine=true`, { headers: { Authorization: `Bearer ${j.access_token}` }, signal: AbortSignal.timeout(10000) });
    const c = await r.json().catch(() => ({})); const ch = r.ok && c.items && c.items[0];
    return { j, id: ch && /^UC[\w-]{20,24}$/.test(String(ch.id)) ? String(ch.id) : '', name: ch && ch.snippet ? String(ch.snippet.customUrl || ch.snippet.title || '').replace(/^@/, '') : '' };
  }
  async function exchange(uid, code, redirectUri) { const r = await exchangeRaw(code, redirectUri); saveTokens(uid, r); return r; }
  function saveTokens(uid, { j }) {
    const prev = oauthRec(uid);
    const refresh = j.refresh_token || (prev && prev.refresh_token);
    if (!refresh) throw new Error('Google did not return a refresh token');
    const exp = Date.now() + (Number(j.expires_in) || 3600) * 1000 - 5 * 60e3;
    store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({ refresh_token: refresh, at: Date.now(), expires_at: exp, scope: String(j.scope || (prev && prev.scope) || '').slice(0, 500) }), `u${uid}:youtube_oauth`));
    if (j.access_token) access.set(uid, { token: j.access_token, exp });
  }
  async function bearer(uid) {
    const a = access.get(uid); if (a && a.exp > Date.now()) return a.token;
    const rec = oauthRec(uid); if (!rec) return null;
    if (rec.broker) {
      const res = await fetchImpl(String(rec.broker.origin).replace(/\/+$/, '') + '/auth/desktop/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ platform: 'youtube', device_id: rec.broker.device_id, device_secret: rec.broker.device_secret }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (j.needs_reauth === true) store.deleteIntegration(uid, 'youtube_oauth');
        else if (rec.access_token) {
          access.set(uid, { token: rec.access_token, exp: Date.now() + 60e3 });
          return rec.access_token;
        }
        throw Object.assign(new Error(j.error || 'YouTube refresh failed'), { needs_reauth: j.needs_reauth === true });
      }
      access.set(uid, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60e3 });
      return j.access_token;
    }
    try {
      const j = await tokenPost({ refresh_token: rec.refresh_token, client_id: g().clientId, client_secret: g().clientSecret, grant_type: 'refresh_token' });
      const exp = Date.now() + (Number(j.expires_in) || 3600) * 1000 - 5 * 60e3;
      const prev = oauthRec(uid) || {};
      store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({ ...prev, refresh_token: j.refresh_token || prev.refresh_token, expires_at: exp }), `u${uid}:youtube_oauth`));
      access.set(uid, { token: j.access_token, exp });
      return j.access_token;
    } catch (e) { if (e.code === 'invalid_grant') throw Object.assign(e, { needs_reauth: true }); throw e; }
  }
  // -> { mode: 'oauth'|'user_key'|'server_key'|null, label }
  function mode(uid) {
    const saved = oauthRec(uid);
    if (saved && (enabled() || saved.broker)) return 'oauth';
    if (tips.readSecret(uid, 'youtube_key')) return 'user_key';
    if (cfg.youtubeServerKey) return 'server_key';
    return null;
  }
  // credentials for one API call: { bearer } or { key }
  async function creds(uid) {
    const m = mode(uid);
    if (m === 'oauth') return { bearer: await bearer(uid) };
    if (m === 'user_key') return { key: tips.readSecret(uid, 'youtube_key') };
    if (m === 'server_key') return { key: cfg.youtubeServerKey };
    return null;
  }
  async function revoke(uid) { const rec = oauthRec(uid); store.deleteIntegration(uid, 'youtube_oauth'); access.delete(uid);
    if (rec) fetchImpl(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(rec.refresh_token)}`, { method: 'POST', signal: AbortSignal.timeout(10000) }).catch(() => {}); }
  const canWrite = (uid) => { const r = oauthRec(uid); return !!(r && String(r.scope || '').split(/\s+/).includes(WRITE_SCOPE)); };
  const expiry = (uid) => { const a = access.get(uid); if (a) return a.exp; const r = oauthRec(uid); return r && r.expires_at || 0; };
  return { exchangeRaw, saveTokens, enabled, authorizeUrl, exchange, creds, mode, revoke, bearer, expiry, invalidate: (uid) => access.delete(uid), canWrite };
}
module.exports = { createYouTubeAuth, SCOPE, WRITE_SCOPE };
