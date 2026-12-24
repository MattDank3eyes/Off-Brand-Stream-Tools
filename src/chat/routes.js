'use strict';
// HTTP + WebSocket routes of the chat subsystem.
//   token-authenticated (OBS):  GET /chat/<token>  /widget/viewers/<token>  /widget/emotes/<token>
//                               WS  /ws/chat/<token>?role=chat|tts|viewers|emotes   GET /chat-audio/<token>/<id>
//   Kick:                       POST /webhook/kick (signature-verified, one URL for the whole app)
//                               POST /settings/kick/connect -> id.kick.com -> GET /auth/kick/callback
//                               WS  /ws/kick-relay (cloud side of the local-mode relay, Bearer relay token)
//   logged in:                  GET /settings/chat  /dashboard/chat  /api/chat/status  /api/chat/stream (SSE)
//                               POST /settings/chat  /settings/kick/disconnect  /settings/chat/relay
//                               POST /api/chat/tts  /api/chat/moderate  /api/chat/adapter  (JSON + X-CSRF-Token)
const { WebSocketServer } = require('ws');
const H = require('../http');
const { errorPage } = require('../views');
const { newToken, sha256hex, safeEqual } = require('../crypto');
const { authPage } = require('../views');
const { pkcePair } = require('./kick-api');
const { broadcasterId } = require('./kick-events');
const { validateChatSettings } = require('./settings');
const { parseChannel } = require('./monitor');
const { overlayHtml, chatSettingsPage, chatPanelPage, linksPage, OVERLAY_CSP, PAGE_CSP } = require('./views');

const TOKEN = '([A-Za-z0-9_-]{20,100})';
const MAX_KICK_BODY = 256 * 1024;
const OAUTH_TTL_MS = 10 * 60e3;
const FLASH = { tts: 'Chat TTS settings saved.', overlay: 'Chat overlay settings saved.', viewers: 'Viewer count widget saved.', kick: 'Kick connected. Subscribing to events...', kick_removed: 'Kick disconnected.', relay_revoked: 'Relay token revoked.' };

