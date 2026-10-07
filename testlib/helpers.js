'use strict';
// Test helpers: in-process app on an ephemeral port, tiny cookie-jar HTTP client.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');

const SECRET = 'test-app-secret-test-app-secret-1234567890';
const quiet = () => {
  const lines = [];
  const rec = (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.message : JSON.stringify(x))).join(' '));
  return { info: rec, warn: rec, error: rec, log: rec, lines };
};

async function startApp(overrides = {}) {
  const logger = quiet();
  const ownDir = !overrides.dataDir;
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'sa-test-'));
  const app = createApp({
    appSecret: SECRET, dataDir, dbPath: ':memory:', logger,
    scrypt: { N: 1024, r: 8, p: 1 },                // fast hashing for tests
    rumblePollIntervalSec: 0.2, rumbleAllowLoopback: true,
    ...overrides,
  }, {});
  const addr = await app.listen(0, '127.0.0.1');
  app.url = `http://127.0.0.1:${addr.port}`;
  app.port = addr.port;
  app.logger = logger;
  app.dataDir = dataDir;
  const close = app.close.bind(app);
  app.close = async () => { await close(); if (ownDir) fs.rmSync(dataDir, { recursive: true, force: true }); };
  if (app.start) app.start();
  return app;
}

// Minimal client with a cookie jar. Does not follow redirects.
class Client {
  constructor(base) { this.base = base; this.jar = new Map(); }
  _store(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const [pair, ...attrs] = c.split(';'); const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim(), val = pair.slice(i + 1).trim();
      if (attrs.some((a) => /max-age=0/i.test(a)) || val === '') this.jar.delete(name); else this.jar.set(name, val);
    }
  }
  cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, p, { headers = {}, body, form, json } = {}) {
    const h = { ...headers }; let b = body;
    if (this.jar.size) h.cookie = this.cookieHeader();
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; b = new URLSearchParams(form).toString(); }
    if (json) { h['content-type'] = 'application/json'; b = JSON.stringify(json); }
    const res = await fetch(this.base + p, { method, headers: h, body: b, redirect: 'manual' });
    this._store(res);
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text), location: res.headers.get('location') };
  }
  get(p, o) { return this.req('GET', p, o); }
  post(p, o) { return this.req('POST', p, o); }
  async csrf(p = '/login') {
    const r = await this.get(p);
    const m = r.text.match(/name="csrf" content="([^"]+)"/);
    return m && m[1];
  }
  async signup(username, email, password = 'correct-horse-battery') {
    const csrf = await this.csrf('/signup');
    return this.post('/signup', { form: { _csrf: csrf, username, email, password } });
  }
  async login(identifier, password = 'correct-horse-battery') {
    const csrf = await this.csrf('/login');
    return this.post('/login', { form: { _csrf: csrf, identifier, password } });
  }
}

module.exports = { startApp, Client, SECRET };

// ---- overlay / stripe helpers ----
const WebSocket = require('ws');
const crypto = require('crypto');
function overlay(app, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/${token}`); const msgs = [];
    ws.on('message', (d) => { try { msgs.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
    ws.on('open', () => resolve({ ws, msgs, tips: () => msgs.filter((m) => m.type === 'tip'), chats: () => msgs.filter((m) => m.type === 'chat'), closed: new Promise((r) => ws.on('close', (code) => r(code))) }));
    ws.on('error', reject);
    ws.on('unexpected-response', (req, res) => reject(Object.assign(new Error('ws rejected ' + res.statusCode), { status: res.statusCode })));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, what = 'condition') {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what); await sleep(30); }
}
function stripeEvent({ amount = 500, currency = 'usd', name = 'Donor', message = 'hi', id, sessionId, status = 'paid' } = {}) {
  return {
    id: id || 'evt_' + crypto.randomBytes(8).toString('hex'), object: 'event', type: 'checkout.session.completed',
    data: { object: { id: sessionId || 'cs_test_' + crypto.randomBytes(8).toString('hex'), object: 'checkout.session', amount_total: amount, currency, payment_status: status,
      custom_fields: [{ key: 'name', label: { custom: 'Your name', type: 'custom' }, type: 'text', text: { value: name } }, { key: 'message', label: { custom: 'Message', type: 'custom' }, type: 'text', text: { value: message } }],
      customer_details: { name: 'Card Holder' } } },
  };
}
function signStripe(body, secret, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}
async function postStripe(app, token, evt, secret) {
  const body = JSON.stringify(evt);
  const r = await fetch(`${app.url}/webhook/stripe/${token}`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, secret) }, body });
  return { status: r.status, json: await r.json() };
}
// Sign up and return { client, user row, csrf }
async function newUser(app, name) {
  const client = new Client(app.url);
  const r = await client.signup(name, `${name}@example.com`);
  if (r.status !== 303) throw new Error('signup failed ' + r.status + r.text);
  const user = app.store.findUserByLogin(name);
  const csrf = await client.csrf('/dashboard');
  const settings = (path, form) => client.post(path, { form: { _csrf: csrf, ...form } });
  const testTip = (json) => client.post('/api/test-tip', { json, headers: { 'x-csrf-token': csrf } });
  return { client, user, csrf, settings, testTip, refresh: () => app.store.getUser(user.id) };
}
// raw request with an arbitrary Host header (fetch forbids overriding Host)
function rawGet(app, p, host) {
  return new Promise((resolve, reject) => {
    require('http').get({ host: '127.0.0.1', port: app.port, path: p, headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
}
module.exports.rawGet = rawGet;
module.exports.overlay = overlay;
module.exports.sleep = sleep;
module.exports.waitFor = waitFor;
module.exports.stripeEvent = stripeEvent;
module.exports.signStripe = signStripe;
module.exports.postStripe = postStripe;
module.exports.newUser = newUser;
