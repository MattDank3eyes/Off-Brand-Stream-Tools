'use strict';
// Stripe Connect (Standard accounts, OAuth) - the easy path: "Connect with Stripe" on Settings > Payments.
//   POST /settings/stripe/connect   -> connect.stripe.com/oauth/authorize (scope read_write, CSRF state bound to user + session)
//   GET  /auth/stripe/callback      -> code exchanged at connect.stripe.com/oauth/token with the platform key; acct_ id stored
//   POST /settings/stripe/disconnect -> oauth/deauthorize, mapping removed
//   POST /webhook/stripe-connect    -> ONE platform endpoint (STRIPE_CONNECT_WEBHOOK_SECRET), routed by event.account
// Tips become direct charges on the streamer's own account (Stripe-Account header): the money never touches the platform.
// The per-user key + /webhook/stripe/<token> path keeps working; Connect is preferred when both are set (routes/tips.js).
// All routes except the webhook are owner-only (absent from team-perms RULES = default deny for team members).
const H = require('../http');
const { newToken } = require('../crypto');
const { verifyStripeSignature, connectAuthorizeUrl, connectExchangeCode, connectDeauthorize, CONNECT_BASE, stripeApi } = require('../stripe');

const OAUTH_TTL_MS = 10 * 60e3;
const MAX_BODY = 256 * 1024;

