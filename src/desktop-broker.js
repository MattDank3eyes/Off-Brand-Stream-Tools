'use strict';
const crypto = require('crypto');
const { newToken, sha256hex, safeEqual } = require('./crypto');

const PLATFORMS = ['kick', 'twitch', 'youtube', 'x', 'account'];
const TTL_MS = 10 * 60 * 1000;
const CODE_MS = 2 * 60 * 1000;

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function safeDesktopReturn(value) {
  const s = String(value || '');
  if (!s || s.length > 512 || s.includes('\\') || /[\r\n]/.test(s)) return '';
  let u;
  try { u = new URL(s, 'http://127.0.0.1'); } catch { return ''; }
  if (u.origin !== 'http://127.0.0.1' || u.username || u.password) return '';
  if (u.pathname !== '/auth/desktop/go') return '';
  return u.pathname + u.search;
}

function loopback(port, code, state) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return '';
  const u = new URL(`http://127.0.0.1:${n}/auth/desktop/callback`);
  u.searchParams.set('code', code);
  u.searchParams.set('state', state);
  return u.href;
}

function createDesktopBroker(ctx) {
  const { cfg, store, cr } = ctx;
  const handoffs = new Map();
  const codes = new Map();

  function purge(now = Date.now()) {
    for (const [k, v] of handoffs) if (v.exp < now) handoffs.delete(k);
    for (const [k, v] of codes) if (v.exp < now) codes.delete(k);
  }

  function deviceKey(platform, deviceId) {
    return `desktop_${platform}_${deviceId}`;
  }

  function readDevice(userId, platform, deviceId) {
    const row = store.getIntegration(userId, deviceKey(platform, deviceId));
    if (!row) return null;
    try { return JSON.parse(cr.decrypt(row.secret_enc, `desktop:${userId}:${platform}:${deviceId}`)); }
    catch { return null; }
  }

  function writeDevice(userId, rec) {
    store.putIntegration(userId, deviceKey(rec.platform, rec.deviceId), cr.encrypt(JSON.stringify(rec), `desktop:${userId}:${rec.platform}:${rec.deviceId}`));
  }

  function dropDevice(userId, platform, deviceId) {
    store.deleteIntegration(userId, deviceKey(platform, deviceId));
  }

  function findDevice(platform, deviceId) {
    const ids = store.usersWithIntegration(deviceKey(platform, deviceId));
    for (const userId of ids) {
      const rec = readDevice(userId, platform, deviceId);
      if (rec) return { userId, rec };
    }
    return null;
  }

  function mockAccount(platform) {
    if (platform === 'kick') return { id: '4242', login: 'Dank' };
    if (platform === 'twitch') return { id: '99', login: 'dankc' };
    if (platform === 'x') return { id: '123456', login: 'dankx' };
    return { id: 'UCaaaaaaaaaaaaaaaaaaaaaa', login: 'DankYT' };
  }

  function readJsonSecret(userId, kind) {
    if (!ctx.tips || !ctx.tips.readSecret) return null;
    const raw = ctx.tips.readSecret(userId, kind);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  function mintDevice(userId, platform, refreshToken, account, scope) {
    const deviceId = newToken(18);
    const deviceSecret = newToken(24);
    writeDevice(userId, {
      platform, deviceId, secretHash: sha256hex(deviceSecret),
      refresh_token: refreshToken, account, scope: scope || '',
    });
    return { device_id: deviceId, device_secret: deviceSecret };
  }

  function startHosted({ platform, desktopState, challenge, port, userId }) {
    purge();
    if (!PLATFORMS.includes(platform)) throw Object.assign(new Error('Unknown platform.'), { status: 400 });
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(String(desktopState || ''))) throw Object.assign(new Error('Missing state.'), { status: 400 });
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(String(challenge || ''))) throw Object.assign(new Error('Missing PKCE challenge.'), { status: 400 });
    const id = newToken(24);
    const platformPkce = pkcePair();
    handoffs.set(id, {
      id, platform, desktopState, challenge, port: Number(port), userId,
      platformVerifier: platformPkce.verifier, platformChallenge: platformPkce.challenge,
      exp: Date.now() + TTL_MS,
    });
    return { id, platformPkce };
  }

  function handoff(id) {
    purge();
    return handoffs.get(id) || null;
  }

  async function exchange(entry, providerCode) {
    if (cfg.desktopOAuthMock) {
      const account = mockAccount(entry.platform);
      return {
        access_token: `mock-access-${entry.platform}`,
        refresh_token: `mock-refresh-${entry.platform}-${entry.userId}`,
        expires_in: 3600,
        account,
        scope: 'mock',
      };
    }
    if (entry.platform === 'kick') {
      const tok = await ctx.chat.kickApi.exchangeCode(providerCode, entry.platformVerifier);
      const me = await ctx.chat.kickApi.me(tok.access_token);
      return { access_token: tok.access_token, refresh_token: tok.refresh_token, expires_in: Math.max(60, Math.round((tok.expires_at - Date.now()) / 1000)), account: { id: String(me.userId), login: me.name }, scope: tok.scope || '' };
    }
    if (entry.platform === 'twitch') {
      const redirectUri = `${cfg.publicUrl}/auth/twitch/callback`;
      const r = await ctx.twitchAuth.exchangeRaw(providerCode, redirectUri);
      return { access_token: r.j.access_token, refresh_token: r.j.refresh_token, expires_in: Number(r.j.expires_in) || 3600, account: { id: r.id, login: r.name }, scope: (r.v.scopes || []).join(' ') };
    }
    if (entry.platform === 'x') {
      const redirectUri = `${cfg.publicUrl}/settings/x/callback`;
      return ctx.xAuth.exchangeCode(providerCode, entry.platformVerifier, redirectUri);
    }
    const redirectUri = `${cfg.publicUrl}/auth/youtube/callback`;
    const r = await ctx.youtubeAuth.exchangeRaw(providerCode, redirectUri);
    return { access_token: r.j.access_token, refresh_token: r.j.refresh_token, expires_in: Number(r.j.expires_in) || 3600, account: { id: r.id, login: r.name }, scope: r.j.scope || '' };
  }

  async function finish(entry, providerCode) {
    const got = await exchange(entry, providerCode);
    if (!got.refresh_token) throw Object.assign(new Error('The platform did not return a refresh token.'), { status: 502 });
    const deviceId = newToken(18);
    const deviceSecret = newToken(24);
    const rec = {
      platform: entry.platform,
      deviceId,
      secretHash: sha256hex(deviceSecret),
      refresh_token: got.refresh_token,
      account: got.account,
      scope: got.scope || '',
    };
    writeDevice(entry.userId, rec);
    let relayToken = '';
    if (entry.platform === 'kick' && ctx.chat && ctx.chat.chatStore && ctx.chat.chatStore.newRelayToken) {
      try { relayToken = ctx.chat.chatStore.newRelayToken(entry.userId); } catch { relayToken = ''; }
    }
    const code = newToken(24);
    codes.set(code, {
      code, challenge: entry.challenge, desktopState: entry.desktopState, exp: Date.now() + CODE_MS,
      userId: entry.userId, platform: entry.platform, deviceId, deviceSecret, relayToken,
      access_token: got.access_token, expires_in: got.expires_in, account: got.account, scope: got.scope || '',
    });
    handoffs.delete(entry.id);
    const back = loopback(entry.port, code, entry.desktopState);
    if (!back) throw Object.assign(new Error('The desktop port is not a loopback port.'), { status: 400 });
    return back;
  }

  function finishAccount(entry, user) {
    if (!entry || entry.platform !== 'account') throw Object.assign(new Error('That desktop sign-in expired.'), { status: 400 });
    if (!user || !user.username) throw Object.assign(new Error('Log in on the website first.'), { status: 401 });
    const deviceId = newToken(18);
    const deviceSecret = newToken(24);
    const account = { id: String(user.id), login: String(user.username) };
    const ttl = (Number(cfg.sessionDays) || 90) * 864e5;
    writeDevice(entry.userId, {
      platform: 'account',
      deviceId,
      secretHash: sha256hex(deviceSecret),
      refresh_token: '',
      account,
      scope: 'account',
      expires_at: Date.now() + ttl,
      seen_at: Date.now(),
    });
    const code = newToken(24);
    codes.set(code, {
      code, challenge: entry.challenge, desktopState: entry.desktopState, exp: Date.now() + CODE_MS,
      userId: entry.userId, platform: 'account', deviceId, deviceSecret, relayToken: '',
      access_token: '', expires_in: Math.round(ttl / 1000), account, scope: 'account',
    });
    handoffs.delete(entry.id);
    const back = loopback(entry.port, code, entry.desktopState);
    if (!back) throw Object.assign(new Error('The desktop port is not a loopback port.'), { status: 400 });
    return back;
  }

  function redeem({ code, verifier, state }) {
    purge();
    const row = codes.get(String(code || ''));
    if (!row) throw Object.assign(new Error('That sign-in code has expired.'), { status: 400 });
    codes.delete(row.code);
    if (row.exp < Date.now()) throw Object.assign(new Error('That sign-in code has expired.'), { status: 400 });
    if (row.desktopState !== state) throw Object.assign(new Error('State did not match.'), { status: 400 });
    const challenge = crypto.createHash('sha256').update(String(verifier || '')).digest('base64url');
    if (!safeEqual(challenge, row.challenge)) throw Object.assign(new Error('PKCE verifier did not match.'), { status: 400 });
    return {
      platform: row.platform,
      account: row.account,
      access_token: row.access_token,
      expires_in: row.expires_in,
      scope: row.scope,
      device_id: row.deviceId,
      device_secret: row.deviceSecret,
      relay_token: row.relayToken || '',
    };
  }

  async function refresh(body) {
    const platform = body.platform;
    const deviceId = body.deviceId || body.device_id;
    const deviceSecret = body.deviceSecret || body.device_secret;
    const found = findDevice(platform, deviceId);
    if (!found || !safeEqual(sha256hex(String(deviceSecret || '')), found.rec.secretHash)) {
      throw Object.assign(new Error('This desktop is not connected.'), { status: 401 });
    }
    const rec = found.rec;
    if (platform === 'account') {
      const ttl = (Number(cfg.sessionDays) || 90) * 864e5;
      if (rec.expires_at && rec.expires_at < Date.now()) {
        dropDevice(found.userId, platform, deviceId);
        throw Object.assign(new Error('This desktop link expired. Log in again.'), { status: 401, needs_reauth: true });
      }
      if (!rec.seen_at || Date.now() - rec.seen_at >= 3600e3) {
        rec.seen_at = Date.now();
        rec.expires_at = Date.now() + ttl;
        writeDevice(found.userId, rec);
      }
      const left = Math.max(60, Math.round(((rec.expires_at || (Date.now() + ttl)) - Date.now()) / 1000));
      return { access_token: '', expires_in: left, account: rec.account };
    }
    if (cfg.desktopOAuthMock || String(rec.refresh_token || '').startsWith('mock-refresh-')) {
      return { access_token: `mock-access-${platform}-${Date.now()}`, expires_in: 3600, account: rec.account };
    }
    try {
      if (platform === 'kick') {
        const tok = await ctx.chat.kickApi.refresh(rec.refresh_token);
        rec.refresh_token = tok.refresh_token || rec.refresh_token;
        writeDevice(found.userId, rec);
        return { access_token: tok.access_token, expires_in: Math.max(60, Math.round((tok.expires_at - Date.now()) / 1000)), account: rec.account };
      }
      if (platform === 'twitch') {
        const body = new URLSearchParams({ client_id: cfg.twitchOAuth.clientId, client_secret: cfg.twitchOAuth.clientSecret, grant_type: 'refresh_token', refresh_token: rec.refresh_token });
        const r = await ctx.fetchImpl(cfg.twitchTokenUrl || 'https://id.twitch.tv/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error('Twitch refused the refresh.'), { status: r.status, needs_reauth: r.status === 400 || r.status === 401 });
        if (j.refresh_token) rec.refresh_token = j.refresh_token;
        writeDevice(found.userId, rec);
        return { access_token: j.access_token, expires_in: Number(j.expires_in) || 3600, account: rec.account };
      }
      if (platform === 'x') {
        const j = await ctx.xAuth.refreshForDevice(found.userId);
        if (j.refresh_token) rec.refresh_token = j.refresh_token;
        writeDevice(found.userId, rec);
        return { access_token: j.access_token, expires_in: Number(j.expires_in) || 7200, account: rec.account };
      }
      const body = new URLSearchParams({ client_id: cfg.googleOAuth.clientId, client_secret: cfg.googleOAuth.clientSecret, grant_type: 'refresh_token', refresh_token: rec.refresh_token });
      const r = await ctx.fetchImpl(cfg.googleTokenUrl || 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error('Google refused the refresh.'), { status: r.status, needs_reauth: j.error === 'invalid_grant' });
      writeDevice(found.userId, rec);
      return { access_token: j.access_token, expires_in: Number(j.expires_in) || 3600, account: rec.account };
    } catch (e) {
      if (e.needs_reauth || e.status === 400 || e.status === 401 || e.status === 403) {
        dropDevice(found.userId, platform, deviceId);
        throw Object.assign(new Error('The platform revoked this connection. Connect again.'), { status: 401, needs_reauth: true });
      }
      throw e;
    }
  }

  async function handoffPlatform(userId, platform, refreshToken, account, scope, extra) {
    if (!refreshToken) return null;
    const dev = mintDevice(userId, platform, refreshToken, account, scope);
    try {
      const fresh = await refresh({ platform, device_id: dev.device_id, device_secret: dev.device_secret });
      return {
        ...dev,
        access_token: fresh.access_token || '',
        expires_in: fresh.expires_in || 3600,
        scope: scope || '',
        account,
        ...(extra || {}),
      };
    } catch (e) {
      if (e.needs_reauth) return { needs_reauth: true, account };
      return { ...dev, access_token: '', expires_in: 60, scope: scope || '', account, ...(extra || {}) };
    }
  }

  async function shareConnections(userId) {
    const platforms = {};
    const kickRow = ctx.chat && ctx.chat.chatStore && ctx.chat.chatStore.getKick(userId);
    if (kickRow) {
      try {
        const tok = JSON.parse(ctx.cr.decrypt(kickRow.token_enc, `u${userId}:kick`));
        const account = { id: String(kickRow.broadcaster_user_id), login: kickRow.username || '' };
        let relay = '';
        try { relay = ctx.tips.readSecret(userId, 'kick_relay') || ''; } catch { relay = ''; }
        const row = await handoffPlatform(userId, 'kick', tok.broker ? '' : tok.refresh_token, account, tok.scope || kickRow.scopes || '', relay ? { relay_token: relay } : {});
        if (row) platforms.kick = row;
      } catch { }
    }
    const tw = readJsonSecret(userId, 'twitch_oauth');
    if (tw && tw.refresh_token && !tw.broker) {
      const clientId = cfg.twitchOAuth && cfg.twitchOAuth.clientId ? String(cfg.twitchOAuth.clientId) : '';
      const row = await handoffPlatform(userId, 'twitch', tw.refresh_token, { id: String(tw.user_id || ''), login: tw.login || '' }, Array.isArray(tw.scopes) ? tw.scopes.join(' ') : String(tw.scopes || ''), clientId ? { client_id: clientId } : {});
      if (row) platforms.twitch = row;
    }
    const yt = readJsonSecret(userId, 'youtube_oauth');
    if (yt && yt.refresh_token && !yt.broker) {
      const row = await handoffPlatform(userId, 'youtube', yt.refresh_token, { id: String(yt.channel_id || ''), login: yt.login || '' }, yt.scope || '');
      if (row) platforms.youtube = row;
    }
    const x = ctx.xAuth && ctx.xAuth.desktopExport && ctx.xAuth.desktopExport(userId);
    if (x && x.refresh_token && x.id) {
      const account = { id: String(x.id), login: x.login || '' };
      let current = x;
      let access = x.access_token || '';
      const mock = cfg.desktopOAuthMock || String(x.refresh_token).startsWith('mock-refresh-');
      if (!mock && ctx.xAuth.bearer) {
        try {
          const tok = await ctx.xAuth.bearer(userId);
          if (tok) access = tok;
        } catch { }
        current = ctx.xAuth.desktopExport(userId) || x;
      }
      if (current.refresh_token && current.id) {
        const row = mock
          ? await handoffPlatform(userId, 'x', current.refresh_token, account, current.scope || '')
          : Object.assign(mintDevice(userId, 'x', current.refresh_token, account, current.scope || x.scope || ''), {
            access_token: access || current.access_token || '',
            expires_in: current.expires_in || 7200,
            scope: current.scope || x.scope || '',
            account,
          });
        if (row && row.device_id && row.account && !row.needs_reauth) platforms.x = row;
      }
    }
    let rumble = '';
    try { rumble = ctx.tips.readSecret(userId, 'rumble') || ''; } catch { rumble = ''; }
    if (rumble) platforms.rumble = { rumble_url: rumble };
    return { platforms };
  }

  function revoke(body) {
    const platform = body.platform;
    const deviceId = body.deviceId || body.device_id;
    const deviceSecret = body.deviceSecret || body.device_secret;
    const found = findDevice(platform, deviceId);
    if (!found || !safeEqual(sha256hex(String(deviceSecret || '')), found.rec.secretHash)) return false;
    dropDevice(found.userId, platform, deviceId);
    return true;
  }

  function accountUserId(body) {
    const deviceId = body.deviceId || body.device_id;
    const deviceSecret = body.deviceSecret || body.device_secret;
    const found = findDevice('account', deviceId);
    if (!found || !safeEqual(sha256hex(String(deviceSecret || '')), found.rec.secretHash)) {
      throw Object.assign(new Error('This desktop is not connected.'), { status: 401 });
    }
    const rec = found.rec;
    if (rec.expires_at && rec.expires_at < Date.now()) {
      dropDevice(found.userId, 'account', deviceId);
      throw Object.assign(new Error('This desktop link expired. Log in again.'), { status: 401, needs_reauth: true });
    }
    return found.userId;
  }

  return { pkcePair, startHosted, handoff, finish, finishAccount, redeem, refresh, revoke, shareConnections, accountUserId, PLATFORMS };
}

module.exports = { createDesktopBroker, pkcePair, loopback, safeDesktopReturn, PLATFORMS };
