'use strict';
// Security pass over every route: auth, CSRF, path traversal, XSS in chat/tip/donor text, upload paths, rate limits.
// The route list comes from the app itself, so a new route without a guard fails here.
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startApp, newUser, Client, waitFor } = require('../testlib/helpers');
const { chatSocket } = require('../testlib/chat-helpers');

// Routes that are public by design (own protection: signature, token in URL, CSRF on the public form, login itself).
// PWA: manifest, service worker, offline page and favicon are static and carry no user data.
const PUBLIC = new Set(['GET /login', 'GET /privacy', 'GET /terms', 'GET /support', 'GET /merch', 'GET /signup', 'POST /login', 'POST /signup', 'POST /logout', 'GET /', 'GET /api/media-info', 'POST /webhook/kick', 'GET /settings/x/callback', 'GET /webhook/x', 'POST /webhook/x', 'POST /webhook/tiktok', 'POST /auth/x/login', 'POST /webhook/stripe-connect', 'POST /auth/desktop/token', 'POST /auth/desktop/refresh', 'POST /auth/desktop/revoke',
  'GET /manifest.webmanifest', 'GET /sw.js', 'GET /offline', 'GET /favicon.ico']);
const XSS = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&';

function raw(app, path, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: app.port, path, method, headers }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
    r.on('error', reject); r.end();
  });
}

test('every non-public route requires login, and every state-changing route requires a CSRF token', async () => {
  const app = await startApp();
  try {
    const { routes } = app.ctx.routeTable();
    const anon = new Client(app.url);
    const A = await newUser(app, 'alice');
    let checked = 0;
    for (const r of routes) {
      if (PUBLIC.has(r)) continue;
      const [method, path] = r.split(' ');
      // 1) not logged in
      const opts = method === 'POST' ? { form: { x: '1' } } : {};
      const a = await anon.req(method, path, opts);
      assert.ok([302, 303, 401, 403].includes(a.status) && (a.status !== 303 || a.location === '/login'), `${r} without login -> ${a.status} ${a.location || ''}`);
      if ([302, 303].includes(a.status)) assert.strictEqual(a.location, '/login', r);
      // 2) logged in, no CSRF token (form and JSON variants)
      if (method === 'POST') {
        const f = await A.client.post(path, { form: { x: '1' } });
        const j = await A.client.post(path, { json: { x: 1 } });
        for (const [kind, res] of [['form', f], ['json', j]]) assert.ok([400, 403, 415].includes(res.status), `${r} (${kind}) without CSRF -> ${res.status}`);
        assert.ok(f.status === 403 || j.status === 403, `${r}: one of the variants must be rejected by the CSRF check`);
      }
      checked++;
    }
    assert.ok(checked >= 35, 'checked ' + checked + ' routes');
    // cross-site POST with a valid session but foreign Origin
    const x = await A.client.post('/settings/chat', { form: { _csrf: A.csrf, section: 'tts', mode: 'all' }, headers: { origin: 'https://evil.example' } });
    assert.strictEqual(x.status, 403);
  } finally { await app.close(); }
});

