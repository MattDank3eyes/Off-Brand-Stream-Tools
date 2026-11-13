'use strict';
// One refresh for each platform whose login can expire. A click refreshes that token only.
// It does not disconnect the account and it does not stop chat or a live send on the others.
const H = require('./http');

const PLATFORMS = ['kick', 'twitch', 'youtube', 'x', 'rumble'];

function phrase(row) {
  if (!row || row.state === 'not_connected') return 'not connected';
  if (row.state === 'needs_reconnect') return 'needs reconnect';
  if (row.state === 'error') return row.error ? 'key failed' : 'needs reconnect';
  if (row.expiresAt) {
    const min = Math.round((row.expiresAt - Date.now()) / 60000);
    if (min <= 0) return 'needs reconnect';
    if (min < 60) return `connected, expires in ${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `connected, expires in ${h} h ${m} min` : `connected, expires in ${h} h`;
  }
  return 'connected';
}

function install(ctx) {
  const local = !!(ctx.cfg && ctx.cfg.local);
  function reconnect(platform) {
    if (platform === 'rumble') return { href: '/settings#rumble', desktopBegin: '' };
    if (local) return { href: '/settings#' + platform, desktopBegin: '/auth/desktop/begin?platform=' + platform };
    return { href: '/settings/' + platform + '/connect', desktopBegin: '' };
  }
  async function one(uid, platform) {
    if (platform === 'x') {
      const xa = ctx.xAuth;
      if (!xa || !xa.account(uid)) return { platform, state: 'not_connected' };
      const st = xa.state(uid);
      if (st.state === 'needs_reconnect') return { platform, state: 'needs_reconnect', label: phrase({ state: 'needs_reconnect' }), ...reconnect('x') };
      return { platform, state: st.state === 'not_connected' ? 'not_connected' : 'connected', expiresAt: xa.expiry ? xa.expiry(uid) : 0, detail: st.label, ...reconnect('x') };
    }
    if (platform === 'twitch') {
      const tw = ctx.twitchAuth;
      const acct = tw && tw.account(uid);
      if (!acct) return { platform, state: 'not_connected' };
      if (tw.authFailure && tw.authFailure(uid)) return { platform, state: 'needs_reconnect', authFailed: true, ...reconnect('twitch') };
      return { platform, state: 'connected', expiresAt: tw.expiry ? tw.expiry(uid) : (acct.expires_at || 0), ...reconnect('twitch') };
    }
    if (platform === 'youtube') {
      const yt = ctx.youtubeAuth;
      if (!yt || yt.mode(uid) !== 'oauth') return { platform, state: 'not_connected' };
      return { platform, state: 'connected', expiresAt: yt.expiry ? yt.expiry(uid) : 0, ...reconnect('youtube') };
    }
    if (platform === 'kick') {
      const acct = ctx.chat && ctx.chat.chatStore && ctx.chat.chatStore.getKick(uid);
      if (!acct) return { platform, state: 'not_connected' };
      let expiresAt = 0;
      try {
        const t = JSON.parse(ctx.cr.decrypt(acct.token_enc, `u${uid}:kick`));
        expiresAt = t.expires_at || 0;
      } catch { return { platform, state: 'needs_reconnect', ...reconnect('kick') }; }
      return { platform, state: 'connected', expiresAt, ...reconnect('kick') };
    }
    if (platform === 'rumble') {
      const p = ctx.pollers && ctx.pollers.status(uid);
      if (!p || p.state === 'not_configured') return { platform, state: 'not_connected' };
      if (p.state === 'error' || (p.consecutiveErrors || 0) >= 3) return { platform, state: 'needs_reconnect', error: p.lastError || '', ...reconnect('rumble') };
      return { platform, state: 'connected', ...reconnect('rumble') };
    }
    return { platform, state: 'not_connected' };
  }
  async function status(uid) {
    const out = {};
    for (const platform of PLATFORMS) {
    const row = await one(uid, platform);
    row.label = row.authFailed ? 'Reconnect Twitch.' : phrase(row);
    out[platform] = row;
    }
    return out;
  }
  async function refresh(uid, platform) {
    if (!PLATFORMS.includes(platform)) return { ok: false, error: 'Unknown platform.' };
    try {
      if (platform === 'x' && ctx.xAuth) { await ctx.xAuth.bearer(uid); }
      else if (platform === 'twitch' && ctx.twitchAuth) { ctx.twitchAuth.invalidate(uid); await ctx.twitchAuth.bearer(uid); }
      else if (platform === 'youtube' && ctx.youtubeAuth && ctx.youtubeAuth.mode(uid) === 'oauth') { ctx.youtubeAuth.invalidate(uid); await ctx.youtubeAuth.bearer(uid); }
      else if (platform === 'kick' && ctx.chat && ctx.chat.refreshKick) { const r = await ctx.chat.refreshKick(uid); if (r.state === 'needs_reconnect') throw Object.assign(new Error(r.error || 'Kick needs a reconnect'), { needs_reauth: true }); }
      else if (platform === 'rumble' && ctx.pollers) {
        const p = ctx.pollers.status(uid);
        if (!p || p.state === 'not_configured') return { ok: false, state: 'not_connected', needsReconnect: false };
        if (p.state === 'error') throw Object.assign(new Error(p.lastError || 'The Rumble key failed'), { needs_reauth: true });
      }
    } catch (e) {
      const row = await one(uid, platform);
      return { ok: false, platform, state: 'needs_reconnect', needsReconnect: true, label: 'needs reconnect', error: e.message, href: row.href, desktopBegin: row.desktopBegin };
    }
    const row = await one(uid, platform);
    row.label = phrase(row);
    return { ok: row.state === 'connected', ...row, needsReconnect: row.state === 'needs_reconnect' };
  }
  ctx.addRoutes({
    async 'GET /api/connections'(req, res) {
      const u = ctx.auth.currentUser(req); if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, { platforms: await status(u.id) }, { 'Cache-Control': 'no-store' });
    },
    async 'POST /api/connections/refresh'(req, res) {
      const u = ctx.auth.currentUser(req); if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!ctx.auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      let body = {}; try { body = await H.readJson(req); } catch { body = {}; }
      const platform = String(body.platform || '');
      H.json(res, 200, await refresh(u.id, platform), { 'Cache-Control': 'no-store' });
    },
  });
  const timer = setInterval(() => {
    const ids = new Set();
    try { if (ctx.xAuth) for (const row of ctx.xAuth.accounts()) ids.add(row.user_id); } catch { /* ignore */ }
    for (const uid of ids) {
      ctx.xAuth.bearer(uid).catch(() => {});
    }
  }, 60e3);
  if (timer.unref) timer.unref();
  return { status, refresh, phrase, stop: () => clearInterval(timer) };
}

module.exports = { install, phrase, PLATFORMS };
