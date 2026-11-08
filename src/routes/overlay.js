'use strict';
// Token-authenticated endpoints: overlay page, overlay WebSocket, per-user Stripe webhook.
// Tokens are 256-bit random values; they are never logged.
const fs = require('fs');
const path = require('path');
const H = require('../http');
const { versionAssets } = require('../build');
const { verifyStripeSignature, stripeSessionToEvent, minorToMajor } = require('../stripe');
const { normalize } = require('../events');

const OVERLAY_HTML = path.join(__dirname, '..', '..', 'public', 'overlay.html');
const TOKEN = '([A-Za-z0-9_-]{20,100})';
const MAX_STRIPE_BODY = 256 * 1024;

module.exports = function overlayRoutes(ctx) {
  const { cfg, store, cr, limits, log } = ctx;
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  const badToken = (req) => limits.badToken.hit(ip(req), 30, 60e3).ok;   // slows token guessing
  const tokenBlocked = (req) => !limits.badToken.blocked(ip(req), 30).ok;

  // GET /overlay/<token>
  ctx.addDynamic('GET', new RegExp(`^/overlay/${TOKEN}$`), (req, res, m) => {
    if (tokenBlocked(req)) return H.json(res, 429, { error: 'too many requests' });
    if (!store.getUserByOverlayToken(m[1])) { badToken(req); return H.json(res, 404, { error: 'not found' }); }
    fs.readFile(OVERLAY_HTML, 'utf8', (err, data) => {
      if (err) return H.json(res, 500, { error: 'overlay missing' });
      H.send(res, 200, versionAssets(data), { 'Content-Type': 'text/html; charset=utf-8', ...H.csp({ ...H.GIPHY_CSP, frame: ['https://www.youtube-nocookie.com', 'https://clips.twitch.tv'] }) });
    });
  });

  // WebSocket upgrade: /ws/<token>
  ctx.onUpgrade = (req, socket, head) => {
    const reject = (code, text) => { try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* ignore */ } };
    let pathname;
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { return reject(400, 'Bad Request'); }
    const m = new RegExp(`^/ws/${TOKEN}$`).exec(pathname);
    if (!m) return reject(404, 'Not Found');
    if (tokenBlocked(req)) return reject(429, 'Too Many Requests');
    const user = store.getUserByOverlayToken(m[1]);
    if (!user) { badToken(req); return reject(404, 'Not Found'); }
    if (!ctx.hub.attach(req, socket, head, user)) return reject(503, 'Service Unavailable');
  };

  // POST /webhook/stripe/<webhookToken>: verified with THAT user's signing secret only.
  ctx.addDynamic('POST', new RegExp(`^/webhook/stripe/${TOKEN}$`), async (req, res, m) => {
    if (tokenBlocked(req)) return H.json(res, 429, { error: 'too many requests' });
    const user = store.getUserByWebhookToken(m[1]);
    if (!user) { badToken(req); return H.json(res, 404, { error: 'not found' }); }
    if (!limits.webhook.hit('u' + user.id, 300, 60e3).ok) return H.json(res, 429, { error: 'rate limited' });
    const integ = store.getIntegration(user.id, 'stripe');
    if (!integ) return H.json(res, 503, { error: 'stripe not configured for this account' });
    let secret;
    try { secret = cr.decrypt(integ.secret_enc, `u${user.id}:stripe`); } catch { return H.json(res, 503, { error: 'stripe secret unreadable; re-enter it in settings' }); }
    const raw = await H.readRaw(req, MAX_STRIPE_BODY);   // raw bytes: must not be re-serialised before verifying
    if (!verifyStripeSignature(raw, req.headers['stripe-signature'], secret)) return H.json(res, 400, { error: 'bad signature' });
    let evt;
    try { evt = JSON.parse(raw.toString('utf8')); } catch { return H.json(res, 400, { error: 'invalid JSON' }); }
    const [code, out] = handleStripeEvent(user, evt, 'stripe');
    H.json(res, code, out);
  });
  // Shared by the per-user webhook above and the platform Connect webhook (src/routes/stripe-connect.js). Both feed the
  // same per-user de-duplication (pending tip status + processed event / session ids), so one payment = one alert even
  // when the streamer has both set up and Stripe delivers the same event twice.
  function handleStripeEvent(user, evt) {
    const session = evt && evt.data && evt.data.object;
    if (!evt || evt.type !== 'checkout.session.completed' || !session) return [200, { ok: true, ignored: 'event type' }];
    // hold-and-approve: authorised but not captured -> park it in the dashboard queue (no alert yet)
    if (session.payment_status === 'unpaid' && typeof session.payment_intent === 'string' && Number.isInteger(session.amount_total)) {
      const hid = (session.metadata && session.metadata.pending_tip_id) || session.client_reference_id;
      const hp = typeof hid === 'string' ? store.getPendingTip(user.id, hid) : null;
      if (hp && hp.provider === 'stripe' && store.setPendingHeld(user.id, hp.id, { pi: session.payment_intent, account: typeof evt.account === 'string' ? evt.account : null,
        amount: minorToMajor(session.amount_total, session.currency), currency: String(session.currency).toUpperCase() })) {
        ctx.hub.sseSend && ctx.hub.sseSend(user.id, 'held', { id: hp.id });
        return [200, { ok: true, held: true }];
      }
    }
    if (session.payment_status !== 'paid') return [200, { ok: true, ignored: `payment_status=${session.payment_status}` }];
    if (!Number.isInteger(session.amount_total) || typeof session.currency !== 'string') return [200, { ok: true, ignored: 'no amount/currency' }];
    // Checkout Session created by our tip page: donor/message/GIF come from the pending tip we stored (its id is in
    // metadata + client_reference_id, and the event is signed). Amount/currency always come from Stripe.
    const pendingId = (session.metadata && session.metadata.pending_tip_id) || session.client_reference_id;
    const pending = typeof pendingId === 'string' ? store.getPendingTip(user.id, pendingId) : null;
    const extIds = [evt.id && 'evt:' + evt.id, session.id && 'cs:' + session.id];
    if (pending && pending.provider === 'stripe') {
      const out = ctx.tips.completePending(user.id, pending, {
        amount: minorToMajor(session.amount_total, session.currency), currency: session.currency.toUpperCase(), source: 'stripe', extIds,
      });
      return [200, { ok: true, ...out }];
    }
    const { event, error } = normalize(stripeSessionToEvent(session), {}, cfg.maxMessageLen);
    if (error) { log.warn(`[stripe] user ${user.id} event dropped: ${error}`); return [200, { ok: true, ignored: error }]; }
    // dedupe (persistent, per user) by event id (retries) and session id (two events for one object)
    if (store.markProcessed(user.id, extIds)) return [200, { ok: true, duplicate: true }];
    return [200, { ok: true, ...ctx.hub.publish(user.id, event) }];
  }
  ctx.handleStripeEvent = handleStripeEvent;
  return {};
};
