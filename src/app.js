'use strict';
// Application factory: wires config, DB, crypto, auth, routes. server.js starts it; tests embed it.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { loadConfig, validateConfig, ensureLocalSecret } = require('./config');
const { openStore } = require('./store');
const { createCrypto } = require('./crypto');
const { createAuth } = require('./auth');
const { RateLimiter } = require('./limits');
const H = require('./http');
const { errorPage } = require('./views');
const { isDesktopApp, isBroadcastRoute, isLoopback } = require('./desktop-gate');
const { createHub } = require('./hub');
const { createPollerManager } = require('./pollers');
const { createPayPal, BASES: PAYPAL_BASES } = require('./paypal');
const { createTipService } = require('./tips');
const { createMediaFiles } = require('./media');

const STATIC_DIR = path.join(__dirname, '..', 'public', 'static');
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };   // svg: built-in alert visuals (static, no scripts)
const PUBLIC_PREFIX = /^\/(static|overlay|studio|dock|ws|webhook|tip|media)\//;

function createApp(overrides = {}, env = process.env) {
  const cfg = loadConfig(env, overrides);
  ensureLocalSecret(cfg);
  validateConfig(cfg);
  const log = cfg.logger;
  const store = openStore(cfg.dbPath);
  const cr = createCrypto(cfg.appSecret, cfg.scrypt);
  const limits = {
    login: new RateLimiter(), loginFail: new RateLimiter(), signup: new RateLimiter(),
    testTip: new RateLimiter(), clientError: new RateLimiter(), webhook: new RateLimiter(), badToken: new RateLimiter(), settings: new RateLimiter(),
    tipPage: new RateLimiter(), checkout: new RateLimiter(), upload: new RateLimiter(),
  };
  const ctx = { cfg, store, cr, limits, log };
  if (cfg.local) {
    // Single local owner, auto-created. Its password hash is not a valid hash, so password login can never succeed.
    const existing = store.findUserByLogin('owner');
    ctx.localUserId = existing ? existing.id
      : store.createUser({ username: 'owner', email: 'owner@localhost.invalid', passwordHash: 'disabled', maxUsers: 0 }).user.id;
  }
  ctx.auth = createAuth(ctx);
  ctx.hub = createHub(ctx);
  ctx.pollers = createPollerManager({ ...ctx, fetchImpl: overrides.fetchImpl });
  // payment APIs: bases are overridable only from code (tests use a local mock), never from user input
  ctx.fetchImpl = overrides.paymentFetch || globalThis.fetch;
  ctx.paypal = createPayPal({ fetchImpl: ctx.fetchImpl, bases: cfg.paypalBases || PAYPAL_BASES });
  ctx.tips = createTipService(ctx);
  ctx.mediaFiles = createMediaFiles(cfg.dataDir);   // uploads: DATA_DIR/media/u<id>/<mediaId>

  ctx.desktopBroker = require('./desktop-broker').createDesktopBroker(ctx);
  const routes = {};
  const START_ROUTES = new Set(['/settings/twitch/connect', '/settings/youtube/connect', '/settings/kick/connect', '/settings/stripe/connect', '/settings/x/connect', '/settings/tiktok/connect']);
  const START_ALIASES = { '/auth/youtube/start': '/settings/youtube/connect', '/auth/twitch/start': '/settings/twitch/connect', '/auth/kick/start': '/settings/kick/connect' };
  const dynamic = [];   // [method, regex, handler(req,res,match)]
  ctx.addRoutes = (r) => Object.assign(routes, r);
  ctx.addDynamic = (method, re, fn) => dynamic.push([method, re, fn]);
  ctx.routeTable = () => ({ routes: Object.keys(routes), dynamic: dynamic.map(([m, re]) => `${m} ${re.source}`) });   // for the security test
  for (const mod of [require('./routes/auth'), require('./routes/pages'), require('./routes/overlay'), require('./routes/tips'), require('./routes/profile'), require('./routes/stripe-connect'), require('./routes/voices'), require('./routes/media'), require('./routes/alerts'), require('./routes/stats'), require('./routes/pwa'), require('./routes/desktop-oauth')]) ctx.addRoutes(mod(ctx));

  function serveStatic(req, res, name) {
    const ext = path.extname(name);
    if (!/^[a-z0-9._-]+$/i.test(name) || !TYPES[ext]) return H.json(res, 404, { error: 'not found' });
    fs.readFile(path.join(STATIC_DIR, name), (err, data) => {
      if (err) return H.json(res, 404, { error: 'not found' });
      H.send(res, 200, data, { 'Content-Type': TYPES[ext], 'Cache-Control': ext === '.js' ? 'no-store' : 'no-cache' });
    });
  }

  async function handle(req, res) {
    const secure = ctx.auth.secureFor(req);
    if (secure && cfg.cookieSecure !== false) res._hsts = true;
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return H.json(res, 400, { error: 'bad url' }); }
    const pathname = url.pathname;
    req.query = url.searchParams;
    // The desktop app's own loopback server is the studio even if the partition
    // forgot the header. The public website still requires the header, and a
    // spoofed header from a non-loopback address does not count.
    req.desktopApp = isDesktopApp(req) || (cfg.local && isLoopback(req.socket && req.socket.remoteAddress));
    try { ctx.auth.slideSession(req, res); } catch { /* a missing session is not a request failure */ }
    if (cfg.local && ctx.accountLink) {
      try { await ctx.accountLink.slide(ctx.localUserId); } catch { /* keep the saved link if the website is unreachable */ }
    }
    try {
      if (pathname === '/health') return H.json(res, 200, { ok: true, mode: cfg.mode });
      // DNS-rebinding guard for the local UI: it has no login, so only answer for loopback Host headers.
      // Token-authenticated paths (overlay, ws, webhooks) are reachable through a tunnel and stay open.
      if (cfg.local && !PUBLIC_PREFIX.test(pathname) && !LOOPBACK_HOST.test(req.headers.host || '')) {
        return H.json(res, 421, { error: 'local mode only answers on 127.0.0.1 / localhost' });
      }
      if (req.method === 'GET' && pathname.startsWith('/static/')) return serveStatic(req, res, pathname.slice(8));
      if (ctx.growth && !cfg.local && req.method === 'GET' && req.query.has('ref')) ctx.growth.rememberRef(req, res, String(req.query.get('ref')).toLowerCase().slice(0, 16));   // ?ref=<code> on any page
      if (req.method === 'GET' && isBroadcastRoute(pathname) && !req.desktopApp && ctx.auth.currentUser(req)) {
        return H.redirect(res, '/dashboard', 302);
      }
      if (ctx.team && !cfg.local && !ctx.team.gate(req, res, req.method, pathname)) return;   // team roles: server-side, every route
      // "Log in with X" buttons are plain links: GET on a connect start route runs the POST handler (postForm accepts it)
      const startPath = START_ALIASES[pathname] || pathname;   // /auth/<provider>/start = the Connect button's address
      const fn = routes[`${req.method} ${startPath}`] || (req.method === 'GET' && START_ROUTES.has(startPath) ? routes[`POST ${startPath}`] : undefined);
      if (fn) return await fn(req, res);
      for (const [method, re, h] of dynamic) {
        if (method !== req.method) continue;
        const m = re.exec(pathname);
        if (m) return await h(req, res, m);
      }
      if (req.headers.accept && req.headers.accept.includes('text/html')) return H.html(res, 404, errorPage(404, 'Not found.', ctx.auth.currentUser(req)));
      return H.json(res, 404, { error: 'not found' });
    } catch (e) {
      const status = e.status || 500;
      // Log only the message: never the URL (it can carry overlay/webhook tokens) or request body.
      if (status >= 500) log.error('[http] request failed:', e && e.message);
      if (res.headersSent) return res.end();
      if ((req.headers.accept || '').includes('text/html') && req.method === 'GET') {
        let user = null; try { user = ctx.auth.currentUser(req); } catch { /* ignore */ }
        return H.html(res, status, errorPage(status, status >= 500 ? '' : e.message, user));
      }
      return H.json(res, status, { error: status >= 500 ? 'internal error' : e.message });
    }
  }

  const server = http.createServer(handle);
  server.requestTimeout = 30000; server.headersTimeout = 15000;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try { ctx.onUpgrade(req, socket, head); } catch (e) { log.error('[ws] upgrade failed:', e.message); socket.destroy(); }
  });
  ctx.server = server;
  ctx.handle = handle;
  cfg.youtubeServerKey = cfg.youtubeServerKey || String((env || process.env).YOUTUBE_API_KEY || '').trim();
  ctx.youtubeAuth = require('./youtube-auth').createYouTubeAuth({ cfg, store, tips: ctx.tips, fetchImpl: ctx.fetchImpl, cr });
  ctx.twitchAuth = require('./twitch-auth').createTwitchAuth({ cfg, store, tips: ctx.tips, fetchImpl: ctx.fetchImpl, cr });
  require('./chat').installChat(ctx, env);
  ctx.voices = require('./voices').createVoiceService({ store, tips: ctx.tips, engines: ctx.chat.engines, fetchImpl: ctx.fetchImpl, elevenBase: cfg.elevenBase, log });   // AI voice tips + !voice
  ctx.onboarding = require('./onboarding').createOnboarding(ctx);
  ctx.team = require('./team').createTeam(ctx);
  ctx.growth = require('./growth').createGrowth(ctx);
  ctx.streamInfo = require('./stream-info').createStreamInfo(ctx);
  ctx.mediaShare = require('./media-share').createMediaShare(ctx);
  ctx.xAuth = require('./x-auth').createXAuth(ctx);
  ctx.xLive = require('./x-live').createXLive(ctx);
  ctx.connections = require('./connection-health').install(ctx);
  ctx.tiktokAuth = require('./tiktok-auth').createTikTokAuth(ctx);
  ctx.bot = require('./bot').createBot(ctx);
  ctx.viewers = require('./viewers').createViewers(ctx);
  ctx.hype = require('./hype').createHype(ctx);
  ctx.clips = require('./clips').createClips(ctx);
  ctx.socialLogin = require('./social-login').createSocialLogin(ctx);
  require('./views').setSocialLogins(() => ({ twitch: ctx.socialLogin.enabled('twitch'), youtube: ctx.socialLogin.enabled('youtube') }));   // hype moments + stream recap (/recap)   // cross-platform viewers, greetings, ban everywhere (/viewers)
  ctx.safety = require('./safety').installSafety(ctx);   // alert safety filters (/settings/safety)
  ctx.hub.setAlertFilter((uid, ev) => { try { if (ctx.viewers) ctx.viewers.onAlert(uid, ev); if (ctx.hype) ctx.hype.onAlert(uid, ev); } catch { /* never block an alert */ } return ctx.safety.apply(uid, ev); });   // chat commands + timers (/commands)   // Sign in with X, Connect X, /webhook/x
  require('./timezone').install(ctx);   // channel time zone setting
  ctx.teamChat = require('./team-chat').createTeamChat(ctx);   // private team chat per channel   // media share: video info, blocklist, live controls   // edit title/category on Kick, Twitch, YouTube   // team invite links + referral links   // team roles (owner / admin / moderators / editors); setup checklist above
  ctx.audience = require('./audience').createAudience(ctx);
  ctx.studio = require('./studio').createStudio(ctx);   // all-in-one OBS overlay + tip goal
  require('./stats-reset').installStatsReset(ctx);   // Reset stats (baselines)
  require('./dash-layout').install(ctx);   // customizable dashboard
  ctx.overlayControl = require('./overlay-control').createOverlayControl(ctx);   // live overlay controls
  ctx.dashPreview = require('./dash-preview').createDashPreview(ctx);   // dashboard Preview panel
  ctx.wizard = require('./wizard').createWizard(ctx);  // first-run setup wizard (/setup)
  require('./popout').installPopout(ctx);
  require('./support').installSupport(ctx);             // public /support page (SUPPORT_URL)               // pop-out chat + OBS chat dock

  const housekeeping = setInterval(() => {
    try { store.pruneSessions(); store.pruneProcessed(); store.prunePending(); for (const l of Object.values(limits)) l.sweep(); } catch (e) { log.error('[housekeeping]', e.message); }
  }, 10 * 60e3);
  housekeeping.unref();

  const app = {
    ctx, cfg, store, server, hub: ctx.hub, pollers: ctx.pollers,
    // start background work (Rumble pollers). Separate from listen() so embedders/tests control it.
    start() { ctx.pollers.start(); ctx.chat.start(); if (ctx.stripeConnectSetup) ctx.stripeConnectSetup().catch(() => {}); },
    listen: (port = cfg.port, host = cfg.host) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(server.address()); });
    }),
    async close() {
      clearInterval(housekeeping);
      ctx.pollers.stopAll();
      ctx.chat.stop();
      if (ctx.xAuth && ctx.xAuth.stop) ctx.xAuth.stop();
      if (ctx.xLive && ctx.xLive.stop) ctx.xLive.stop();
      ctx.hub.close();
      await new Promise((r) => { server.close(r); if (server.closeIdleConnections) server.closeIdleConnections(); });
      store.close();
    },
  };
  return app;
}

module.exports = { createApp };