module.exports = function stripeConnectRoutes(ctx) {
  const { cfg, store, auth, log, limits } = ctx;
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS stripe_connect (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL UNIQUE, livemode INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
  db.exec('CREATE TABLE IF NOT EXISTS app_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  // OAuth-connected rows are ready at once (default 1); Account Links rows become ready when Stripe says charges_enabled
  if (!db.prepare('PRAGMA table_info(stripe_connect)').all().some((c) => c.name === 'charges_enabled')) db.exec('ALTER TABLE stripe_connect ADD COLUMN charges_enabled INTEGER NOT NULL DEFAULT 1');
  const q = {
    get: db.prepare('SELECT * FROM stripe_connect WHERE user_id = ?'),
    byAcct: db.prepare('SELECT * FROM stripe_connect WHERE account_id = ?'),
    put: db.prepare('INSERT INTO stripe_connect (user_id, account_id, livemode, created_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET account_id=excluded.account_id, livemode=excluded.livemode, created_at=excluded.created_at'),
    del: db.prepare('DELETE FROM stripe_connect WHERE user_id = ?'),
    delAcct: db.prepare('DELETE FROM stripe_connect WHERE account_id = ?'),
    setReady: db.prepare('UPDATE stripe_connect SET charges_enabled = ? WHERE account_id = ?'),
    kvGet: db.prepare('SELECT v FROM app_kv WHERE k = ?'),
    kvPut: db.prepare('INSERT INTO app_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
  };
  const sc = () => cfg.stripeConnect || {};
  // Modes: 'oauth' (STRIPE_CONNECT_CLIENT_ID set: legacy OAuth) | 'links' (platform key only: Accounts + Account Links).
  const mode = () => (!sc().platformKey ? '' : sc().clientId ? 'oauth' : 'links');
  // Webhook signing secret: env STRIPE_CONNECT_WEBHOOK_SECRET, else the one auto-created at startup (encrypted in app_kv).
  const WH_KV = 'stripe_connect_whsec', WH_AAD = 'app:stripe_connect_whsec';
  let storedSecret = null;
  const webhookSecret = () => {
    if (sc().webhookSecret) return sc().webhookSecret;
    if (storedSecret === null) { const r = q.kvGet.get(WH_KV); try { storedSecret = r ? ctx.cr.decrypt(r.v, WH_AAD) : ''; } catch { storedSecret = ''; } }
    return storedSecret;
  };
  const enabled = () => !!(mode() && webhookSecret());
  const api = (path, form, extra = {}) => stripeApi({ fetchImpl: ctx.fetchImpl, base: cfg.stripeApiBase || undefined, secretKey: sc().platformKey, path, form, ...extra });
  // Startup: key set but no webhook secret -> create the Connect webhook endpoint and keep its secret (never logged).
  ctx.stripeConnectSetup = async () => {
    if (!sc().platformKey || webhookSecret()) return;
    const pub = cfg.publicUrl || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '');
    if (!/^https:\/\//.test(pub) && !cfg.stripeApiBase) { log.warn('[stripe-connect] PUBLIC_URL (https) needed to auto-create the Connect webhook'); return; }
    try {
      const ep = await api('/v1/webhook_endpoints', { url: `${pub}/webhook/stripe-connect`, connect: 'true', description: 'Off-Brand Stream Tools: connected-account tips',
        enabled_events: ['checkout.session.completed', 'account.updated', 'account.application.deauthorized'] });
      if (!ep.secret || !/^whsec_/.test(ep.secret)) throw new Error('no secret returned');
      q.kvPut.run(WH_KV, ctx.cr.encrypt(ep.secret, WH_AAD)); storedSecret = ep.secret;
      log.info('[stripe-connect] Connect webhook endpoint created; signing secret stored encrypted');
    } catch (e) { const st = e.stripe || {}; log.warn(`[stripe-connect] webhook auto-create failed: status ${st.status || e.status || '?'}${st.code ? ' code=' + st.code : ''}`); }
  };
  const base = () => cfg.stripeConnectBase || CONNECT_BASE;
  const opts = () => ({ fetchImpl: ctx.fetchImpl, base: base(), platformKey: sc().platformKey });
  const redirectUri = (req) => `${H.baseUrl(req, cfg)}/auth/stripe/callback`;
  // -> { account, livemode } | null. Only used when Connect is enabled on this server.
  const accountFor = (userId) => { if (!enabled()) return null; const r = q.get.get(userId); return r && r.charges_enabled ? { account: r.account_id, livemode: !!r.livemode } : null; };
  ctx.stripeConnect = { enabled, accountFor, origin: () => new URL(base()).origin,
    mode,
    info: (userId) => { const r = q.get.get(userId); return r ? { account: r.account_id, livemode: !!r.livemode, ready: !!r.charges_enabled } : null; } };
  const linkFor = async (req, acct) => (await api('/v1/account_links', { account: acct, type: 'account_onboarding',
    refresh_url: `${H.baseUrl(req, cfg)}/settings/stripe/refresh`, return_url: `${H.baseUrl(req, cfg)}/auth/stripe/return` })).url;
  const syncAccount = async (uid, acct) => { const a = await api(`/v1/accounts/${encodeURIComponent(acct)}`, null, { method: 'GET' }); q.setReady.run(a.charges_enabled ? 1 : 0, acct); return a; };

  const pending = new Map();   // state -> { uid, sid, exp }
  const fail = (req, res, u, status, error) => ctx.renderSettings(req, res, u, { status, error });
  const logErr = (uid, what, e) => { const s = e.stripe || {}; log.warn(`[stripe-connect] user ${uid} ${what} failed: status ${s.status || e.status || '?'}${s.code ? ' code=' + s.code : ''}`); };

  return {
    async 'POST /settings/stripe/connect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (!enabled()) return fail(req, res, p.u, 400, 'Connect with Stripe is coming soon. For now use "Advanced: use your own keys" below.');
      if (mode() === 'links') {
        try {
          let row = q.get.get(p.u.id);
          if (!row) {
            const type = sc().accountType === 'express' ? 'express' : 'standard';
            const a = await api('/v1/accounts', { type, ...(p.u.email ? { email: p.u.email } : {}), metadata: { app_user_id: String(p.u.id) } });
            q.put.run(p.u.id, a.id, a.livemode ? 1 : 0, Date.now()); q.setReady.run(a.charges_enabled ? 1 : 0, a.id);
            log.info(`[stripe-connect] user ${p.u.id} created a ${type} connected account`);
            row = q.get.get(p.u.id);
          }
          return H.redirect(res, await linkFor(req, row.account_id));
        } catch (e) { logErr(p.u.id, 'account onboarding', e); return fail(req, res, p.u, 502, `Stripe onboarding failed: ${(e.stripe && e.stripe.message) || e.message}. Try again.`); }
      }
      const now = Date.now();
      for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
      while (pending.size >= 1000) pending.delete(pending.keys().next().value);
      const state = newToken(24);
      pending.set(state, { uid: p.u.id, sid: auth.currentSession(req).id, exp: now + OAUTH_TTL_MS });
      H.redirect(res, connectAuthorizeUrl({ clientId: sc().clientId, state, redirectUri: redirectUri(req), base: base() }));
    },
    async 'GET /auth/stripe/callback'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const state = req.query.get('state') || '';
      const entry = pending.get(state); if (entry) pending.delete(state);
      const me = auth.currentRealUser(req);
      if (!entry || entry.exp < Date.now() || entry.uid !== u.id || !me || me.id !== u.id || entry.sid !== auth.currentSession(req).id) {
        return fail(req, res, u, 400, 'Stripe sign-in expired or did not start from this session. Click "Connect with Stripe" again.');
      }
      if (req.query.get('error')) {
        log.info(`[stripe-connect] user ${u.id} authorization not granted: ${String(req.query.get('error')).slice(0, 40)}`);
        return fail(req, res, u, 400, `Stripe connection was not completed (${String(req.query.get('error')).slice(0, 60)}). Nothing changed.`);
      }
      const code = req.query.get('code');
      if (!code || code.length > 512) return fail(req, res, u, 400, 'Stripe did not return an authorization code. Try again.');
      let r;
      try { r = await connectExchangeCode({ ...opts(), code }); } catch (e) { logErr(u.id, 'oauth/token', e); return fail(req, res, u, 502, `Stripe connection failed: ${(e.stripe && e.stripe.message) || e.message}. Try again.`); }
      const other = q.byAcct.get(r.account);
      if (other && other.user_id !== u.id) return fail(req, res, u, 409, 'That Stripe account is already connected to another streamer on this site.');
      q.put.run(u.id, r.account, r.livemode ? 1 : 0, Date.now());
      log.info(`[stripe-connect] user ${u.id} connected a Stripe account (${r.livemode ? 'live' : 'test'})`);
      H.redirect(res, '/settings?saved=stripe_connected#stripe');
    },
    // Account Links: Stripe sends the streamer here when a link expired -> fresh link
    async 'GET /settings/stripe/refresh'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const row = q.get.get(u.id);
      if (mode() !== 'links' || !row) return H.redirect(res, '/settings#stripe');
      try { H.redirect(res, await linkFor(req, row.account_id)); } catch (e) { logErr(u.id, 'account_links', e); fail(req, res, u, 502, 'Stripe onboarding link failed. Try "Connect with Stripe" again.'); }
    },
    async 'GET /auth/stripe/return'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const row = q.get.get(u.id);
      if (!row) return H.redirect(res, '/settings#stripe');
      try { const a = await syncAccount(u.id, row.account_id); return H.redirect(res, a.charges_enabled ? '/settings?saved=stripe_connected#stripe' : '/settings?saved=stripe_pending#stripe'); }
      catch (e) { logErr(u.id, 'account check', e); return H.redirect(res, '/settings#stripe'); }
    },
    async 'POST /settings/stripe/disconnect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const row = q.get.get(p.u.id);
      if (row && mode() === 'oauth') {
        try { await connectDeauthorize({ ...opts(), clientId: sc().clientId, account: row.account_id }); } catch (e) { logErr(p.u.id, 'oauth/deauthorize', e); }
      }
      q.del.run(p.u.id);
      log.info(`[stripe-connect] user ${p.u.id} disconnected Stripe`);
      H.redirect(res, '/settings?saved=stripe_disconnected#stripe');
    },
    // One endpoint for every connected account; verified with the platform's Connect signing secret, routed by event.account.
    async 'POST /webhook/stripe-connect'(req, res) {
      if (!enabled()) return H.json(res, 503, { error: 'stripe connect not configured' });
      const raw = await H.readRaw(req, MAX_BODY);
      if (!verifyStripeSignature(raw, req.headers['stripe-signature'], webhookSecret())) return H.json(res, 400, { error: 'bad signature' });
      let evt;
      try { evt = JSON.parse(raw.toString('utf8')); } catch { return H.json(res, 400, { error: 'invalid JSON' }); }
      const acct = evt && typeof evt.account === 'string' ? evt.account : '';
      if (evt && evt.type === 'account.application.deauthorized' && acct) {
        if (q.delAcct.run(acct).changes) log.info('[stripe-connect] an account revoked access in Stripe; mapping removed');
        return H.json(res, 200, { ok: true });
      }
      if (evt && evt.type === 'account.updated' && acct) {
        const o = (evt.data && evt.data.object) || {};
        q.setReady.run(o.charges_enabled ? 1 : 0, acct);
        return H.json(res, 200, { ok: true });
      }
      const row = acct ? q.byAcct.get(acct) : null;
      if (!row) return H.json(res, 200, { ok: true, ignored: 'unknown account' });   // 2xx: no retries for accounts we don't know
      const user = store.getUser(row.user_id);
      if (!user) return H.json(res, 200, { ok: true, ignored: 'unknown account' });
      if (!limits.webhook.hit('u' + user.id, 300, 60e3).ok) return H.json(res, 429, { error: 'rate limited' });
      const [code, out] = ctx.handleStripeEvent(user, evt);
      H.json(res, code, out);
    },
  };
};
