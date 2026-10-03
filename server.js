'use strict';
// Minimal stream-alerts server: static pages + WebSocket broadcast + tip intake.
// Deps: ws only. Node >= 20.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createRumblePoller } = require('./src/rumble');

// ---- tiny .env loader (no dotenv dependency) ----
(function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const MAX_MESSAGE_LEN = Number(process.env.MAX_MESSAGE_LEN) || 300;
const MAX_BODY = 10 * 1024;
const MAX_STRIPE_BODY = 256 * 1024;  // Stripe events can be larger than tip payloads
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_TOLERANCE_SEC = 300;    // 5 minutes, same default as Stripe's libraries
const PUBLIC = path.join(__dirname, 'public');

// ---- in-memory state ----
const pending = [];   // alerts waiting because no overlay is connected (max 100)
const recent = [];    // last 20 alerts, for debugging (GET /api/recent)
let nextId = 1;

// ---- event normalisation ----
// Normalized shape: { platform, source, donor, amount, currency, message }
function normalize(input, defaults = {}) {
  const b = input && typeof input === 'object' ? input : {};
  const str = (v, max, fallback = '') =>
    (typeof v === 'string' || typeof v === 'number' ? String(v) : fallback).trim().slice(0, max);
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e7) {
    return { error: 'amount must be a non-negative number' };
  }
  const currency = str(b.currency, 3, defaults.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { error: 'currency must be a 3-letter code' };
  return {
    event: {
      platform: str(b.platform, 32, defaults.platform || 'unknown').toLowerCase(), // kick|rumble|x|other
      source: str(b.source, 32, defaults.source || 'unknown').toLowerCase(),       // powerchat|rants|kicks|manual|...
      donor: str(b.donor, 64, 'Anonymous') || 'Anonymous',
      amount: Math.round(amount * 100) / 100,
      currency,
      message: str(b.message, MAX_MESSAGE_LEN),
    },
  };
}

// ---- WebSocket broadcast + queue ----
const server = http.createServer(handle);
const wss = new WebSocketServer({ server, path: '/ws' });

function overlayCount() {
  let n = 0;
  for (const c of wss.clients) if (c.readyState === 1) n++;
  return n;
}
function send(ev) {
  const msg = JSON.stringify({ type: 'tip', ...ev });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}
function enqueue(event) {
  const ev = { id: nextId++, ts: Date.now(), ...event };
  if (ev.type === 'chat') {
    // Chat-TTS events are ephemeral: deliver only to a connected overlay; never queue/replay later.
    const delivered = overlayCount() > 0;
    if (delivered) send(ev);
    return { id: ev.id, delivered, queued: pending.length };
  }
  recent.push(ev); if (recent.length > 20) recent.shift();
  if (overlayCount() > 0) send(ev);
  else { pending.push(ev); if (pending.length > 100) pending.shift(); }
  return { id: ev.id, delivered: overlayCount() > 0, queued: pending.length };
}
wss.on('connection', (ws) => {
  // flush anything that arrived while no overlay was connected
  while (pending.length) send(pending.shift());
  ws.on('error', () => {});
});

// ---- HTTP helpers ----
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('invalid JSON'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---- Stripe ----
// Manual Stripe-Signature check: header "t=<unix>,v1=<hex>[,v1=<hex>...][,v0=...]";
// signed payload = `${t}.${rawBody}`, HMAC-SHA256 keyed with the whsec_ secret. Only v1 is used.
function verifyStripeSignature(rawBody, header, secret, now = Date.now()) {
  if (typeof header !== 'string' || !header) return false;
  let t = null; const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v; else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d+$/.test(t) || sigs.length === 0) return false;
  if (Math.abs(now / 1000 - Number(t)) > STRIPE_TOLERANCE_SEC) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(t + '.', 'utf8'), rawBody])).digest();
  let ok = false;
  for (const sig of sigs) {
    if (!/^[0-9a-f]{64}$/i.test(sig)) continue;
    if (crypto.timingSafeEqual(expected, Buffer.from(sig, 'hex'))) ok = true; // no early exit
  }
  return ok;
}
// Minor-unit exponent. Lists are my recollection of Stripe's currency docs (the page renders them
// client-side, so they could not be fetched): treat as unconfirmed. ISK/UGX are 2-decimal in the API.
const ZERO_DECIMAL = new Set('bif clp djf gnf jpy kmf krw mga pyg rwf vnd vuv xaf xof xpf'.split(' '));
const THREE_DECIMAL = new Set('bhd jod kwd omr tnd'.split(' '));
function minorToMajor(amountMinor, currency) {
  const c = String(currency || '').toLowerCase();
  const div = ZERO_DECIMAL.has(c) ? 1 : THREE_DECIMAL.has(c) ? 1000 : 100;
  return amountMinor / div;
}
function customFieldValue(session, key) {
  const fields = Array.isArray(session.custom_fields) ? session.custom_fields : [];
  // Match by key; fall back to label (Dashboard-created links may auto-generate keys: unconfirmed).
  const f = fields.find((x) => x && x.key === key) ||
    fields.find((x) => x && x.label && typeof x.label.custom === 'string' && x.label.custom.trim().toLowerCase() === key);
  if (!f) return '';
  if (f.text && typeof f.text.value === 'string') return f.text.value;
  return '';
}
function stripeSessionToEvent(session) {
  const donor = customFieldValue(session, 'name').trim() ||
    (session.customer_details && typeof session.customer_details.name === 'string' ? session.customer_details.name.trim() : '') ||
    'Anonymous';
  return {
    platform: 'any', source: 'stripe', donor,
    amount: minorToMajor(session.amount_total, session.currency),
    currency: session.currency,
    message: customFieldValue(session, 'message'),
  };
}
const seenStripe = new Map(); // event id / session id -> ts (in memory; resets on restart)
function stripeSeen(...ids) {
  const now = Date.now();
  for (const [k, ts] of seenStripe) if (now - ts > 7 * 864e5) seenStripe.delete(k);
  const dup = ids.some((i) => i && seenStripe.has(i));
  if (!dup) for (const i of ids) if (i) seenStripe.set(i, now);
  while (seenStripe.size > 5000) seenStripe.delete(seenStripe.keys().next().value);
  return dup;
}

