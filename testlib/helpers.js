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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-test-'));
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
  app.close = async () => { await close(); fs.rmSync(dataDir, { recursive: true, force: true }); };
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
