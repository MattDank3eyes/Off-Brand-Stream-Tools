'use strict';
const H = require('../http');
const { pkcePair, safeDesktopReturn } = require('../desktop-broker');

const { validateRumbleUrl } = require('../validate');
const PLATFORMS = new Set(['kick', 'twitch', 'youtube', 'x', 'account']);

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(Object.assign(new Error('Expected JSON.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

module.exports = function desktopOauthRoutes(ctx) {
  const { cfg, store, cr, auth } = ctx;
  const broker = ctx.desktopBroker;
  const localPending = new Map();
  const hosted = () => String(cfg.hostedOrigin || '').replace(/\/+$/, '');

  function saveLocal(platform, body) {
    const uid = ctx.localUserId;
    const brokerRec = {
      origin: hosted(),
      device_id: body.device_id,
      device_secret: body.device_secret,
      platform,
    };
    const access = {
      access_token: body.access_token,
      expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
      scope: body.scope || '',
      broker: brokerRec,
      refresh_token: '',
    };
    if (platform === 'account') {
      const ttl = (Number(cfg.sessionDays) || 90) * 864e5;
      store.putIntegration(uid, 'offbrand_account', cr.encrypt(JSON.stringify({
        id: String(body.account.id),
        login: body.account.login,
        expires_at: Date.now() + ttl,
        seen_at: Date.now(),
        broker: brokerRec,
      }), `u${uid}:offbrand_account`));
      return;
    }
    if (platform === 'kick' && ctx.chat) {
      ctx.chat.chatStore.putKick({
        user_id: uid,
        broadcaster_user_id: Number(body.account.id),
        username: body.account.login,
        scopes: body.scope || '',
        token_enc: cr.encrypt(JSON.stringify(access), `u${uid}:kick`),
      });
      if (body.relay_token) store.putIntegration(uid, 'kick_relay', cr.encrypt(body.relay_token, `u${uid}:kick_relay`));
      return;
    }
    if (platform === 'twitch') {
      store.putIntegration(uid, 'twitch_oauth', cr.encrypt(JSON.stringify({
        refresh_token: '',
        user_id: String(body.account.id),
        login: body.account.login,
        scopes: String(body.scope || '').split(/\s+/).filter(Boolean),
        broker: brokerRec,
        access_token: body.access_token,
        expires_at: access.expires_at,
        client_id: /^[A-Za-z0-9]{10,80}$/.test(String(body.client_id || '')) ? String(body.client_id) : '',
      }), `u${uid}:twitch_oauth`));
      return;
    }
    if (platform === 'x' && ctx.xAuth && ctx.xAuth.importDesktop) {
      ctx.xAuth.importDesktop(uid, { ...body, origin: hosted() });
      return;
    }
    if (platform === 'rumble') {
      const v = validateRumbleUrl(body.rumble_url, cfg);
      if (v.error) return;
      store.putIntegration(uid, 'rumble', cr.encrypt(v.value, `u${uid}:rumble`));
      if (ctx.pollers) ctx.pollers.syncUser(uid);
      return;
    }
    store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({
      refresh_token: '',
      at: Date.now(),
      scope: body.scope || '',
      channel_id: body.account.id,
      login: body.account.login,
      broker: brokerRec,
      access_token: body.access_token,
      expires_at: access.expires_at,
    }), `u${uid}:youtube_oauth`));
  }

  async function brokerFetch(path, body) {
    const r = await ctx.fetchImpl(hosted() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'The website refused the desktop sign-in.'), { status: r.status, needs_reauth: !!j.needs_reauth });
    return j;
  }

  function readAccount(uid) {
    const raw = ctx.tips.readSecret(uid, 'offbrand_account');
    if (!raw) return null;
    try {
      const j = JSON.parse(raw);
      if (!j || !j.login) return null;
      if (j.expires_at && j.expires_at < Date.now()) {
        store.deleteIntegration(uid, 'offbrand_account');
        return null;
      }
      return j;
    } catch { return null; }
  }

  async function slideAccount(uid) {
    const j = readAccount(uid);
    if (!j) return null;
    if (j.seen_at && Date.now() - j.seen_at < 3600e3) return j;
    j.seen_at = Date.now();
    j.expires_at = Date.now() + (Number(cfg.sessionDays) || 90) * 864e5;
    store.putIntegration(uid, 'offbrand_account', cr.encrypt(JSON.stringify(j), `u${uid}:offbrand_account`));
    if (!j.broker || !j.broker.device_id) return j;
    try {
      await brokerFetch('/auth/desktop/refresh', { platform: 'account', device_id: j.broker.device_id, device_secret: j.broker.device_secret });
    } catch (e) {
      if (e.needs_reauth || e.status === 401) {
        store.deleteIntegration(uid, 'offbrand_account');
        return null;
      }
    }
    return j;
  }

  ctx.accountLink = { read: readAccount, slide: slideAccount };

  ctx.refreshDesktop = async (platform, record) => {
    const b = record && record.broker;
    if (!b) return null;
    try {
      const j = await brokerFetch('/auth/desktop/refresh', { platform, device_id: b.device_id, device_secret: b.device_secret });
      return j;
    } catch (e) {
      if (e.needs_reauth || e.status === 401) {
        if (platform === 'kick' && ctx.chat) ctx.chat.chatStore.deleteKick(ctx.localUserId);
        else if (platform === 'x' && ctx.xAuth && ctx.xAuth.drop) ctx.xAuth.drop(ctx.localUserId);
        else if (platform === 'twitch' || platform === 'youtube' || platform === 'account') {
          store.deleteIntegration(ctx.localUserId, platform === 'twitch' ? 'twitch_oauth' : platform === 'youtube' ? 'youtube_oauth' : 'offbrand_account');
        }
        e.needs_reauth = true;
      }
      throw e;
    }
  };

  return {
    async 'GET /auth/desktop/begin'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      if (!cfg.local) return H.json(res, 404, { error: 'Desktop connect starts on the desktop app.' });
      const platform = String(req.query.get('platform') || '');
      if (!PLATFORMS.has(platform)) return H.json(res, 400, { error: 'Unknown platform.' });
      const { verifier, challenge } = pkcePair();
      const state = require('../crypto').newToken(24);
      const port = ctx.server.address().port;
      localPending.set(state, { verifier, platform, exp: Date.now() + 10 * 60 * 1000 });
      cfg.logger.info(`desktop connect begin ${platform}`);
      const url = new URL(`/auth/desktop/go`, hosted());
      url.searchParams.set('desktop', '1');
      url.searchParams.set('platform', platform);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('port', String(port));
      if ((req.headers.accept || '').includes('application/json')) return H.json(res, 200, { url: url.href, state });
      return H.redirect(res, url.href);
    },
    async 'GET /auth/desktop/callback'(req, res) {
      if (!cfg.local) { const u = ctx.requireUser(req, res); if (!u) return; return H.json(res, 404, { error: 'not found' }); }
      const state = String(req.query.get('state') || '');
      const pending = localPending.get(state);
      localPending.delete(state);
      if (!pending || pending.exp < Date.now()) return H.html(res, 400, 'That sign-in expired. Press Connect again.');
      try {
        const body = await brokerFetch('/auth/desktop/token', { code: req.query.get('code') || '', verifier: pending.verifier, state });
        saveLocal(pending.platform, body);
        cfg.logger.info(`desktop connect ${pending.platform} as ${body.account && body.account.login}`);
      } catch (e) {
        cfg.logger.warn(`desktop connect ${pending.platform} failed: ${e.message}`);
        return H.redirect(res, pending.platform === 'account' ? '/dashboard?linked=0' : '/settings?saved=desktop_connect_failed#' + pending.platform);
      }
      if (pending.platform === 'account') return H.redirect(res, '/dashboard?linked=1');
      return H.redirect(res, '/settings?saved=desktop_connected#' + pending.platform);
    },
    async 'GET /auth/desktop/status'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const out = {};
      if (ctx.chat) {
        const k = ctx.chat.chatStore.getKick(u.id);
        out.kick = k ? { login: k.username, id: String(k.broadcaster_user_id) } : null;
      }
      const tw = ctx.tips.readSecret(u.id, 'twitch_oauth');
      const yt = ctx.tips.readSecret(u.id, 'youtube_oauth');
      let twj = null; let ytj = null;
      try { twj = tw ? JSON.parse(tw) : null; } catch { twj = null; }
      try { ytj = yt ? JSON.parse(yt) : null; } catch { ytj = null; }
      out.twitch = twj ? { login: twj.login, id: twj.user_id } : null;
      out.youtube = ytj ? { login: ytj.login, id: ytj.channel_id } : null;
      const xrow = ctx.xAuth && ctx.xAuth.account(u.id);
      out.x = xrow ? { login: xrow.username, id: xrow.x_user_id } : null;
      out.rumble = ctx.tips.readSecret(u.id, 'rumble') ? { stored: true } : null;
      const linked = readAccount(u.id);
      out.account = linked ? { login: linked.login, id: linked.id } : null;
      return H.json(res, 200, out);
    },
    async 'GET /auth/desktop/go'(req, res) {
      const platform = String(req.query.get('platform') || '');
      if (platform === 'account') {
        if (cfg.local) return H.json(res, 404, { error: 'Open this on the website.' });
        const who = auth.currentRealUser(req);
        if (!who) {
          const next = safeDesktopReturn(req.url);
          return H.redirect(res, '/login?next=' + encodeURIComponent(next || '/auth/desktop/go'));
        }
        try {
          const started = broker.startHosted({
            platform: 'account',
            desktopState: String(req.query.get('state') || ''),
            challenge: String(req.query.get('code_challenge') || ''),
            port: req.query.get('port'),
            userId: who.id,
          });
          const entry = broker.handoff(started.id);
          return H.redirect(res, broker.finishAccount(entry, who));
        } catch (e) {
          return H.json(res, e.status || 400, { error: e.message });
        }
      }
      const u = ctx.requireUser(req, res); if (!u) return;
      if (cfg.local) return H.json(res, 404, { error: 'Open this on the website.' });
      try {
        const started = broker.startHosted({
          platform: String(req.query.get('platform') || ''),
          desktopState: String(req.query.get('state') || ''),
          challenge: String(req.query.get('code_challenge') || ''),
          port: req.query.get('port'),
          userId: u.id,
        });
        if (cfg.desktopOAuthMock) {
          const u2 = new URL('/auth/desktop/mock', H.baseUrl(req, cfg));
          u2.searchParams.set('handoff', started.id);
          return H.redirect(res, u2.href);
        }
        const entry = broker.handoff(started.id);
        if (entry.platform === 'kick') {
          if (!ctx.chat || !ctx.chat.cfg.kick.enabled) return H.html(res, 503, 'Kick is not set up on the website.');
          return H.redirect(res, ctx.chat.kickApi.authorizeUrl({ state: started.id, challenge: started.platformPkce.challenge, scopes: ['user:read', 'channel:read', 'events:subscribe', 'streamkey:read'] }));
        }
        if (entry.platform === 'twitch') {
          if (!ctx.twitchAuth.enabled()) return H.html(res, 503, 'Twitch is not set up on the website.');
          return H.redirect(res, ctx.twitchAuth.authorizeUrl({ state: started.id, redirectUri: `${H.baseUrl(req, cfg)}/auth/twitch/callback` }));
        }
        if (entry.platform === 'x') {
          if (!ctx.xAuth || !ctx.xAuth.enabled()) return H.html(res, 503, 'X is not set up on the website.');
          return H.redirect(res, ctx.xAuth.authorizeUrl({ state: started.id, challenge: started.platformPkce.challenge, redirectUri: `${H.baseUrl(req, cfg)}/settings/x/callback` }));
        }
        if (!ctx.youtubeAuth.enabled()) return H.html(res, 503, 'YouTube is not set up on the website.');
        return H.redirect(res, ctx.youtubeAuth.authorizeUrl({ state: started.id, redirectUri: `${H.baseUrl(req, cfg)}/auth/youtube/callback` }));
      } catch (e) {
        return H.json(res, e.status || 400, { error: e.message });
      }
    },
    async 'GET /auth/desktop/mock'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const entry = broker.handoff(String(req.query.get('handoff') || ''));
      if (!entry || entry.userId !== u.id) return H.html(res, 400, 'That desktop sign-in expired.');
      const path = entry.platform === 'kick' ? '/auth/kick/callback' : entry.platform === 'twitch' ? '/auth/twitch/callback' : entry.platform === 'x' ? '/settings/x/callback' : '/auth/youtube/callback';
      const back = new URL(path, H.baseUrl(req, cfg));
      back.searchParams.set('code', 'mock-approved');
      back.searchParams.set('state', entry.id);
      return H.redirect(res, back.href);
    },
    async 'POST /auth/desktop/token'(req, res) {
      let body;
      try { body = await readJson(req); } catch (e) { return H.json(res, 400, { error: e.message }); }
      try {
        const out = broker.redeem(body);
        ctx.log.info(`desktop token ${out.platform} for ${out.account && out.account.login}`);
        return H.json(res, 200, out);
      } catch (e) { return H.json(res, e.status || 400, { error: e.message }); }
    },
    async 'POST /auth/desktop/refresh'(req, res) {
      let body;
      try { body = await readJson(req); } catch (e) { return H.json(res, 400, { error: e.message }); }
      try {
        const out = await broker.refresh(body);
        return H.json(res, 200, out);
      } catch (e) { return H.json(res, e.status || 400, { error: e.message, needs_reauth: !!e.needs_reauth }); }
    },
    async 'POST /auth/desktop/revoke'(req, res) {
      let body;
      try { body = await readJson(req); } catch (e) { return H.json(res, 400, { error: e.message }); }
      const ok = broker.revoke(body);
      return H.json(res, 200, { ok });
    },
    async 'POST /auth/desktop/bundle'(req, res) {
      if (cfg.local) return H.json(res, 404, { error: 'The website exports connections. This computer imports them.' });
      if (String(req.headers['x-offbrand-desktop'] || '') !== '1') return H.json(res, 403, { error: 'refused' });
      let payload;
      try { payload = await readJson(req); } catch (e) { return H.json(res, 400, { error: e.message }); }
      let userId = null;
      const cookieUser = auth.currentUser(req);
      if (cookieUser) userId = cookieUser.id;
      else {
        const deviceId = String(payload.device_id || payload.deviceId || req.headers['x-offbrand-device-id'] || '');
        const deviceSecret = String(payload.device_secret || payload.deviceSecret || req.headers['x-offbrand-device-secret'] || '');
        if (deviceId && deviceSecret) {
          try {
            await broker.refresh({ platform: 'account', device_id: deviceId, device_secret: deviceSecret });
            userId = broker.accountUserId({ device_id: deviceId, device_secret: deviceSecret });
          } catch (e) {
            return H.json(res, e.status || 401, { error: e.message, needs_reauth: !!e.needs_reauth });
          }
        }
      }
      if (!userId) return H.json(res, 401, { error: 'Sign in on the website or send the desktop account credentials.' });
      const body = await broker.shareConnections(userId);
      const names = Object.keys(body.platforms || {});
      cfg.logger.info(`desktop bundle for user ${userId} platforms=${names.join(',') || 'none'}`);
      return H.json(res, 200, body);
    },
    async 'POST /auth/desktop/import'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      if (!cfg.local) return H.json(res, 403, { error: 'not found' });
      let body;
      try { body = await readJson(req); } catch (e) { return H.json(res, 400, { error: e.message }); }
      const platforms = body && body.platforms || {};
      const saved = [];
      for (const platform of ['kick', 'twitch', 'youtube', 'x', 'rumble']) {
        const row = platforms[platform];
        if (!row) continue;
        if (row.needs_reauth && !(row.device_id && row.account)) {
          cfg.logger.info(`desktop import skip ${platform} needs_reauth`);
          continue;
        }
        if (platform === 'rumble') {
          if (!row.rumble_url) continue;
        } else if (!row.device_id || !row.account) continue;
        saveLocal(platform, row);
        saved.push(platform);
      }
      cfg.logger.info(`desktop import saved ${saved.join(',') || 'none'}`);
      return H.json(res, 200, { ok: true, saved });
    },
    async 'POST /auth/desktop/adopt'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      if (!cfg.local) return H.json(res, 403, { error: 'not found' });
      let body;
      try { body = await readJson(req); } catch (e) { return H.json(res, 400, { error: e.message }); }
      const login = String(body.login || '').trim().slice(0, 80);
      if (!login) {
        const linked = readAccount(u.id);
        if (linked && linked.broker && linked.broker.device_id) return H.json(res, 200, { ok: true, kept: true });
        store.deleteIntegration(u.id, 'offbrand_account');
        cfg.logger.info('desktop account cleared');
        return H.json(res, 200, { ok: true, cleared: true });
      }
      const ttl = (Number(cfg.sessionDays) || 90) * 864e5;
      store.putIntegration(u.id, 'offbrand_account', cr.encrypt(JSON.stringify({
        id: 'web',
        login,
        expires_at: Date.now() + ttl,
        seen_at: Date.now(),
      }), `u${u.id}:offbrand_account`));
      cfg.logger.info(`desktop account linked as ${login}`);
      return H.json(res, 200, { ok: true, login });
    },
    async 'POST /auth/desktop/logout'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) return H.json(res, 415, { error: 'Expected a form.' });
      const f = await H.readForm(req);
      if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, 'Invalid or missing CSRF token. Reload the page and try again.');
      if (!cfg.local) return H.json(res, 404, { error: 'not found' });
      const linked = readAccount(ctx.localUserId);
      if (linked && linked.broker) {
        try {
          await brokerFetch('/auth/desktop/revoke', { platform: 'account', device_id: linked.broker.device_id, device_secret: linked.broker.device_secret });
        } catch { }
      }
      store.deleteIntegration(ctx.localUserId, 'offbrand_account');
      return H.redirect(res, '/dashboard');
    },
  };
};