function secretOk(req) {
  if (!WEBHOOK_SECRET) return false;
  const auth = req.headers['authorization'] || '';
  const given = req.headers['x-webhook-secret'] || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(WEBHOOK_SECRET).digest();
  return crypto.timingSafeEqual(a, b);
}
function serveFile(res, file, type) {
  fs.readFile(path.join(PUBLIC, file), (err, data) => {
    if (err) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const route = `${req.method} ${url.pathname}`;
  try {
    switch (route) {
      case 'GET /': res.writeHead(302, { Location: '/control' }); return res.end();
      case 'GET /overlay': return serveFile(res, 'overlay.html', 'text/html; charset=utf-8');
      case 'GET /control': return serveFile(res, 'control.html', 'text/html; charset=utf-8');
      case 'GET /health': return json(res, 200, { ok: true, overlays: overlayCount(), pending: pending.length });
      case 'GET /api/recent': return json(res, 200, recent);
      case 'GET /api/rumble/status': return json(res, 200, rumble.getStatus()); // never includes the API key
      case 'POST /api/test-tip': {
        // Local testing only: no secret. Keep HOST=127.0.0.1 unless you accept that.
        // Reject cross-site browser requests (a random web page can't spam your overlay).
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
          return json(res, 403, { error: 'cross-origin request rejected' });
        }
        const { event, error } = normalize(await readJson(req), { platform: 'test', source: 'manual' });
        if (error) return json(res, 400, { error });
        return json(res, 200, { ok: true, event, ...enqueue(event) });
      }
      case 'POST /webhook/tip': {
        if (!WEBHOOK_SECRET) return json(res, 503, { error: 'webhook disabled: set WEBHOOK_SECRET' });
        if (!secretOk(req)) return json(res, 401, { error: 'bad secret' });
        const { event, error } = normalize(await readJson(req));
        if (error) return json(res, 400, { error });
        return json(res, 200, { ok: true, event, ...enqueue(event) });
      }
      case 'POST /webhook/stripe': {
        if (!STRIPE_WEBHOOK_SECRET) return json(res, 503, { error: 'stripe webhook disabled: set STRIPE_WEBHOOK_SECRET' });
        const raw = await readRaw(req, MAX_STRIPE_BODY); // raw bytes: must not be re-serialised before verifying
        if (!verifyStripeSignature(raw, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET)) {
          return json(res, 400, { error: 'bad signature' });
        }
        let evt;
        try { evt = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        const session = evt && evt.data && evt.data.object;
        if (!evt || evt.type !== 'checkout.session.completed' || !session) {
          return json(res, 200, { ok: true, ignored: 'event type' });
        }
        if (session.payment_status !== 'paid') {
          return json(res, 200, { ok: true, ignored: `payment_status=${session.payment_status}` });
        }
        if (!Number.isInteger(session.amount_total) || typeof session.currency !== 'string') {
          return json(res, 200, { ok: true, ignored: 'no amount/currency' });
        }
        const { event, error } = normalize(stripeSessionToEvent(session));
        if (error) { console.warn('stripe event', evt.id, 'dropped:', error); return json(res, 200, { ok: true, ignored: error }); }
        // dedupe by event id (retries) and by session id (Stripe can emit two events for one object)
        if (stripeSeen(evt.id, session.id)) return json(res, 200, { ok: true, duplicate: true });
        return json(res, 200, { ok: true, event, ...enqueue(event) });
      }
      default:
        return json(res, 404, { error: 'not found' });
    }
  } catch (e) {
    return json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message });
  }
}

// ---- Rumble Live Stream API poller (enabled when RUMBLE_API_URL is set in .env) ----
const rumble = createRumblePoller({
  onRant(r) {
    const { event, error } = normalize({
      platform: 'rumble', source: 'rant', donor: r.username,
      amount: r.amountCents / 100, currency: 'USD', message: r.text,   // Rumble rants are in dollars (currency field unconfirmed)
    });
    if (error) return console.warn('[rumble] rant dropped:', error);
    enqueue(event);
  },
  onChat(c) {
    enqueue({ type: 'chat', platform: 'rumble', source: 'chat', user: c.username, message: c.text });
  },
});

server.listen(PORT, HOST, () => {
  console.log(`stream-alerts listening on http://${HOST}:${PORT}`);
  console.log(`  OBS browser source URL : http://${HOST}:${PORT}/overlay`);
  console.log(`  Control / test page    : http://${HOST}:${PORT}/control`);
  console.log(`  /webhook/stripe        : ${STRIPE_WEBHOOK_SECRET ? 'enabled (secret set)' : 'DISABLED (no STRIPE_WEBHOOK_SECRET)'}`);
  console.log(`  /webhook/tip           : ${WEBHOOK_SECRET ? 'enabled (secret set)' : 'DISABLED (no WEBHOOK_SECRET)'}`);
  console.log(`  /api/rumble/status     : ${process.env.RUMBLE_API_URL ? 'poller enabled' : 'poller DISABLED (no RUMBLE_API_URL)'}`);
  rumble.start();
});
