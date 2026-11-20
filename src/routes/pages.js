'use strict';
// Logged-in pages (dashboard / settings), their form handlers and JSON endpoints.
const fs = require('fs');
const path = require('path');
const H = require('../http');
const { dashboardPage, settingsPage, errorPage, FLASH } = require('../views');
const { checkRumbleUrl } = require('../rumble');
const { validateOverlaySettings, validateRumbleUrl, validateStripeSecret, hint, maskRumbleUrl } = require('../validate');
const { normalize } = require('../events');
const { dashboardStats, PLATFORM_FILTERS, PERIODS } = require('../stats');
const { accountsHtml } = require('../chat/views');
const { paymentIntentAction } = require('../stripe');
const { directDestinations } = require('../broadcast-destinations');

module.exports = function pageRoutes(ctx) {
  const { cfg, store, cr, auth, limits, log } = ctx;
  const MIN = 60e3;

  const overlayUrl = (req, u) => `${H.baseUrl(req, cfg)}/overlay/${u.overlay_token}`;
  const webhookUrl = (req, u) => `${H.baseUrl(req, cfg)}/webhook/stripe/${u.webhook_token}`;
  const readSecret = (u, provider) => {
    const i = store.getIntegration(u.id, provider);
    if (!i) return null;
    try { return cr.decrypt(i.secret_enc, `u${u.id}:${provider}`); } catch { return ''; }   // '' = unreadable
  };

  function statusFor(u) {
    const stripe = store.getIntegration(u.id, 'stripe');
    return {
      overlays: ctx.hub.overlayCount(u.id),
      pending: ctx.hub.pendingCount(u.id),
      integrations: {
        rumble: ctx.pollers.status(u.id),
        stripe: { configured: !!stripe, lastEventAt: store.lastAlertTs(u.id, 'stripe') },
        ...(ctx.chat ? ctx.chat.integrationStatus(u.id) : { kick: { state: 'coming_soon' }, x: { state: 'coming_soon' } }),
      },
    };
  }

  // guards
  function requireUser(req, res) {
    const u = auth.currentUser(req);
    if (!u) { H.redirect(res, '/login', 302); return null; }
    return u;
  }
  async function postForm(req, res) {
    const u = auth.currentUser(req);
    if (!u) { H.redirect(res, '/login'); return null; }
    if (req.method === 'GET') {   // connect start links only (app.js START_ROUTES): owner session, no body
      const me = auth.currentRealUser ? auth.currentRealUser(req) : u;
      if (!me || me.id !== u.id) { H.html(res, 403, errorPage(403, 'Only the account owner can connect accounts.', u)); return null; }
      if (!limits.settings.hit('u' + u.id, 60, MIN).ok) { H.html(res, 429, errorPage(429, 'Too many changes, slow down.', u)); return null; }
      return { u, f: Object.fromEntries(req.query || []) };
    }
    if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) { H.html(res, 415, errorPage(415, 'Unsupported content type.', u)); return null; }
    const f = await H.readForm(req);
    if (!auth.csrfOk(req, res, f._csrf)) { H.html(res, 403, errorPage(403, 'Invalid or missing CSRF token. Reload the page and try again.', u, auth.csrfToken(req, res))); return null; }
    if (!limits.settings.hit('u' + u.id, 60, MIN).ok) { H.html(res, 429, errorPage(429, 'Too many changes, slow down.', u, auth.csrfToken(req, res))); return null; }
    return { u, f };
  }
  // Kick OAuth: POST /settings/kick/connect answers with a redirect to Kick's id host, so form-action must allow it
  const kickOrigin = () => { try { return new URL(ctx.chat.cfg.kick.idBase).origin; } catch { return 'https://id.kick.com'; } };
  // Settings page, including Connected accounts (Rumble, Kick, X, AntiSlave). Also used by the Kick OAuth / relay
  // routes in src/chat/routes.js (ctx.renderSettings) to show errors and the one-time relay token.
  function renderSettings(req, res, u, { status = 200, error, flash, relayToken, rumbleNote } = {}) {
    const rumble = readSecret(u, 'rumble'), stripe = readSecret(u, 'stripe');
    const csrf = auth.csrfToken(req, res);
    let accounts = null;
    if (ctx.chat) {
      const st = ctx.chat.statusFor(u.id);
      st.hasRelayToken = !!ctx.chat.chatStore.relayInfo(u.id);
      const rp = ctx.pollers.status(u.id) || {};
      accounts = accountsHtml({ xAuth: ctx.xAuth, ttAuth: ctx.tiktokAuth, xUid: u.id, csrf, status: st, local: cfg.local, kickApp: st.kickApp, base: H.baseUrl(req, cfg), relayToken,
        rumbleHint: rumble === null ? null : rumble === '' ? 'stored, but unreadable - re-enter it' : maskRumbleUrl(rumble), rumble: { state: rp.state, lastError: rp.lastError, note: rumbleNote } });
    }
    H.html(res, status, settingsPage({
      user: u, csrf, settings: store.getSettings(u.id), local: cfg.local, error, flash, accounts, kickLinked: !!(ctx.chat && ctx.chat.chatStore.getKick(u.id)),
      rumbleState: (ctx.pollers.status(u.id) || {}).state,
      overlayUrl: overlayUrl(req, u), webhookUrl: webhookUrl(req, u),
      setup: ctx.onboarding ? ctx.onboarding.forSettings(u, H.baseUrl(req, cfg)) : null,
      extras: require('../timezone').card(store.getProfile(u.id), auth.csrfToken(req, res), require('../views').esc) + (() => {
        const V = require('../views-studio'); const base = H.baseUrl(req, cfg); const prof = store.getProfile(u.id);
        const sel = new URL(req.url, 'http://x').searchParams.get('goal');
        void V; void base; void prof; void sel;
        return '<section class="card" id="overlay-moved"><h2>Overlay &amp; OBS widgets</h2><p class="muted">Everything for your overlay now lives on <a href="/alerts">Alerts</a>, next to the overlay preview: <a href="/alerts#w-chat">all-in-one overlay &amp; chat box</a>, <a href="/alerts#goal">tip goal</a>, <a href="/alerts#leaderboard">leaderboard (top tippers)</a>, <a href="/alerts#viewer-widget">viewer count</a>, <a href="/alerts#w-emotes">emote wall</a> and the <a href="/alerts#obs-dock">OBS chat dock</a>.</p></section>';
      })(),
      pay: (() => {   // per-user payment settings (never echoes keys: hints only)
        const prof = store.getProfile(u.id); const T = ctx.tips; const bad = 'stored, but unreadable - re-enter it';
        const sk = T.readSecret(u.id, 'stripe_key'), pp = T.readSecret(u.id, 'paypal');
        const SC = ctx.stripeConnect;
        const cs = require('../validate').cardSafety(prof);
        const safety = { min: prof.min_amount, max: prof.max_amount, currency: prof.currency, require3ds: cs.require3ds, holdMode: cs.holdMode, holdOver: cs.holdOver };
        return { safety, connect: SC ? { enabled: SC.enabled(), info: SC.info(u.id) } : { enabled: false, info: null }, stripeKeyHint: sk === null ? null : sk === '' ? bad : sk.slice(0, 8) + hint(sk), stripeLink: prof.stripe_link || '',
          paypal: { clientId: prof.paypal_client_id || '', webhookId: prof.paypal_webhook_id || '', mode: prof.paypal_mode, hint: pp === null ? null : pp === '' ? bad : hint(pp),
            webhookUrl: `${H.baseUrl(req, cfg)}/webhook/paypal/${u.webhook_token}`, ready: !!T.paypalCreds(u.id, prof) } };
      })(),
      team: !cfg.local ? { counts: Object.fromEntries(['mod', 'editor', 'admin'].map((r) => [r, store.db.prepare('SELECT COUNT(*) AS n FROM team_members WHERE owner_id = ? AND role = ?').get(u.id, r).n])) } : null,
      rumbleHint: rumble === null ? null : rumble === '' ? 'stored, but unreadable - re-enter it' : maskRumbleUrl(rumble),
      stripeHint: stripe === null ? null : stripe === '' ? 'stored, but unreadable - re-enter it' : 'whsec_' + hint(stripe),
    }), H.csp({ img: ['https://pbs.twimg.com', 'https://*.tiktokcdn.com', 'https://*.tiktokcdn-us.com', 'https://*.tiktokcdn-eu.com', 'https://*.ibyteimg.com', 'https://*.byteimg.com'], form: ['https://x.com', 'https://www.tiktok.com', 'https://id.twitch.tv', 'https://www.twitch.tv', 'https://twitch.tv', 'https://accounts.google.com', ...(ctx.chat ? [kickOrigin()] : []), ...(ctx.stripeConnect ? [ctx.stripeConnect.origin()] : [])] }));
  }
  const back = (res, code) => H.redirect(res, `/settings?saved=${code}`);
  Object.assign(ctx, { requireUser, postForm, renderSettings });   // shared with routes/profile.js and src/chat/routes.js

  return {
    'GET /privacy'(req, res) { H.html(res, 200, require('../views-legal').privacyPage(auth.currentUser(req))); },
    'GET /terms'(req, res) { H.html(res, 200, require('../views-legal').termsPage(auth.currentUser(req), cfg.stripeConnect.feePercent)); },
    'GET /'(req, res) { if (auth.currentUser(req)) return H.redirect(res, '/dashboard', 302); H.html(res, 200, require('../landing').landingPage({ signupEnabled: cfg.signupEnabled })); },

    'GET /broadcast/scene-list.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/broadcast/scene-list.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/stream-form.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/broadcast/stream-form.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/widgets.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/broadcast/widgets.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/studio-bus.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/broadcast/studio-bus.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/scene-edit.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/scene-edit.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/preview-draw.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/preview-draw.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/app.js'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/broadcaster-renderer.js'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /broadcast/overlay-tone.html'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const rate = 8000;
      const n = rate / 2;
      const wav = Buffer.alloc(44 + n);
      wav.write('RIFF', 0);
      wav.writeUInt32LE(36 + n, 4);
      wav.write('WAVE', 8);
      wav.write('fmt ', 12);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(rate, 24);
      wav.writeUInt32LE(rate, 28);
      wav.writeUInt16LE(1, 32);
      wav.writeUInt16LE(8, 34);
      wav.write('data', 36);
      wav.writeUInt32LE(n, 40);
      for (let i = 0; i < n; i++) wav[44 + i] = 128 + Math.round(70 * Math.sin((2 * Math.PI * 440 * i) / rate));
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent!important}</style></head><body>
<audio id="tone" autoplay loop src="data:audio/wav;base64,${wav.toString('base64')}"></audio>
<script>
try {
  var ac = new AudioContext();
  var osc = ac.createOscillator();
  osc.frequency.value = 440;
  osc.connect(ac.destination);
  osc.start();
  ac.resume();
} catch (e) {}
</script></body></html>`;
      H.send(res, 200, html, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src data:",
      });
    },
    'GET /broadcast/overlay-fixture.html'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden}
#box{position:absolute;left:80px;top:40px;width:220px;height:140px;background:#ff2a2a}
#alert{position:absolute;left:80px;top:200px;width:420px;height:72px;background:#16a34a;color:#04140a;font:700 28px sans-serif;display:flex;align-items:center;justify-content:center}
</style></head><body><div id="box"></div><div id="alert">TEST ALERT</div>
<script>try{var ac=new AudioContext();var o=ac.createOscillator();o.frequency.value=440;o.connect(ac.destination);o.start();ac.resume();}catch(e){}</script>
</body></html>`;
      H.send(res, 200, html, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      });
    },
    'GET /broadcast/app.css'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      fs.readFile(path.join(__dirname, '../../desktop/broadcaster.css'), (err, data) => {
        if (err) return H.json(res, 404, { error: 'not found' });
        H.send(res, 200, data, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      });
    },
    'GET /api/broadcast/destinations'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const has = (name) => {
        try { return !!(store.getIntegration && store.getIntegration(u.id, name)); } catch { return false; }
      };
      let xConnected = false;
      try {
        const st = ctx.xAuth && ctx.xAuth.state(u.id);
        xConnected = !!(st && st.state && st.state !== 'not_connected' && st.state !== 'keys_missing');
      } catch { xConnected = false; }
      let kick = false;
      try { kick = !!(ctx.chat && ctx.chat.chatStore && ctx.chat.chatStore.getKick(u.id)); } catch { kick = false; }
      H.json(res, 200, directDestinations({
        rumble: has('rumble'),
        twitch: has('twitch_oauth') || has('twitch_manual'),
        youtube: has('youtube_oauth') || has('youtube_key'),
        kick,
        x: xConnected,
        xLivestreamApproved: false,
        tiktok: false,
      }));
    },
    'GET /broadcast'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const body = `<p id="broadcast-gap" class="muted">Waiting for the desktop capture controls. Signing in does not start a stream. This page does not accept a password. If the controls stay empty, this window is not the desktop app, and nothing is encoding.</p>
<link rel="stylesheet" href="/broadcast/app.css">
<div id="studio">
<div class="studio-top">
<label class="stream-id">Title<input id="stream-title" type="text" value="" placeholder="Title" maxlength="140" autocomplete="off"></label>
<label class="stream-id stream-cat">Category<input id="stream-category" type="text" value="" placeholder="Search a category" maxlength="100" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false"></label>
<div id="stream-category-list" class="stream-cat-list" role="listbox" hidden></div>
<button type="button" id="stream-info-save" class="btn secondary">Update</button>
<p class="fine" id="stream-info-note"></p>
<div id="stream-manual"></div>
<button type="button" id="update-ready" hidden>Update ready — restart</button>
<button type="button" id="help-open" class="btn secondary">Help</button>
<button type="button" id="settings-open" class="btn secondary">Stream settings</button>
<span id="stat-encoder" hidden>—</span>
<p id="toast" class="toast" role="status" hidden></p>
</div>
<div id="studio-tip" class="studio-tip">
<p>Broadcast, Dashboard, Chat, and Settings are pages in this window. Website login stays on the Log in page.</p>
<button type="button" id="tip-dismiss">Dismiss</button>
</div>
<div class="studio-body">
<aside class="studio-scenes">
<div class="panel-head"><h2>Scenes</h2><span class="source-tools"><button type="button" id="scene-add" title="Add scene">+</button><button type="button" id="scene-remove" title="Remove scene">−</button><button type="button" id="scene-up" title="Move scene up">↑</button><button type="button" id="scene-down" title="Move scene down">↓</button></span></div>
<div id="scenes" role="radiogroup" aria-label="Scene"></div>
<p class="fine" id="session-text" hidden></p>
<p class="fine" id="source-note" hidden></p>
<p class="fine" id="tech-note" hidden></p>
<form id="scene-form" class="scene-form" hidden>
<label>Name<input id="scene-name" type="text" maxlength="32"></label>
<label>Picture<select id="scene-kind"><option value="capture">Capture card</option><option value="camera">Camera</option><option value="screen">Screen</option><option value="window">Window</option><option value="test">Test media</option></select></label>
<div class="row-btns"><button type="submit" id="scene-save">Save</button><button type="button" id="scene-cancel" class="btn secondary">Cancel</button></div>
</form>
</aside>
<div class="studio-stage">
<div class="stage-frame" id="stage-frame">
<div class="stage-letter">
<canvas class="preview" id="frame" width="1280" height="720"></canvas>
<canvas class="preview overlay-preview" id="overlay-preview" width="960" height="540"></canvas>
<div id="overlay-editor"></div>
<div class="empty-preview" id="empty-preview">
<span class="empty-icon" aria-hidden="true"></span>
<p>No signal</p>
<button type="button" id="choose-card">Choose Display</button>
</div>
<p class="fps-badge" id="preview-rate">0 fps</p>
<p id="screen-badge" class="screen-badge" hidden>Screen capture lost, reconnecting…</p>
<div id="screen-error" class="screen-error" hidden>
<p id="screen-error-title">The screen picker did not open.</p>
<p class="fine" id="screen-error-detail"></p>
<p class="fine">If no KDE picker appeared, restart the screen-sharing service</p>
<button type="button" id="screen-retry">Retry</button>
<button type="button" id="screen-portal-restart" class="btn secondary">Restart screen sharing</button>
</div>
<div id="camera-error" class="screen-error" hidden>
<p id="camera-error-title">Camera is in use by another app (e.g. OBS). Close it there, then click Retry.</p>
<button type="button" id="camera-retry">Retry</button>
</div>
<p class="stage-scene" id="stage-scene">Live</p>
<button type="button" id="pick-cancel" class="btn secondary" hidden>Cancel</button>
</div>
</div>
<div id="program-monitor" class="program-monitor" hidden>
<div class="program-head"><span>Program</span><b id="program-scene">Live</b><button type="button" id="take">Transition</button></div>
<canvas id="program-frame" width="480" height="270"></canvas>
</div>
<p class="fine" id="capture-note" hidden>Choose a capture card.</p>
<button type="button" id="preview" hidden>Refresh preview</button>
<button type="button" id="self-test" class="btn secondary">Test devices</button>
</div>
<aside class="studio-sources">
<div class="panel-head"><h2>Sources</h2><span class="source-tools"><button type="button" id="add-source" title="Add">+</button><button type="button" id="source-remove" title="Remove">−</button><button type="button" id="source-properties" title="Properties">Properties</button><button type="button" id="source-filters" title="Filters">Filters</button><button type="button" id="source-up" title="Up">↑</button><button type="button" id="source-down" title="Down">↓</button></span></div>
<div id="source-menu" class="source-menu" hidden></div>
<div id="overlay-add" hidden></div>
<div id="overlay-list" class="layer-list"></div>
<div class="widget-dock" id="widget-dock">
<h3>Widgets</h3>
<div id="widget-switches">
<div class="toggle"><button type="button" class="switch" data-widget="alerts" aria-pressed="false" aria-label="Alerts"><i></i></button><span>Alerts</span><button type="button" class="mix-gear" data-widget-gear="alerts" aria-label="Alerts settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="chat" aria-pressed="false" aria-label="Chat box"><i></i></button><span>Chat</span><button type="button" class="mix-gear" data-widget-gear="chat" aria-label="Chat settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="media" aria-pressed="false" aria-label="Media share"><i></i></button><span>Media share</span><button type="button" class="mix-gear" data-widget-gear="media" aria-label="Media share settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="goal" aria-pressed="false" aria-label="Tip goal"><i></i></button><span>Tip goal</span><button type="button" class="mix-gear" data-widget-gear="goal" aria-label="Tip goal settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="viewers" aria-pressed="false" aria-label="Viewer count"><i></i></button><span>Viewer count</span><button type="button" class="mix-gear" data-widget-gear="viewers" aria-label="Viewer count settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="emotes" aria-pressed="false" aria-label="Emote wall"><i></i></button><span>Emote wall</span><button type="button" class="mix-gear" data-widget-gear="emotes" aria-label="Emote wall settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="top" aria-pressed="false" aria-label="Top tippers"><i></i></button><span>Top tippers</span><button type="button" class="mix-gear" data-widget-gear="top" aria-label="Top tippers settings">⚙</button></div>
<div class="toggle"><button type="button" class="switch" data-widget="recent" aria-pressed="false" aria-label="Recent events"><i></i></button><span>Recent events</span><button type="button" class="mix-gear" data-widget-gear="recent" aria-label="Recent events settings">⚙</button></div>
</div>
<details class="studio-details"><summary>Advanced</summary>
<p class="fine">OBS can use this URL as a browser source. The switches above fill it in for this app.</p>
<p class="fine" id="widget-url"></p>
<button type="button" id="widget-url-copy" class="btn secondary">Copy overlay URL</button>
</details>
</div>
<div class="props" id="source-props">
<h3>Properties</h3>
<div data-props="card">
<p class="skeleton" id="device-skeleton">Looking for cameras and capture cards…</p>
<label class="device-pick">Video device<select id="capture-select"></select></label>
<p class="pill bad" id="capture-presence" hidden>Disconnected</p>
<div id="capture-devices" hidden></div>
<label>Mode<select id="capture-mode"></select></label>
<label id="role-pick" hidden>Role<select id="role-select"><option value="">Choose Capture card or Camera</option><option value="capture-card">Capture card</option><option value="camera">Camera</option></select></label>
<label>Card audio<select id="card-audio"></select></label>
</div>
<div data-props="camera" hidden>
<label class="device-pick">Video device<select id="camera-select"></select></label>
<p class="pill bad" id="camera-presence" hidden>Disconnected</p>
<div id="face-devices" hidden></div>
<label>Mode<select id="face-mode"></select></label>
<div class="toggle"><button type="button" class="switch" id="face-cutout" aria-pressed="false" aria-label="Cut out the face camera"><i></i></button><span>Cut out the face camera</span></div>
<p class="fine" id="cutout-note">Only the face camera is cut out.</p>
</div>
<div data-props="screen" hidden>
<h3>Screen</h3>
<button type="button" id="choose-screen" class="btn secondary">Choose screen</button>
<div id="screen-devices" class="source-list"></div>
</div>
<div data-props="window" hidden>
<h3>Window</h3>
<p class="fine" id="vulkan-note">Wine, DXVK, and Proton load the implicit layer only when OB_VKCAPTURE=1 is set. If this app is not running, the game tries the socket once and then stops.</p>
<button type="button" id="vulkan-copy" class="btn secondary">Copy launch option</button>
<p class="fine" id="vulkan-launch">OB_VKCAPTURE=1 %command%</p>
<ul id="hooked-games"></ul>
<p class="fine" id="game-hook-note">OpenGL hook first. If it is quiet, the window portal is next, then a screen crop.</p>
<button type="button" id="choose-window" class="btn secondary">Choose window</button>
<button type="button" id="game-capture" class="btn secondary">Game capture</button>
<button type="button" id="game-hook" class="btn secondary">Game hook</button>
<div id="window-devices" class="source-list"></div>
</div>
<div data-props="layer" hidden>
<div id="overlay-settings"></div>
<div data-ovc data-base="/api/overlay"></div>
</div>
</div>
<label class="device-pick">Desktop audio<select id="desktop-audio"></select></label>
<p class="fine">Games and apps on the default output. Extra monitors listed here are per-app outputs. This is a device, not a scene source.</p>
<label class="device-pick">Microphone<select id="mic-audio"></select></label>
<details class="studio-details"><summary>Diagnostics</summary>
<p class="fine" id="device-summary"></p>
<button type="button" id="copy-diag" class="btn secondary">Copy diagnostics</button>
<pre id="device-report" class="device-report"></pre>
</details>
<h3>Outputs</h3>
<div id="output-rows" class="output-rows" aria-label="Outputs">
<div class="output-row" data-output="antislave"><button type="button" class="switch" data-output-toggle="antislave" aria-pressed="true" aria-label="AntiSlave"><i></i></button><span class="output-name">AntiSlave</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="antislave">Start</button></div>
<div class="output-row" data-output="kick"><button type="button" class="switch" data-output-toggle="kick" aria-pressed="true" aria-label="Kick"><i></i></button><span class="output-name">Kick</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="kick">Start</button></div>
<div class="output-row" data-output="rumble"><button type="button" class="switch" data-output-toggle="rumble" aria-pressed="true" aria-label="Rumble"><i></i></button><span class="output-name">Rumble</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="rumble">Start</button></div>
<div class="output-row" data-output="twitch"><button type="button" class="switch" data-output-toggle="twitch" aria-pressed="true" aria-label="Twitch"><i></i></button><span class="output-name">Twitch</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="twitch">Start</button></div>
<div class="output-row" data-output="x"><button type="button" class="switch" data-output-toggle="x" aria-pressed="true" aria-label="X"><i></i></button><span class="output-name">X</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="x">Start</button></div>
<div class="output-row" data-output="youtube"><button type="button" class="switch" data-output-toggle="youtube" aria-pressed="true" aria-label="YouTube"><i></i></button><span class="output-name">YouTube</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="youtube">Start</button></div>
</div>
</aside>
</div>
<section class="studio-mix dock" aria-label="Audio mixer">
<h2>Audio Mixer</h2>
<div class="mix-strip">
<span class="mix-name">Capture card</span>
<div class="meter-scale" aria-hidden="true"><span>-60</span><span>-30</span><span>-12</span><span>0</span></div>
<div class="meter" id="card-meter"><span id="card-meter-bar"></span></div>
<input id="card-volume" type="range" min="0" max="100" value="100" aria-label="Capture-card volume">
<input id="card-offset" type="number" min="-2000" max="2000" value="0" aria-label="Capture-card sync offset, milliseconds">
<b id="card-volume-read">100</b>
<button type="button" class="mute-btn" id="card-mute" aria-pressed="false" aria-label="Mute capture-card audio"></button>
<button type="button" class="mix-gear" data-audio="card" aria-label="Capture card audio settings">⚙</button>
<p class="fine" id="card-meter-text">No sample</p>
</div>
<div class="mix-strip">
<span class="mix-name">Desktop audio</span>
<div class="meter-scale" aria-hidden="true"><span>-60</span><span>-30</span><span>-12</span><span>0</span></div>
<div class="meter" id="desktop-meter"><span id="desktop-meter-bar"></span></div>
<input id="desktop-volume" type="range" min="0" max="100" value="100" aria-label="Desktop audio volume">
<input id="desktop-offset" type="number" min="-2000" max="2000" value="0" aria-label="Desktop audio sync offset, milliseconds">
<b id="desktop-volume-read">100</b>
<button type="button" class="mute-btn" id="desktop-mute" aria-pressed="false" aria-label="Mute desktop audio"></button>
<button type="button" class="mix-gear" data-audio="desktop" aria-label="Desktop audio settings">⚙</button>
<p class="fine" id="desktop-meter-text">No sample</p>
</div>
<div class="mix-strip">
<span class="mix-name">Microphone</span>
<div class="meter-scale" aria-hidden="true"><span>-60</span><span>-30</span><span>-12</span><span>0</span></div>
<div class="meter" id="mic-meter"><span id="mic-meter-bar"></span></div>
<input id="mic-volume" type="range" min="0" max="100" value="100" aria-label="Microphone volume">
<input id="mic-offset" type="number" min="-2000" max="2000" value="0" aria-label="Microphone sync offset, milliseconds">
<b id="mic-volume-read">100</b>
<button type="button" class="mute-btn" id="mic-mute" aria-pressed="false" aria-label="Mute microphone"></button>
<button type="button" class="mix-gear" data-audio="mic" aria-label="Microphone audio settings">⚙</button>
<p class="fine" id="mic-meter-text">No sample</p>
</div>
<div class="mix-strip">
<span class="mix-name">Alerts</span>
<div class="meter-scale" aria-hidden="true"><span>-60</span><span>-30</span><span>-12</span><span>0</span></div>
<div class="meter" id="alert-meter"><span id="alert-meter-bar"></span></div>
<input id="alert-volume" type="range" min="0" max="100" value="100" aria-label="Alert and TTS volume">
<b id="alert-volume-read">100</b>
<button type="button" class="mute-btn" id="alert-mute" aria-pressed="false" aria-label="Mute alert and TTS audio"></button>
<p class="fine" id="alert-meter-text">Widget audio</p>
</div>
<div class="mix-strip mix-master">
<span class="mix-name">Master</span>
<button type="button" class="mute-btn" id="mute" aria-pressed="false" aria-label="Master mute"></button>
<button type="button" class="mix-gear" id="mix-gear" aria-label="Mixer settings">⚙</button>
</div>
</section>
<section class="dock dock-trans" aria-label="Scene transitions">
<h2>Scene Transitions</h2>
<button type="button" id="trans-cut" aria-pressed="true">Cut</button>
<button type="button" id="trans-fade" aria-pressed="false">Fade</button>
<label>Duration<input id="trans-ms" type="number" min="0" max="2000" value="300"></label>
</section>
<section class="dock dock-controls" aria-label="Controls">
<h2>Controls</h2>
<button type="button" id="preflight">Pre-flight check</button>
<button type="button" id="go" class="go">Start Streaming</button>
<button type="button" id="record-toggle" aria-pressed="false">Start Recording</button>
<button type="button" id="studio-mode" aria-pressed="false">Studio Mode</button>
<button type="button" id="dock-settings">Settings</button>
<button type="button" id="studio-exit">Exit</button>
<div id="connection-row" class="connection-row" data-connection-host="broadcaster" aria-label="Platform connections"></div>
</section>
<footer class="obs-status" aria-label="Status">
<span id="status-clock">00:00:00</span>
<p class="studio-live" id="status">Idle</p>
<span id="output-health" class="output-health"></span>
<span>CPU <b id="stat-cpu">—</b></span>
<span>FPS <b id="stat-fps">—</b></span>
<span>Dropped <b id="stat-dropped">—</b></span>
<span>Lagged <b id="stat-lagged">—</b></span>
<span>Bitrate <b id="stat-bitrate">—</b></span>
<span>Reconnects <b id="stat-reconnects">0</b></span>
</footer>
</div>
<dialog id="name-dialog">
<h2 id="name-title">Name</h2>
<label>Name<input id="name-input" type="text" maxlength="64"></label>
<button type="button" id="name-ok">OK</button>
<button type="button" id="name-cancel" class="btn secondary">Cancel</button>
</dialog>
<dialog id="confirm-dialog">
<h2 id="confirm-title">Remove</h2>
<p id="confirm-text"></p>
<button type="button" id="confirm-yes">Remove</button>
<button type="button" id="confirm-no" class="btn secondary">Cancel</button>
</dialog>
<dialog id="advanced-audio">
<h2>Advanced Audio Properties</h2>
<p class="fine" id="advanced-audio-which"></p>
<label>Sync offset, ms<input id="advanced-offset" type="number" min="-2000" max="2000" value="0"></label>
<label>Monitoring<select id="advanced-monitor"><option value="off">Monitor Off</option><option value="both">Monitor and Output</option><option value="monitor">Monitor Only (mute output)</option></select></label>
<label class="check"><input id="advanced-mono" type="checkbox"> Mono</label>
<button type="button" id="advanced-audio-save">OK</button>
<button type="button" id="advanced-audio-close" class="btn secondary">Cancel</button>
</dialog>
<dialog id="preflight-dialog">
<h2>Pre-flight</h2>
<p class="fine">This does not go live and does not publish a stream.</p>
<ul id="preflight-list"></ul>
<button type="button" id="preflight-close">Close</button>
</dialog>
<dialog id="widget-settings">
<h2>Widget</h2>
<label>Position<select id="widget-preset"><option value="top-left">Top left</option><option value="top-right">Top right</option><option value="bottom">Bottom</option><option value="full">Full frame</option></select></label>
<label>Width<input id="widget-w" type="number" min="16" max="1920" value="640"></label>
<label>Height<input id="widget-h" type="number" min="16" max="1080" value="360"></label>
<label>Theme<input id="widget-theme" type="text" maxlength="200"></label>
<button type="button" id="widget-settings-save">Save</button>
<button type="button" id="widget-settings-close">Close</button>
</dialog>
<dialog id="audio-filters">
<h2>Audio filters</h2>
<p class="fine">These run on the microphone before it is mixed. RNNoise uses the bundled speech model. Monitor plays that source on the Pulse device named default when it is running.</p>
<div class="toggle"><button type="button" class="switch" id="mic-rnnoise" aria-pressed="false" aria-label="RNNoise"><i></i></button><span>Noise suppression (RNNoise)</span></div>
<div class="toggle"><button type="button" class="switch" id="mic-gate" aria-pressed="false" aria-label="Noise gate"><i></i></button><span>Noise gate</span></div>
<div class="toggle"><button type="button" class="switch" id="mic-comp" aria-pressed="false" aria-label="Compressor"><i></i></button><span>Compressor</span></div>
<label>Monitor<select id="mic-monitor"><option value="off">Off</option><option value="both">Monitor and output</option><option value="monitor">Monitor only</option></select></label>
<button type="button" id="audio-filters-close">Close</button>
</dialog>
<dialog id="stream-settings">
<h2>Stream</h2>
<p class="fine" id="dest-note">Custom RTMP is the direct path. Each filled URL is its own upload of the one encode. This is not a hosted relay. Signing in does not fill in a stream key.</p>
<div id="platforms"></div>
<div class="fields">
<h3>Custom outputs</h3>
<p class="fine">Add at least three if you need them. There is no cap at three. Every destination receives the one encode. A destination cannot start a second encode. The stream key is masked and stored in the OS keychain.</p>
<div id="custom-outputs"></div>
<button type="button" id="custom-add" class="secondary">Add custom output</button>
<label>Platform preset<select id="platform-preset"><option value="">Custom — 2 second keyframes</option></select></label>
<p class="fine" id="platform-note">CBR, high profile, 2 B-frames, AAC 48 kHz at 160 kbps. NVENC uses p5 or p6. x264 veryfast is the fallback.</p>
<label>Video bitrate, kbps<input id="video-kbps" type="number" min="400" max="50000" value="2500"></label>
<label>Output<select id="output-size"><option value="1280x720@30">1280×720 · 30 fps</option><option value="1280x720@60">1280×720 · 60 fps</option><option value="1920x1080@30">1920×1080 · 30 fps</option><option value="1920x1080@60">1920×1080 · 60 fps</option></select></label>
</div>
<h3>Audio</h3>
<p class="fine">Mic and Desktop Audio are global devices, like OBS. Once chosen they stay on and are mixed into the stream. They are not scene sources. Capture-card audio is included when a card is the picture.</p>
<label>Desktop audio<select id="settings-desktop-audio"></select></label>
<label>Microphone<select id="settings-mic-audio"></select></label>
<label>Capture card audio<select id="settings-card-audio"></select></label>
<label>Sample rate<select id="audio-rate"><option value="48000">48000</option><option value="44100">44100</option></select></label>
<label>Channels<select id="audio-channels"><option value="2">Stereo</option><option value="1">Mono</option></select></label>
<p class="fine">The microphone sync offset is the number on the Microphone mixer strip. Per-app audio appears in Desktop audio when PipeWire lists that app’s monitor. This app does not move a game onto its own sink.</p>
<p class="fine" id="bitrate-note">Twitch stays at 6000 kbps. Kick and Rumble stay at 8000. YouTube can use its 1080p60 and 4K rates. X uses a 3 second keyframe.</p>
<div class="toggle"><button type="button" class="switch" id="software" aria-pressed="false" aria-label="Software H.264"><i></i></button><span>Software H.264 on the CPU</span></div>
<p class="fine" id="encoder-note"></p>
<div id="encoders"></div>
<h3>Local file copies</h3>
<p class="fine">These are files on this computer, not platform ingest. One stays on so Go Live has a local destination.</p>
<div id="sinks"></div>
<p class="fine" id="usage"></p>
<p class="fine" id="screen-line"></p>
<p class="fine" id="os-line"></p>
<details class="studio-details"><summary>Advanced</summary>
<div class="toggle"><button type="button" class="switch" id="force-shm" aria-pressed="false" aria-label="Force shared-memory screen capture"><i></i></button><span>Force shared-memory screen capture</span></div>
<p class="fine" id="force-shm-note">On for NVIDIA unless you turn it off. Shared memory is used instead of DMA-BUF the next time the app starts.</p>
</details>
<button type="button" id="settings-close">Close</button>
</dialog>
<dialog id="source-properties-dialog">
<h2>Properties</h2>
<p class="fine" id="prop-kind"></p>
<div id="prop-text-fields">
<label>Text<input id="prop-text" type="text" maxlength="200"></label>
<label>Font<input id="prop-font" type="text" value="sans-serif"></label>
<label>Color<input id="prop-color" type="text" value="#ffffff"></label>
</div>
<div id="prop-video-fields">
<label>Fit<select id="prop-fit"><option value="fill">Fill</option><option value="fit">Fit</option></select></label>
<label>Mode<input id="prop-mode" type="text" placeholder="720p or 1080p at 30 or 60"></label>
</div>
<label>Crop left<input id="prop-crop-l" type="number" min="0" value="0"></label>
<div class="row-btns"><button type="button" id="prop-save">Save</button><button type="button" id="prop-close" class="btn secondary">Close</button></div>
</dialog>
<dialog id="source-filters-dialog">
<h2>Filters</h2>
<p class="fine" id="filter-note"></p>
<label class="check"><input id="filter-cutout" type="checkbox"> Background removal</label>
<label>Brightness<input id="filter-bright" type="number" step="0.1" value="0"></label>
<label>Contrast<input id="filter-contrast" type="number" step="0.1" value="1"></label>
<label>Saturation<input id="filter-sat" type="number" step="0.1" value="1"></label>
<label class="check"><input id="filter-chroma" type="checkbox"> Chroma key</label>
<div class="row-btns"><button type="button" id="filter-save">Save</button><button type="button" id="filter-close" class="btn secondary">Close</button></div>
</dialog>
<dialog id="help-note">
<h2>Help</h2>
<p>This window stays on this computer. Broadcast, Dashboard, Chat, and Settings are pages in the sidebar. A send keeps running when you switch pages.</p>
<p>Developer app keys for Twitch, X, and YouTube are listed under Settings, in Connections. They are not the website login.</p>
<button type="button" id="help-close" class="btn secondary">Close</button>
</dialog>
<dialog id="setup-wizard">
<h2>Set up this PC</h2>
<ol class="wizard-steps" id="wizard-steps">
<li data-step="0">1 Card</li>
<li data-step="1">2 Camera</li>
<li data-step="2">3 Mic</li>
<li data-step="3">4 Test</li>
</ol>
<div data-wizard="card">
<label>Capture card<select id="wizard-card"></select></label>
<canvas id="wizard-preview" class="wizard-preview" width="320" height="180"></canvas>
</div>
<div data-wizard="camera" hidden>
<label>Camera<select id="wizard-camera"></select></label>
<canvas id="wizard-preview-cam" class="wizard-preview" width="320" height="180"></canvas>
</div>
<div data-wizard="mic" hidden>
<label>Microphone<select id="wizard-mic"></select></label>
<div class="meter" id="wizard-mic-meter"><span id="wizard-mic-bar"></span></div>
<p class="fine">The bar moves when a preview or a send has a sample.</p>
</div>
<div data-wizard="levels" hidden>
<p class="fine">Play audio on the capture card and speak into the mic.</p>
<div class="meter"><span id="wizard-card-bar"></span></div>
<p class="fine" id="wizard-level-read">No sample yet.</p>
</div>
<div class="wizard-nav">
<button type="button" id="wizard-back" class="btn secondary">Back</button>
<button type="button" id="wizard-skip" class="btn secondary">Skip</button>
<button type="button" id="wizard-next" class="btn primary">Next</button>
</div>
</dialog>
<script src="/broadcast/scene-list.js"></script>
<script src="/broadcast/stream-form.js"></script>
<script src="/broadcast/preview-draw.js"></script>
<script src="/broadcast/widgets.js"></script>
<script src="/broadcast/studio-bus.js"></script>
<script src="/broadcast/scene-edit.js?v=23"></script>
<script src="/static/overlay-controls.js" defer></script>
<script src="/static/preflight.js" defer></script>
<script src="/static/custom-outputs-ui.js" defer></script>
<script src="/broadcast/app.js" defer></script>`;
      H.html(res, 200, require('../views').layout({ title: 'Broadcast', active: 'broadcast', user: u, csrf: auth.csrfToken(req, res), body, wide: true }));
    },
    'GET /dashboard'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const tz = require('../timezone').tzFor(store, u.id);   // channel time zone (same as /api/dashboard/stats)
      const viewers = ctx.chat ? ctx.chat.viewersPayload(u.id) : null;
      const stats = dashboardStats(store, u.id, { tz, platform: String(req.query.get('platform') || 'all'), period: String(req.query.get('period') || 'day'), live: viewers });
      H.html(res, 200, dashboardPage({ user: u, csrf: auth.csrfToken(req, res), overlayUrl: overlayUrl(req, u), status: statusFor(u), alerts: store.recentAlerts(u.id, 30),
        onboarding: ctx.onboarding ? ctx.onboarding.forDashboard(req, u, H.baseUrl(req, cfg)) : null,
        chatPlatforms: ctx.chat ? ctx.chat.chatPlatforms(u.id) : [],
        ...(ctx.tiktokAuth ? { tiktok: ctx.tiktokAuth.counts(u.id), ttState: ctx.tiktokAuth.state(u.id).state } : {}),
        density: ctx.chatDensity ? ctx.chatDensity(u.id) : 'cozy',
        xState: ctx.chat && ctx.chat.xState ? ctx.chat.xState(u.id) : '',
        held: store.listHeldTips(u.id), review: store.listReviewTips(u.id),
        tts: ctx.chat ? ctx.chat.statusFor(u.id).tts : null, stats, filters: PLATFORM_FILTERS, periods: PERIODS, viewers, tz,
        links: ctx.chat ? { items: ctx.chat.chatStore.listLinks(u.id, { limit: 5 }), total: ctx.chat.chatStore.countLinks(u.id) } : null,
        preview: ctx.dashPreview ? ctx.dashPreview.prefsOf(store.getProfile(u.id)) : null,
        mediaOn: !!require('../voices').voiceCfg(store.getProfile(u.id)).media,
        dashLayout: ((store.getProfile(u.id) || {}).ui_prefs || {}).dash || null,
        top: ctx.studio ? ctx.studio.leaderboard(u.id) : store.topSupporters(u.id, 5), topLabel: require('../goal').LB_PERIODS[require('../goal').leaderboardOf(store.getProfile(u.id).ui_prefs).period], goal: ctx.studio ? ctx.studio.goalState(u.id) : null }),
      H.csp({ img: ['https://files.kick.com'], connect: ['ws://localhost:*', 'ws://127.0.0.1:*'], frame: ["'self'", ...require('../dash-preview').PLAYER_FRAMES] }));   // Kick emotes in the live chat; Preview panel players + own overlay
    },
    // Media share moderation: approve = alert plays with the video; reject = alert plays without it (tip is kept).
    async 'POST /tips/review'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const pending = store.getPendingTip(p.u.id, p.f.id);
      if (!pending || !store.claimReviewTip(p.u.id, pending.id)) return H.redirect(res, '/dashboard?review=gone#review', 303);
      ctx.tips.completePending(p.u.id, pending, { amount: pending.amount, currency: pending.currency, source: pending.provider, media: p.f.action === 'approve' ? 'play' : 'drop' });
      return H.redirect(res, `/dashboard?review=${p.f.action === 'approve' ? 'approved' : 'rejected'}#review`, 303);
    },
    // Hold-and-approve queue: approve = capture the authorised card payment and play the alert; decline = cancel (no charge).
    async 'POST /tips/held'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const action = p.f.action === 'approve' ? 'approve' : p.f.action === 'decline' ? 'decline' : '';
      const pending = store.getPendingTip(p.u.id, p.f.id);
      const back = (code) => H.redirect(res, `/dashboard?held=${code}#held`, 303);
      if (!action || !pending || pending.status !== 'held') return back('gone');
      if (!store.claimHeldTip(p.u.id, pending.id, action === 'approve' ? 'approving' : 'declining')) return back('gone');
      const key = pending.stripe_account ? cfg.stripeConnect && cfg.stripeConnect.platformKey : ctx.tips.stripeKey(p.u.id);
      try {
        if (!key) throw Object.assign(new Error('no Stripe key'), { status: 400 });
        const r = await paymentIntentAction({ fetchImpl: ctx.fetchImpl, base: cfg.stripeApiBase, secretKey: key, account: pending.stripe_account || undefined, pi: pending.capture_id, action: action === 'approve' ? 'capture' : 'cancel' });
        if (action === 'approve') {
          ctx.tips.completePending(p.u.id, pending, { amount: pending.amount, currency: pending.currency, source: 'stripe', extIds: ['pi:' + pending.capture_id], media: 'play' });
          return back('approved');
        }
        store.setPendingStatus(p.u.id, pending.id, 'declined');
        return back(r && r.status === 'canceled' ? 'declined' : 'declined');
      } catch (e) {
        const se = e.stripe || {};
        log.warn(`[tip] user ${p.u.id} held ${action} failed: status ${se.status || e.status || '?'}${se.code ? ' code=' + se.code : ''}`);
        // expired / already canceled authorisations can't be captured: drop them from the queue
        if (se.code === 'payment_intent_unexpected_state') { store.setPendingStatus(p.u.id, pending.id, 'failed'); return back('expired'); }
        store.setPendingStatus(p.u.id, pending.id, 'held');
        return back('error');
      }
    },
    'GET /settings'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const code = req.query.get('saved');
      const rn = /^rumble_(ok|ok_live|unverified)$/.test(code || '');
      renderSettings(req, res, u, { flash: FLASH[code] && !rn ? { text: FLASH[code] } : null, rumbleNote: rn ? { kind: code === 'rumble_unverified' ? 'warn' : 'ok', text: FLASH[code] } : null });
    },

    async 'POST /settings/overlay'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const v = validateOverlaySettings(p.f, cfg.maxMessageLen);
      if (v.error) return ctx.renderAlerts(req, res, p.u, { status: 400, error: v.error });   // the form lives on the Alerts tab
      store.saveSettings(p.u.id, v.value);
      ctx.hub.pushConfig(p.u.id);
      ctx.pollers.updateSettings(p.u.id);
      H.redirect(res, '/alerts?saved=overlay#defaults');
    },
    async 'POST /settings/rumble'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'rumble'); ctx.pollers.stopUser(p.u.id); return back(res, 'rumble_removed'); }
      const v = validateRumbleUrl(p.f.url, cfg);
      if (v.error) return renderSettings(req, res, p.u, { status: 400, error: 'Rumble key not saved: see the Rumble card below.', rumbleNote: { kind: 'err', text: v.error } });
      const chk = await checkRumbleUrl(v.value, ctx.pollers.checkFetch);
      if (!chk.ok && chk.reject) {
        log.info(`[settings] user ${p.u.id} Rumble key rejected on save (${chk.error.slice(0, 40)}...)`);
        return renderSettings(req, res, p.u, { status: 400, error: 'Rumble key not saved: see the Rumble card below.', rumbleNote: { kind: 'err', text: chk.error } });
      }
      store.putIntegration(p.u.id, 'rumble', cr.encrypt(v.value, `u${p.u.id}:rumble`));
      ctx.pollers.syncUser(p.u.id);
      log.info(`[settings] user ${p.u.id} updated Rumble connection (${chk.ok ? 'verified' : 'unverified'})`);
      H.redirect(res, `/settings?saved=${chk.ok ? (chk.live ? 'rumble_ok_live' : 'rumble_ok') : 'rumble_unverified'}#rumble`);
    },
    async 'POST /settings/stripe'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'stripe'); return back(res, 'stripe_removed'); }
      const v = validateStripeSecret(p.f.secret);
      if (v.error) return renderSettings(req, res, p.u, { status: 400, error: v.error });
      store.putIntegration(p.u.id, 'stripe', cr.encrypt(v.value, `u${p.u.id}:stripe`));
      log.info(`[settings] user ${p.u.id} updated Stripe signing secret`);
      back(res, 'stripe');
    },
    async 'POST /settings/regenerate'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (p.f.which === 'overlay') { store.regenerateOverlayToken(p.u.id); ctx.hub.disconnectUser(p.u.id); return H.redirect(res, '/alerts?saved=overlay_token#overlay'); }
      if (p.f.which === 'webhook') { store.regenerateWebhookToken(p.u.id); return back(res, 'webhook_token'); }
      renderSettings(req, res, p.u, { status: 400, error: 'Unknown item.' });
    },
    async 'POST /settings/password'(req, res) {
      if (cfg.local) return H.redirect(res, '/settings');
      const p = await postForm(req, res); if (!p) return;
      if (!limits.loginFail.blocked('pw:' + p.u.id, 10).ok) return renderSettings(req, res, p.u, { status: 429, error: 'Too many attempts. Try again later.' });
      const hadPassword = !!p.u.password_hash;    // accounts created with "Sign in with Kick" start without one
      if (hadPassword && !(await cr.verifyPassword(String(p.f.current || '').slice(0, 200), p.u.password_hash))) {
        limits.loginFail.hit('pw:' + p.u.id, 10, 15 * MIN);
        return renderSettings(req, res, p.u, { status: 400, error: 'Current password is wrong.' });
      }
      const pw = String(p.f.password || '');
      if (pw.length < 10 || pw.length > 200) return renderSettings(req, res, p.u, { status: 400, error: 'New password must be 10-200 characters.' });
      store.setPasswordHash(p.u.id, await cr.hashPassword(pw));    // also deletes every session of this user
      auth.startSession(req, res, p.u.id);
      back(res, hadPassword ? 'password' : 'password_set');
    },

    // ---- JSON API for the dashboard script ----
    'GET /api/status'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, { ...statusFor(u), recent: store.recentAlerts(u.id, 20) });
    },
    // Replay a stored alert on the connected overlays (like "preview": not stored again, not counted in statistics)
    async 'POST /api/alerts/replay'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.testTip.hit('replay:u' + u.id, 30, MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many replays' }, { 'Retry-After': String(r.retryAfter) });
      const body = await H.readJson(req);
      const a = store.getAlert(u.id, body && body.id);
      if (!a) return H.json(res, 404, { error: 'alert not found' });
      const ev = { platform: a.platform, source: a.source, event_type: a.event_type, donor: a.donor, amount: a.amount, currency: a.currency, message: a.message, gif_id: a.gif_id || '', count: a.count || 0, replay: true };
      if (a.event_type === 'kicks') ev.kicks = a.count || 0;
      H.json(res, 200, { ok: true, ...ctx.hub.preview(u.id, ev) });
    },
    // client error reports (public/static/err-report.js): logged only, never stored; no message content
    async 'POST /api/client-error'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.clientError.hit('u' + u.id, 10, 10 * MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many reports' }, { 'Retry-After': String(r.retryAfter) });
      let b = {}; try { b = (await H.readJson(req)) || {}; } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const clean = (v, n) => String(v || '').replace(/"[^"]*"|'[^']*'/g, '"…"').replace(/[^\x20-\x7e…]/g, '?').slice(0, n);
      const file = /^[A-Za-z0-9._-]{1,40}\.js$/.test(b.file || '') ? b.file : (b.file ? 'other' : '-');
      const page = /^\/[A-Za-z0-9/_-]{0,79}$/.test(b.page || '') ? b.page : '-';
      const ua = clean((req.headers['user-agent'] || '').replace(/\(([^)]*)\)/, (m, x) => '(' + x.split(';').slice(0, 2).join(';') + ')'), 120);
      console.warn(`[client-error] user=${u.id} page=${page} at=${file}:${Number(b.line) | 0}:${Number(b.col) | 0} msg=${clean(b.msg, 200)} ua=${ua}`);
      H.json(res, 200, { ok: true });
    },
    async 'POST /api/test-tip'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) return H.json(res, 403, { error: 'bad CSRF token' });
      const r = limits.testTip.hit('u' + u.id, 20, MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many test tips' }, { 'Retry-After': String(r.retryAfter) });
      const body = await H.readJson(req);
      const { event, error } = normalize({ ...body, platform: 'test', source: 'manual' }, {}, cfg.maxMessageLen);
      if (error) return H.json(res, 400, { error });
      // Alert style preview per donation type: rant / superchat / kicks / bits look (still a test event)
      const tt = String(body && body.test_type || '');
      if (tt === 'rant') event.event_type = 'rant';
      else if (tt === 'kicks') { event.event_type = 'kicks'; event.amount = Math.max(1, Math.round(Number(event.amount) || 100)); event.currency = 'KICKS'; }
      else if (tt === 'superchat') event.platform = 'youtube';
      else if (tt === 'bits') { event.bits = Math.max(1, Math.round((Number(event.amount) || 1) * 100)); }
      H.json(res, 200, { ok: true, event, ...ctx.hub.publish(u.id, event) });
    },
  };
};
