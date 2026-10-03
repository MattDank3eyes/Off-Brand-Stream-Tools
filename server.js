'use strict';
// Minimal stream-alerts server: static pages + WebSocket broadcast + tip intake.
// Deps: ws only. Node >= 20.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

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
      default:
        return json(res, 404, { error: 'not found' });
    }
  } catch (e) {
    return json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message });
  }
}

server.listen(PORT, HOST, () => {
  console.log(`stream-alerts listening on http://${HOST}:${PORT}`);
  console.log(`  OBS browser source URL : http://${HOST}:${PORT}/overlay`);
  console.log(`  Control / test page    : http://${HOST}:${PORT}/control`);
  console.log(`  /webhook/tip           : ${WEBHOOK_SECRET ? 'enabled (secret set)' : 'DISABLED (no WEBHOOK_SECRET)'}`);
});