test('path traversal: static, media, overlays, audio and tip pages never escape their directories', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const t = A.user.overlay_token;
    for (const p of ['/static/../src/app.js', '/static/..%2fsrc%2fapp.js', '/static/%2e%2e/package.json', '/static/....//server.js',
      '/media/../../stream-alerts.db', '/media/..%2F..%2Fapp-secret', `/chat/${t}/../../src/app.js`, `/chat-audio/${t}/..%2f..%2fx`,
      '/tip/../settings', '/tip/alice%2f..%2f..%2fpackage.json', `/overlay/${t}%00.js`, '/static/style.css%00.js', '/static/.env', '/static/']) {
      const r = await raw(app, p);
      assert.ok([400, 404, 302].includes(r.status), `${p} -> ${r.status}`);
      assert.ok(!/require\(|"dependencies"|APP_SECRET|SQLite format/.test(r.body), `${p} leaked file content`);
    }
    // media of another user cannot be deleted or referenced
    const B = await newUser(app, 'bob');
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a90000000049454e44ae426082', 'hex');
    const up = await A.client.post('/api/media?kind=image', { body: png, headers: { 'x-csrf-token': A.csrf, 'content-type': 'image/png', 'x-file-name': '..%2F..%2Fevil.png' } });
    assert.strictEqual(up.status, 200, up.text);
    const id = up.json().id;
    assert.ok(!up.json().name.includes('/') && !up.json().name.includes('..%2F'), 'file name sanitized: ' + up.json().name);
    assert.strictEqual((await B.settings('/settings/media/delete', { id })).status, 404);
    const r = await B.settings('/settings/alerts', { event_type: 'tip', min_amount: '0', template: 'x', duration_ms: '5000', text_color: '#ffffff', bg_color: '#000000', accent_color: '#ffffff', font: 'system', image_source: 'upload', image_media: id, enabled: '1' });
    assert.strictEqual(r.status, 400, "B cannot use A's upload");
    // uploads with a fake type are refused (sniffed, not trusted)
    const fake = await A.client.post('/api/media?kind=image', { body: Buffer.from('<svg onload=alert(1)></svg>'), headers: { 'x-csrf-token': A.csrf, 'content-type': 'image/svg+xml' } });
    assert.strictEqual(fake.status, 415);
    const served = await raw(app, `/media/${id}`);
    assert.match(served.headers['content-security-policy'], /sandbox/); assert.strictEqual(served.headers['x-content-type-options'], 'nosniff');
  } finally { await app.close(); }
});

test('XSS: donor names, tip messages, chat text and usernames are escaped everywhere', async () => {
  const app = await startApp({ ttsEngines: { list: () => [], available: () => false, firstAvailable: () => null, synthesize: async () => { throw new Error('x'); } } });
  try {
    const A = await newUser(app, 'alice');
    app.store.updateProfile(A.user.id, { tip_enabled: 1, show_recent: 1, show_messages: 1, show_top: 1, display_name: XSS, bio: XSS });
    assert.strictEqual((await A.testTip({ donor: XSS, amount: 5, message: XSS })).status, 200);
    app.store.addAlert(A.user.id, { ts: Date.now(), platform: 'stripe', source: 'stripe', donor: XSS, amount: 7, currency: 'USD', message: XSS });
    app.ctx.chat.ingest(A.user.id, { platform: 'kick', user: 'evil', displayName: XSS, color: 'red;background:url(javascript:alert(1))', text: XSS, badges: [{ type: XSS, text: XSS }],
      fragments: [{ type: 'emote', name: XSS, url: 'javascript:alert(1)' }, { type: 'text', text: XSS }] });
    for (const p of ['/dashboard', '/stats', '/tip/alice', '/settings', '/settings/profile', '/dashboard/chat', '/settings/chat']) {
      const r = await A.client.get(p);
      assert.strictEqual(r.status, 200, p);
      assert.ok(!r.text.includes('<script>alert(1)') && !/<img src=x onerror/i.test(r.text), `${p} contains raw markup`);
      assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/, `${p} has a script CSP`);
    }
    const hist = app.ctx.chat.hub.history(A.user.id).at(-1);
    assert.ok(!hist.fragments.some((f) => f.type === 'emote'), 'javascript: emote URL dropped');
    assert.match(hist.color, /^#[0-9a-f]{6}$/);
    // overlay pages never inline user data (rendered by textContent in the browser; checked in headless Chrome too)
    const c = await chatSocket(app, A.user.overlay_token);
    await waitFor(() => c.of('history').length, 2000);
    assert.strictEqual(c.of('history')[0].msgs.at(-1).displayName, XSS.slice(0, 64), 'sent as data; the client renders text');
    c.close();
  } finally { await app.close(); }
});

test('rate limits on the new public endpoints', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    // test chat messages: 30/min per user
    let last;
    for (let i = 0; i < 32; i++) last = await A.client.post('/api/chat/tts', { json: { action: 'test', text: 'hi ' + i }, headers: { 'x-csrf-token': A.csrf } });
    assert.strictEqual(last.status, 429);
    // unknown overlay tokens: IP gets blocked after repeated misses (token guessing)
    let st;
    for (let i = 0; i < 35; i++) st = (await raw(app, `/chat/${'x'.repeat(30)}${String(i).padStart(4, '0')}`)).status;
    assert.strictEqual(st, 429);
    assert.strictEqual((await raw(app, `/widget/viewers/${A.user.overlay_token}`)).status, 429, 'blocked IP stays blocked for a while');
  } finally { await app.close(); }
});