module.exports = function chatRoutes(ctx, chat) {
  const { cfg, store, cr, auth, limits, log } = ctx;
  try { store.db.exec("ALTER TABLE user_settings ADD COLUMN chat_density TEXT NOT NULL DEFAULT 'cozy'"); } catch { /* exists */ }
  const densityOf = (uid) => { try { const r = store.db.prepare('SELECT chat_density FROM user_settings WHERE user_id = ?').get(uid); return r && r.chat_density === 'compact' ? 'compact' : 'cozy'; } catch { return 'cozy'; } };
  ctx.chatDensity = densityOf;
  const MIN = 60e3;
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  const badToken = (req) => limits.badToken.hit(ip(req), 30, 60e3).ok;
  const tokenBlocked = (req) => !limits.badToken.blocked(ip(req), 30).ok;
  const oauthPending = new Map();   // state -> { uid, sid, verifier, scopes, exp }
  const base = (req) => H.baseUrl(req, cfg);
  // form-action must allow the Kick OAuth host (redirect after POST /settings/kick/connect); configurable for mocks
  let idOrigin = 'https://id.kick.com';
  try { idOrigin = new URL(chat.cfg.kick.idBase).origin; } catch { /* keep default */ }
  const pageCsp = PAGE_CSP.replace('https://id.kick.com', idOrigin);
  const html = (res, code, body) => H.send(res, code, body, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp });

  // ---- guards (same rules as src/routes/pages.js) ----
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
  async function postJson(req, res) {
    const u = auth.currentUser(req);
    if (!u) { H.json(res, 401, { error: 'not logged in' }); return null; }
    if (!H.contentTypeIs(req, 'application/json')) { H.json(res, 415, { error: 'send JSON' }); return null; }
    if (!auth.csrfOk(req, res, req.headers['x-csrf-token'])) { H.json(res, 403, { error: 'bad CSRF token' }); return null; }
    if (!limits.settings.hit('chat-api:u' + u.id, 120, MIN).ok) { H.json(res, 429, { error: 'too many requests' }); return null; }
    return { u, body: await H.readJson(req) };
  }

  function renderSettings(req, res, u, { status = 200, error, flash } = {}) {
    const st = chat.statusFor(u.id);
    st.hasRelayToken = !!chat.chatStore.relayInfo(u.id);
    html(res, status, chatSettingsPage({
      user: u, csrf: auth.csrfToken(req, res), s: chat.getSettings(u.id), base: base(req), token: u.overlay_token, status: st, local: cfg.local,
      flash, error,
    }));
  }

  // ---------------------------------------------------------------- OBS pages
  for (const [kind, re] of [['chat', `^/chat/${TOKEN}$`], ['viewers', `^/widget/viewers/${TOKEN}$`], ['emotes', `^/widget/emotes/${TOKEN}$`]]) {
    ctx.addDynamic('GET', new RegExp(re), (req, res, m) => {
      if (tokenBlocked(req)) return H.json(res, 429, { error: 'too many requests' });
      const ou = store.getUserByOverlayToken(m[1]);
      if (!ou) { badToken(req); return H.json(res, 404, { error: 'not found' }); }
      // viewer count + emote wall may be framed by the one overlay (/studio/<token>, same origin) only
      const frameable = kind !== 'chat';
      H.send(res, 200, overlayHtml(kind, kind === 'viewers' ? chat.getSettings(ou.id).viewerWidget : null), { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': frameable ? OVERLAY_CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'") : OVERLAY_CSP, ...(frameable ? { 'X-Frame-Options': 'SAMEORIGIN' } : {}) });
    });
  }
  ctx.addDynamic('GET', new RegExp(`^/chat-audio/${TOKEN}/([A-Za-z0-9_-]{8,40})$`), (req, res, m) => {
    if (tokenBlocked(req)) return H.json(res, 429, { error: 'too many requests' });
    const u = store.getUserByOverlayToken(m[1]);
    if (!u) { badToken(req); return H.json(res, 404, { error: 'not found' }); }
    const a = chat.getAudio(u.id, m[2]);
    if (!a) return H.json(res, 404, { error: 'expired' });
    H.send(res, 200, a.data, { 'Content-Type': a.mime, 'Content-Length': String(a.data.length), 'Cache-Control': 'private, max-age=600' });
  });

  // POST /overlay-tts/<overlay token>  JSON { text } -> { url } (tip alert speech when the overlay browser has no voices)
  ctx.addDynamic('POST', new RegExp(`^/overlay-tts/${TOKEN}$`), async (req, res, m) => {
    if (tokenBlocked(req)) return H.json(res, 429, { error: 'too many requests' });
    const u = store.getUserByOverlayToken(m[1]);
    if (!u) { badToken(req); return H.json(res, 404, { error: 'not found' }); }
    if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
    if (!limits.settings.hit('otts' + u.id, 30, MIN).ok) return H.json(res, 429, { error: 'slow down' });
    let b; try { b = await H.readJson(req, 4096); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
    const text = typeof b.text === 'string' ? b.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
    if (!text) return H.json(res, 400, { error: 'no text' });
    try { H.json(res, 200, { url: await chat.alertSpeech(u.id, text) }); }
    catch (e) { H.json(res, e.status || 502, { error: e.status ? e.message : 'TTS failed' }); }
  });

  // ---------------------------------------------------------------- WebSockets
  const relayWss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const prevUpgrade = ctx.onUpgrade;
  ctx.onUpgrade = (req, socket, head) => {
    const reject = (code, text) => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* ignore */ } };
    let url; try { url = new URL(req.url, 'http://x'); } catch { return reject(400, 'Bad Request'); }
    const m = new RegExp(`^/ws/chat/${TOKEN}$`).exec(url.pathname);
    if (m) {
      if (tokenBlocked(req)) return reject(429, 'Too Many Requests');
      const user = store.getUserByOverlayToken(m[1]);
      if (!user) { badToken(req); return reject(404, 'Not Found'); }
      chat.ensureUser(user.id);
      const role = url.searchParams.get('role') || 'chat';
      const tts = url.searchParams.get('tts') !== '0';
      if (!chat.hub.attach(req, socket, head, user, { role, tts })) return reject(503, 'Service Unavailable');
      return;
    }
    if (url.pathname === '/ws/kick-relay') {
      if (cfg.local) return reject(404, 'Not Found');
      if (tokenBlocked(req)) return reject(429, 'Too Many Requests');
      const mm = /^Bearer\s+(\S{20,200})$/.exec(String(req.headers.authorization || ''));
      const uid = mm && chat.chatStore.userByRelayToken(mm[1]);
      if (!uid) { badToken(req); return reject(401, 'Unauthorized'); }
      const set = chat.relayClients.get(uid) || new Set();
      if (set.size >= 3) return reject(503, 'Service Unavailable');
      relayWss.handleUpgrade(req, socket, head, (ws) => {
        set.add(ws); chat.relayClients.set(uid, set);
        ws.alive = true;
        ws.on('pong', () => { ws.alive = true; });
        ws.on('error', () => {});
        ws.on('close', () => { set.delete(ws); if (!set.size) chat.relayClients.delete(uid); });
        const acct = chat.chatStore.getKick(uid);
        ws.send(JSON.stringify({ type: 'hello', broadcasterUserId: acct ? acct.broadcaster_user_id : null }));
        const v = chat.viewersPayload(uid).platforms.kick;
        if (v) ws.send(JSON.stringify({ type: 'viewers', count: v.count, live: v.live }));
      });
      return;
    }
    return prevUpgrade(req, socket, head);
  };
  const relayHb = setInterval(() => {
    for (const set of chat.relayClients.values()) for (const ws of set) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch { /* ignore */ } }
  }, 25000);
  relayHb.unref();

  // ---------------------------------------------------------------- Sign in with Kick helpers
  const loginCookie = (req) => (auth.secureFor(req) ? '__Host-kl' : 'kl');
  const authCsp = () => H.csp({ form: [idOrigin] });
  function kickAuthFail(req, res, intent, status, error) {
    const mode = intent === 'signup' && cfg.signupEnabled ? 'signup' : 'login';
    H.html(res, status, authPage({ mode, csrf: auth.csrfToken(req, res), error, signupEnabled: cfg.signupEnabled, kickLogin: chat.cfg.kick.enabled }), authCsp());
  }
  // Kick usernames -> a valid, unused username here (3-32 of A-Z a-z 0-9 _ -), de-duplicated with -2, -3, ...
  function usernameFromKick(name) {
    let base = String(name || '').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[_-]+/, '').slice(0, 28);
    if (base.length < 3) base = ('kick_' + base).slice(0, 28);
    if (!store.getUserByUsername(base)) return base;
    for (let i = 2; i < 1000; i++) { const c = `${base}-${i}`; if (!store.getUserByUsername(c)) return c; }
    return `${base.slice(0, 20)}-${newToken(4).replace(/[^A-Za-z0-9]/g, 'x').slice(0, 6)}`;
  }
  async function kickLoginCallback(req, res, entry) {
    const fail = (status, msg) => kickAuthFail(req, res, entry.intent, status, msg);
    const nonce = H.parseCookies(req)[loginCookie(req)] || '';
    H.addCookie(res, H.cookieString(loginCookie(req), '', { maxAge: 0, secure: auth.secureFor(req) }));
    if (entry.exp < Date.now() || !nonce || !safeEqual(sha256hex(nonce), entry.nonceHash)) return fail(400, 'Kick sign-in expired or did not start in this browser. Try again.');
    if (auth.currentUser(req)) return H.redirect(res, '/dashboard');
    if (req.query.get('error')) return fail(400, `Kick sign-in was cancelled (${String(req.query.get('error')).slice(0, 60)}).`);
    const code = req.query.get('code');
    if (!code || code.length > 2048) return fail(400, 'Kick did not return an authorization code.');
    let tok, me;
    try { tok = await chat.kickApi.exchangeCode(code, entry.verifier); me = await chat.kickApi.me(tok.access_token); }
    catch (e) { log.warn(`[kick] sign-in failed: ${e.message}`); return fail(502, 'Kick sign-in failed: ' + e.message); }
    const tokenRow = (uid) => ({ user_id: uid, broadcaster_user_id: me.userId, username: me.name, scopes: tok.scope || entry.scopes.join(' '), token_enc: cr.encrypt(JSON.stringify(tok), `u${uid}:kick`) });
    let acct = chat.chatStore.kickByBroadcaster(me.userId);
    let user = acct && store.getUser(acct.user_id);
    if (user) {
      chat.chatStore.putKick(tokenRow(user.id));          // fresh token for the linked channel
      log.info(`[auth] user ${user.id} signed in with Kick`);
    } else {
      if (!cfg.signupEnabled) return fail(403, 'No account here is linked to that Kick channel, and sign-up is disabled on this server. Log in with your password and link Kick under Settings.');
      const r = limits.signup.hit('ip:' + ip(req), 10, 60 * MIN);
      if (!r.ok) return fail(429, 'Too many attempts. Try again later.');
      let created = null;
      for (let i = 0; i < 3 && !created; i++) {
        // placeholder address: never shown as a login email, never matched against existing accounts
        const email = i ? `kick-${me.userId}-${newToken(6).replace(/[^A-Za-z0-9]/g, 'x')}@kick-login.invalid` : `kick-${me.userId}@kick-login.invalid`;
        const c = store.createUser({ username: usernameFromKick(me.name), email, passwordHash: '', maxUsers: cfg.maxUsers });
        if (c.user) created = c.user;
        else if (c.error === 'user_limit') return fail(503, 'This server has reached its user limit.');
      }
      if (!created) return fail(500, 'Could not create the account. Try again.');
      user = created;
      chat.chatStore.putKick(tokenRow(user.id));
      log.info(`[auth] new account id=${user.id} via Kick`);
    }
    auth.endSession(req, res);
    auth.startSession(req, res, user.id);
    const st = chat.ensureUser(user.id);
    if (st) st.adapters.kick.reconnect().catch(() => {});
    H.redirect(res, acct ? '/dashboard' : '/dashboard?welcome=kick');
  }

  // ---------------------------------------------------------------- Kick webhook
  ctx.addRoutes({
    async 'POST /webhook/kick'(req, res) {
      if (!limits.webhook.hit('kick-ip:' + ip(req), 1200, MIN).ok) return H.json(res, 429, { error: 'rate limited' });
      const raw = await H.readRaw(req, MAX_KICK_BODY);
      const h = req.headers;
      const messageId = String(h['kick-event-message-id'] || ''), timestamp = String(h['kick-event-message-timestamp'] || '');
      const signature = String(h['kick-event-signature'] || ''), type = String(h['kick-event-type'] || '');
      if (!messageId || !timestamp || !signature || !type || messageId.length > 100 || timestamp.length > 64 || type.length > 64) return H.json(res, 400, { error: 'missing Kick-Event headers' });
      let ok;
      try { ok = await chat.keyCache.verify({ messageId, timestamp, rawBody: raw, signature }); }
      catch (e) { log.warn('[kick] webhook: ' + e.message); return H.json(res, 503, { error: 'public key unavailable' }); }
      if (!ok) return H.json(res, 401, { error: 'bad signature' });
      let payload; try { payload = JSON.parse(raw.toString('utf8')); } catch { return H.json(res, 400, { error: 'invalid JSON' }); }
      const bid = broadcasterId(payload);
      const acct = bid !== null ? chat.chatStore.kickByBroadcaster(bid) : null;
      if (!acct) return H.json(res, 200, { ok: true, ignored: 'unknown broadcaster' });
      if (chat.dedupe(acct.user_id, messageId)) return H.json(res, 200, { ok: true, duplicate: true });
      chat.relaySend(acct.user_id, { type: 'kick_webhook', messageId, timestamp, signature, eventType: type, eventVersion: String(h['kick-event-version'] || ''), body: raw.toString('utf8') });
      try { chat.handleKick(acct.user_id, type, payload, messageId); } catch (e) { log.error(`[user ${acct.user_id}] [kick] event handling failed: ${e.message}`); }
      H.json(res, 200, { ok: true });
    },

    // ---------------------------------------------------------------- Kick OAuth (account linking lives on /settings)
    async 'POST /settings/kick/connect'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (!chat.cfg.kick.enabled) return ctx.renderSettings(req, res, p.u, { status: 400, error: "Kick isn't set up on this server yet, so there is nothing to connect. The server admin has to register a Kick app first." });
      const scopes = ['user:read', 'channel:read', 'channel:write', 'events:subscribe', 'chat:write', 'streamkey:read'];   // chat:write: chat commands bot replies   // channel:read: subscriber count; channel:write: Stream info editor (title/category)   // streamkey:read: Destinations ingest
      if (p.f.mod_delete) scopes.push('moderation:chat_message:manage');
      if (p.f.mod_ban) scopes.push('moderation:ban');
      const now = Date.now();
      for (const [k, v] of oauthPending) if (v.exp < now) oauthPending.delete(k);
      while (oauthPending.size >= 1000) oauthPending.delete(oauthPending.keys().next().value);
      const state = newToken(24); const { verifier, challenge } = pkcePair();
      oauthPending.set(state, { uid: p.u.id, sid: auth.currentSession(req).id, verifier, scopes, exp: now + OAUTH_TTL_MS });
      H.redirect(res, chat.kickApi.authorizeUrl({ state, challenge, scopes }));
    },
    // ---- Sign in / sign up with Kick (same OAuth 2.1 + PKCE flow, same callback URL) ----
    // Logged-out users only. The state is bound to this browser with a short-lived HttpOnly cookie (nonce); accounts
    // are found ONLY by the linked Kick broadcaster id, never merged by email. New accounts respect SIGNUP_ENABLED.
    async 'POST /auth/kick/login'(req, res) {
      if (cfg.local) return H.redirect(res, '/dashboard');
      if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) return H.html(res, 415, errorPage(415, 'Unsupported content type.'));
      const f = await H.readForm(req);
      if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, errorPage(403, 'Invalid or missing CSRF token. Go back, reload the page and try again.'));
      if (auth.currentUser(req)) return H.redirect(res, '/dashboard');
      const intent = f.intent === 'signup' ? 'signup' : 'login';
      if (!chat.cfg.kick.enabled) return kickAuthFail(req, res, intent, 400, "Sign in with Kick isn't set up on this server yet.");
      const r = limits.login.hit('kick-ip:' + ip(req), 30, 10 * MIN);
      if (!r.ok) return kickAuthFail(req, res, intent, 429, 'Too many attempts. Try again later.');
      const now = Date.now();
      for (const [k, v] of oauthPending) if (v.exp < now) oauthPending.delete(k);
      while (oauthPending.size >= 1000) oauthPending.delete(oauthPending.keys().next().value);
      const state = newToken(24), nonce = newToken(24); const { verifier, challenge } = pkcePair();
      const scopes = ['user:read', 'channel:read', 'events:subscribe'];
      oauthPending.set(state, { mode: 'login', intent, nonceHash: sha256hex(nonce), verifier, scopes, exp: now + OAUTH_TTL_MS });
      H.addCookie(res, H.cookieString(loginCookie(req), nonce, { maxAge: OAUTH_TTL_MS / 1000, secure: auth.secureFor(req) }));
      H.redirect(res, chat.kickApi.authorizeUrl({ state, challenge, scopes }));
    },
    async 'GET /auth/kick/callback'(req, res) {
      const state = req.query.get('state') || '';
      const desk = ctx.desktopBroker && ctx.desktopBroker.handoff(state);
      if (desk) {
        try { return H.redirect(res, await ctx.desktopBroker.finish(desk, req.query.get('code') || '')); }
        catch (e) { return H.html(res, e.status || 502, e.message); }
      }
      const entry = oauthPending.get(state);
      if (entry) oauthPending.delete(state);
      if (entry && entry.mode === 'login') return kickLoginCallback(req, res, entry);
      const u = requireUser(req, res); if (!u) return;
      if (!entry || entry.exp < Date.now() || entry.uid !== u.id || entry.sid !== auth.currentSession(req).id) {
        return ctx.renderSettings(req, res, u, { status: 400, error: 'Kick login expired or did not start from this session. Try "Connect Kick" again.' });
      }
      if (req.query.get('error')) return ctx.renderSettings(req, res, u, { status: 400, error: `Kick authorization was not granted (${String(req.query.get('error')).slice(0, 60)}).` });
      const code = req.query.get('code');
      if (!code || code.length > 2048) return ctx.renderSettings(req, res, u, { status: 400, error: 'Kick did not return an authorization code.' });
      let tok, me;
      try { tok = await chat.kickApi.exchangeCode(code, entry.verifier); me = await chat.kickApi.me(tok.access_token); }
      catch (e) { log.warn(`[user ${u.id}] [kick] OAuth failed: ${e.message}`); return ctx.renderSettings(req, res, u, { status: 502, error: 'Kick login failed: ' + e.message }); }
      const other = chat.chatStore.kickByBroadcaster(me.userId);
      if (other && other.user_id !== u.id) return ctx.renderSettings(req, res, u, { status: 409, error: 'That Kick channel is already connected to another account on this server.' });
      chat.chatStore.putKick({ user_id: u.id, broadcaster_user_id: me.userId, username: me.name, scopes: tok.scope || entry.scopes.join(' '), token_enc: cr.encrypt(JSON.stringify(tok), `u${u.id}:kick`) });
      log.info(`[user ${u.id}] [kick] connected channel ${me.userId}`);
      const st = chat.ensureUser(u.id);
      st.adapters.kick.reconnect().catch(() => {});
      H.redirect(res, '/settings?saved=kick#kick');
    },
    async 'POST /settings/kick/disconnect'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (!cfg.local && !p.u.password_hash) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Set a password first (Settings → Account): you sign in with Kick, so disconnecting it now would lock you out.' });
      const st = chat.ensureUser(p.u.id); const k = st.adapters.kick;
      if (k.account && k.account()) {
        try {
          await k.call(async (tok) => {
            const subs = await chat.kickApi.listSubscriptions(tok);
            await chat.kickApi.unsubscribe(tok, subs.map((s) => s.id).filter(Boolean));
            await chat.kickApi.revoke(tok);
          });
        } catch (e) { log.warn(`[user ${p.u.id}] [kick] cleanup on disconnect failed: ${e.message}`); }
      }
      chat.chatStore.deleteKick(p.u.id);
      await k.stop(); k.start().catch(() => {});
      if (st.viewers.kick) delete st.viewers.kick;
      H.redirect(res, '/settings?saved=kick_removed#kick');
    },
    // "Monitor by username": one public channel per platform (read-only). X is stored for later (pending API access).
    async 'POST /settings/monitor'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const platform = String(p.f.platform || '');
      if (!['kick', 'rumble', 'x'].includes(platform)) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Unknown platform.' });
      const anchor = `#${platform}`;
      if (p.f.action === 'remove') { chat.setMonitor(p.u.id, platform, null); log.info(`[user ${p.u.id}] [monitor] ${platform} removed`); return H.redirect(res, `/settings?saved=monitor_removed${anchor}`); }
      if (platform !== 'x' && !chat.monitorHub) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Username monitoring is turned off on this server.' });
      const v = parseChannel(platform, p.f.channel);
      if (v.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: v.error });
      if (!limits.settings.hit('monitor:u' + p.u.id, 20, 10 * MIN).ok) return ctx.renderSettings(req, res, p.u, { status: 429, error: 'Too many channel changes. Try again in a few minutes.' });
      chat.setMonitor(p.u.id, platform, v.value);
      log.info(`[user ${p.u.id}] [monitor] ${platform} set`);
      H.redirect(res, `/settings?saved=${platform === 'x' ? 'monitor_x' : 'monitor'}${anchor}`);
    },
    async 'POST /settings/chat/relay'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      if (cfg.local) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Relay tokens are created on the cloud deployment.' });
      if (p.f.action === 'revoke') {
        chat.chatStore.deleteRelay(p.u.id);
        for (const ws of chat.relayClients.get(p.u.id) || []) { try { ws.close(4001, 'token revoked'); } catch { /* ignore */ } }
        return H.redirect(res, '/settings?saved=relay_revoked#kick-relay');
      }
      const t = chat.chatStore.newRelayToken(p.u.id);
      for (const ws of chat.relayClients.get(p.u.id) || []) { try { ws.close(4001, 'token replaced'); } catch { /* ignore */ } }
      ctx.renderSettings(req, res, p.u, { relayToken: t, flash: { text: 'Relay token created. Copy it now: it is not shown again.' } });
    },

    // ---------------------------------------------------------------- settings / dashboard pages
    'GET /settings/chat'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const code = req.query.get('saved');
      renderSettings(req, res, u, { flash: FLASH[code] ? { text: FLASH[code] } : null });
    },
    async 'POST /settings/chat'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      const v = validateChatSettings(p.f, chat.getSettings(p.u.id), p.f.section);
      if (v.error) return ['alerts', 'viewers', 'chat_overlay', 'emote_wall'].includes(p.f.section) && ctx.renderAlerts ? ctx.renderAlerts(req, res, p.u, { status: 400, error: v.error }) : renderSettings(req, res, p.u, { status: 400, error: v.error });
      chat.chatStore.putSettingsRaw(p.u.id, v.value);
      chat.pushConfig(p.u.id);
      if (p.f.section === 'alerts') return H.redirect(res, '/alerts?saved=types#types');
      if (p.f.section === 'viewers' && ctx.studio && ctx.studio.fitViewerBox) ctx.studio.fitViewerBox(p.u.id, v.value.viewerWidget.layout);
      if (p.f.section === 'viewers') return H.redirect(res, '/alerts?saved=viewers#viewer-widget');
      if (p.f.section === 'chat_overlay') return H.redirect(res, '/alerts?saved=chat_overlay#w-chat');
      if (p.f.section === 'emote_wall') return H.redirect(res, '/alerts?saved=emote_wall#w-emotes');
      H.redirect(res, `/settings/chat?saved=${p.f.section === 'tts' ? 'tts' : p.f.section === 'viewers' ? 'viewers' : 'overlay'}#viewer-widget`);
    },
    'GET /dashboard/chat'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      html(res, 200, chatPanelPage({ density: densityOf(u.id), user: u, csrf: auth.csrfToken(req, res), base: base(req), token: u.overlay_token, tts: chat.statusFor(u.id).tts, chatPlatforms: chat.chatPlatforms(u.id), xState: chat.xState ? chat.xState(u.id) : '' }));
    },
    // ---- link catcher ----
    'GET /dashboard/links'(req, res) {
      const u = requireUser(req, res); if (!u) return;
      const q = String(req.query.get('q') || '').slice(0, 100);
      const cleared = req.query.get('cleared');
      html(res, 200, linksPage({ user: u, csrf: auth.csrfToken(req, res), q, links: chat.chatStore.listLinks(u.id, { q }), total: chat.chatStore.countLinks(u.id),
        flash: cleared !== null ? { text: `Removed ${Math.max(0, Number(cleared) || 0)} links.` } : null }));
    },
    'GET /api/links'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      const links = chat.chatStore.listLinks(u.id, { q: req.query.get('q') || '', after: req.query.get('after') || 0, limit: req.query.get('limit') || 500 });
      H.json(res, 200, { links, total: chat.chatStore.countLinks(u.id) });
    },
    async 'POST /settings/links/dismiss'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      chat.chatStore.deleteLink(p.u.id, p.f.id);
      const q = String(p.f.q || '').slice(0, 100);
      H.redirect(res, '/dashboard/links' + (q ? '?q=' + encodeURIComponent(q) : ''));
    },
    async 'POST /settings/links/clear'(req, res) {
      const p = await postForm(req, res); if (!p) return;
      H.redirect(res, '/dashboard/links?cleared=' + chat.chatStore.clearLinks(p.u.id));
    },
    'GET /api/chat/status'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, chat.statusFor(u.id));
    },
    'GET /api/chat/stream'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      chat.ensureUser(u.id);
      const hdr = { ...H.SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' };
      if (res._hsts) hdr['Strict-Transport-Security'] = 'max-age=31536000';
      res.writeHead(200, hdr);
      res.write('retry: 3000\n\n');
      res.write(`event: status\ndata: ${JSON.stringify(chat.statusFor(u.id))}\n\n`);
      res.write(`event: history\ndata: ${JSON.stringify(chat.hub.history(u.id).slice(-100))}\n\n`);
      chat.hub.addSse(u.id, res);
      if (ctx.team) ctx.team.trackStream(req, res);   // closed immediately if this member is removed
    },
    async 'POST /api/prefs/density'(req, res) {
      const p = await postJson(req, res); if (!p) return;
      const d = p.body.density === 'compact' ? 'compact' : 'cozy';
      store.db.prepare('UPDATE user_settings SET chat_density = ? WHERE user_id = ?').run(d, p.u.id);
      H.json(res, 200, { density: d });
    },
    async 'POST /api/chat/tts'(req, res) {
      const p = await postJson(req, res); if (!p) return;
      const st = chat.ensureUser(p.u.id);
      const a = p.body.action;
      if (a === 'skip') return H.json(res, 200, st.tts.skip());
      if (a === 'clear') return H.json(res, 200, st.tts.clear());
      if (a === 'kill') {   // one tap: silence chat TTS now (pause + clear + cut), and cut any alert that is speaking
        chat.setTtsControls(p.u.id, { paused: true }); const out = st.tts.kill();
        try { if (ctx.hub && ctx.hub.skip) ctx.hub.skip(p.u.id); } catch { /* ignore */ }
        return H.json(res, 200, { ...out, killed: true });
      }
      if (a === 'pause' || a === 'resume') return H.json(res, 200, chat.setTtsControls(p.u.id, { paused: a === 'pause' }).value);
      if (a === 'controls') {      // { rate?, intervalSec?, paused? } from the dashboard sliders
        const r = chat.setTtsControls(p.u.id, { rate: p.body.rate, intervalSec: p.body.intervalSec, paused: p.body.paused });
        return r.error ? H.json(res, 400, { error: r.error }) : H.json(res, 200, r.value);
      }
      if (a === 'test') {
        const r = limits.testTip.hit('chat-test:u' + p.u.id, 30, MIN);
        if (!r.ok) return H.json(res, 429, { error: 'too many test messages' });
        const out = chat.ingest(p.u.id, { platform: 'test', user: p.u.username.toLowerCase(), displayName: p.u.username, text: String(p.body.text || '').slice(0, 300), badges: [{ type: 'broadcaster', text: 'Broadcaster' }] });
        if (!out) return H.json(res, 400, { error: 'empty message' });
        return H.json(res, 200, { ok: true, tts: out.tts, overlays: chat.hub.count(p.u.id, 'chat'), ttsSink: !!chat.hub.ttsSink(p.u.id) });
      }
      H.json(res, 400, { error: 'unknown action' });
    },
    async 'POST /api/chat/adapter'(req, res) {
      const p = await postJson(req, res); if (!p) return;
      const st = chat.ensureUser(p.u.id); const a = st.adapters[p.body.platform];
      if (!a || p.body.action !== 'reconnect') return H.json(res, 400, { error: 'unknown platform/action' });
      await a.reconnect();
      H.json(res, 200, a.status());
    },
    // Ban / time out / unban one person on every platform they're linked on (Kick, Twitch, X, YouTube; Rumble has no API; unban: X)
    async 'POST /api/chat/mod-everywhere'(req, res) {
      const p = await postJson(req, res); if (!p) return;
      const { platform, user, action } = p.body || {};
      if (!['ban', 'timeout', 'unban'].includes(action)) return H.json(res, 400, { error: 'unknown action' });
      if (!ctx.viewers) return H.json(res, 503, { error: 'unavailable' });
      const v = ctx.viewers.lookup(p.u.id, String(platform || ''), String(user || ''));
      if (!v) return H.json(res, 404, { error: "We haven't seen that viewer in chat yet" });
      try { return H.json(res, 200, await ctx.viewers.modEverywhere(p.u.id, v.id, { action, minutes: p.body.minutes, reason: p.body.reason })); }
      catch (e) { return H.json(res, e.status || 502, { error: e.message }); }
    },
    async 'POST /api/chat/moderate'(req, res) {
      const p = await postJson(req, res); if (!p) return;
      const { platform, action, messageId } = p.body;
      if (platform !== 'kick') return H.json(res, 400, { error: 'moderation is only available for Kick' });
      const st = chat.ensureUser(p.u.id); const k = st.adapters.kick;
      if (!k.capabilities || !k.account()) return H.json(res, 400, { error: 'Kick is not connected with OAuth here' });
      const msg = chat.hub.history(p.u.id).find((m) => m.id === messageId && m.platform === 'kick');
      try {
        if (action === 'delete') {
          if (typeof messageId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(messageId)) return H.json(res, 400, { error: 'bad message id' });
          await k.deleteMessage(messageId);
          chat.removeMessage(p.u.id, messageId);
          return H.json(res, 200, { ok: true });
        }
        if (action === 'ban' || action === 'timeout') {
          const target = String(p.body.userId || (msg && msg.userId) || '');
          if (!/^\d{1,20}$/.test(target)) return H.json(res, 400, { error: 'unknown user id' });
          const minutes = action === 'timeout' ? Math.min(10080, Math.max(1, Math.floor(Number(p.body.minutes) || 10))) : undefined;
          await k.ban(target, minutes, String(p.body.reason || '').slice(0, 100));
          return H.json(res, 200, { ok: true });
        }
      } catch (e) { return H.json(res, e.status === 403 ? 403 : 502, { error: e.message }); }
      H.json(res, 400, { error: 'unknown action' });
    },
  });

  return {};
};
