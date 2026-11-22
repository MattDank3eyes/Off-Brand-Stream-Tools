'use strict';
// OBSTcut is served only at /editor. Isolation headers stay on that tree.
// Dashboard, tip pages, overlays, OAuth callbacks, API, and webhooks keep src/http.js SECURITY_HEADERS.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { startApp, newUser } = require('../testlib/helpers');
const H = require('../src/http');
const { resolve } = require('../src/editor-static');

const BASE_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function raw(app, urlPath, method = 'GET', headers = {}) {
  return new Promise((resolveReq, reject) => {
    const r = http.request({ host: '127.0.0.1', port: app.port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}

function assertCurrentHeaders(headers, label) {
  for (const [name, value] of Object.entries(H.SECURITY_HEADERS)) {
    assert.strictEqual(headers[name.toLowerCase()], value, `${label} ${name}`);
  }
  assert.strictEqual(headers['cross-origin-embedder-policy'], undefined, `${label} must not set COEP`);
  assert.strictEqual(headers['cross-origin-resource-policy'], undefined, `${label} must not set CORP`);
  assert.ok(!String(headers['content-security-policy'] || '').includes('wasm-unsafe-eval'), `${label} CSP`);
}

test('SECURITY_HEADERS in src/http.js are unchanged', () => {
  assert.deepStrictEqual(H.SECURITY_HEADERS, {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': BASE_CSP,
  });
  assert.match(H.EDITOR_HEADERS['Content-Security-Policy'], /script-src 'self' 'wasm-unsafe-eval' blob:/);
  assert.match(H.EDITOR_HEADERS['Content-Security-Policy'], /worker-src blob: 'self'/);
  assert.match(H.EDITOR_HEADERS['Content-Security-Policy'], /img-src 'self' blob: data:/);
  assert.match(H.EDITOR_HEADERS['Content-Security-Policy'], /media-src 'self' blob: data:/);
  assert.strictEqual(H.EDITOR_HEADERS['Cross-Origin-Embedder-Policy'], 'require-corp');
  assert.strictEqual(H.EDITOR_HEADERS['Cross-Origin-Resource-Policy'], 'same-origin');
  assert.strictEqual(H.EDITOR_HEADERS['Cross-Origin-Opener-Policy'], 'same-origin');
});

test('vendored bundle is the pinned OBSTcut commit, built for /editor/', () => {
  const root = path.join(__dirname, '..');
  const pin = fs.readFileSync(path.join(root, 'vendor/obstcut/PINNED_SHA'), 'utf8').trim();
  assert.match(pin, /^[0-9a-f]{40}$/);
  assert.strictEqual(pin, '24d3d414bc12cb33e5a2d8446dc91f9354441a12');
  const html = fs.readFileSync(path.join(root, 'vendor/obstcut/web/index.html'), 'utf8');
  assert.match(html, /src="\/editor\/assets\//);
  assert.match(html, /OBSTcut|OBSTcut|title>OBSTcut/);
  for (const rel of ['LICENSE', 'THIRD_PARTY_NOTICES', 'ffmpeg/ffmpeg-core.js', 'ffmpeg/ffmpeg-core.wasm']) {
    assert.ok(fs.statSync(path.join(root, 'vendor/obstcut/web', rel)).size > 0, rel);
  }
  const script = fs.readFileSync(path.join(root, 'scripts/vendor-obstcut.sh'), 'utf8');
  assert.match(script, /OPENREEL_BASE_PATH=\/editor\//);
  assert.match(script, /PINNED_SHA/);
  assert.match(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'), /COPY vendor\/obstcut/);
  const outside = resolve('/editor/../package.json');
  assert.ok(!outside || outside.status === 404 || (outside.file && !outside.file.endsWith('package.json')));
  assert.strictEqual(resolve('/editor/%2e%2e/package.json').status, 404);
  assert.strictEqual(resolve('/editor/../../etc/passwd').status, 404);
  assert.strictEqual(path.basename(resolve('/editor/').file), 'index.html');
  assert.strictEqual(path.basename(resolve('/editor/ffmpeg/ffmpeg-core.wasm').file), 'ffmpeg-core.wasm');
});

test('only /editor responses get COOP, COEP, CORP, and the OBSTcut CSP', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    app.store.updateProfile(A.user.id, { tip_enabled: 1 });
    const editorPaths = ['/editor', '/editor/', '/editor/index.html', '/editor/no/such/clip'];
    for (const p of editorPaths) {
      const r = await raw(app, p);
      assert.strictEqual(r.status, 200, p);
      assert.match(r.body.toString('utf8'), /<div id="root">/);
      assert.strictEqual(r.headers['cross-origin-opener-policy'], 'same-origin', p);
      assert.strictEqual(r.headers['cross-origin-embedder-policy'], 'require-corp', p);
      assert.strictEqual(r.headers['cross-origin-resource-policy'], 'same-origin', p);
      assert.match(r.headers['content-security-policy'], /wasm-unsafe-eval/, p);
      assert.match(r.headers['content-security-policy'], /worker-src blob: 'self'/, p);
      assert.match(r.headers['content-security-policy'], /img-src 'self' blob: data:/, p);
      assert.match(r.headers['content-security-policy'], /media-src 'self' blob: data:/, p);
      assert.strictEqual(r.headers['x-content-type-options'], 'nosniff', p);
    }
    const wasm = await raw(app, '/editor/ffmpeg/ffmpeg-core.wasm');
    assert.strictEqual(wasm.status, 200);
    assert.strictEqual(wasm.headers['content-type'], 'application/wasm');
    assert.strictEqual(wasm.headers['cross-origin-embedder-policy'], 'require-corp');
    assert.ok(wasm.body.length > 1000000);
    const license = await raw(app, '/editor/LICENSE');
    assert.strictEqual(license.status, 200);
    assert.match(license.body.toString('utf8'), /Permission is hereby granted/);
    const missing = await raw(app, '/editor/assets/missing-file.js');
    assert.strictEqual(missing.status, 404);
    assert.strictEqual(missing.headers['cross-origin-embedder-policy'], 'require-corp');
    assert.ok(!missing.body.toString('utf8').includes('<div id="root">'));

    const quiet = [
      ['GET', '/login'],
      ['GET', '/dashboard', { cookie: '' }],
      ['GET', '/health'],
      ['GET', '/static/style.css'],
      ['GET', '/privacy'],
      ['GET', '/terms'],
      ['GET', '/support'],
      ['GET', `/overlay/${A.user.overlay_token}`],
      ['GET', '/tip/alice'],
      ['GET', '/settings/x/callback'],
      ['POST', '/webhook/kick'],
      ['POST', '/webhook/stripe-connect'],
      ['GET', '/api/status'],
    ];
    const authed = await raw(app, '/dashboard', 'GET', { cookie: cookieFrom(app, A) });
    assert.strictEqual(authed.status, 200);
    assertCurrentHeadersExceptCsp(authed.headers, 'dashboard');
    assert.match(authed.headers['content-security-policy'], /script-src 'self'/);
    assert.ok(!authed.headers['content-security-policy'].includes('wasm-unsafe-eval'));
    assert.match(authed.body.toString('utf8'), /href="\/editor"[^>]*>[\s\S]*OBSTcut/);
    assert.match(authed.body.toString('utf8'), /<a href="\/dashboard"/);

    for (const [method, urlPath] of quiet) {
      const r = await raw(app, urlPath, method);
      assert.notStrictEqual(r.headers['cross-origin-embedder-policy'], 'require-corp', urlPath);
      assert.strictEqual(r.headers['cross-origin-embedder-policy'], undefined, urlPath);
      assert.strictEqual(r.headers['cross-origin-resource-policy'], undefined, urlPath);
      assert.ok(!String(r.headers['content-security-policy'] || '').includes('wasm-unsafe-eval'), urlPath);
      assert.strictEqual(r.headers['x-content-type-options'], 'nosniff', urlPath);
      assert.strictEqual(r.headers['cross-origin-opener-policy'], 'same-origin', urlPath);
      assert.strictEqual(r.headers['x-frame-options'], H.SECURITY_HEADERS['X-Frame-Options'].toLowerCase() === 'deny' ? 'DENY' : r.headers['x-frame-options'], urlPath);
    }
    const health = await raw(app, '/health');
    assertCurrentHeaders(health.headers, 'health');
    const css = await raw(app, '/static/style.css');
    assert.strictEqual(css.headers['content-security-policy'], BASE_CSP);
    assert.strictEqual(css.headers['cache-control'], 'no-cache');
    const hook = await raw(app, '/webhook/kick', 'POST');
    assert.strictEqual(hook.headers['content-security-policy'], BASE_CSP);
    const tip = await raw(app, '/tip/alice');
    assert.strictEqual(tip.status, 200);
    assert.ok(!tip.headers['content-security-policy'].includes('wasm-unsafe-eval'));
    assert.ok(!tip.body.toString('utf8').includes('OBSTcut'));
  } finally { await app.close(); }
});

function assertCurrentHeadersExceptCsp(headers, label) {
  for (const [name, value] of Object.entries(H.SECURITY_HEADERS)) {
    if (name === 'Content-Security-Policy') continue;
    assert.strictEqual(headers[name.toLowerCase()], value, `${label} ${name}`);
  }
  assert.strictEqual(headers['cross-origin-embedder-policy'], undefined, label);
  assert.strictEqual(headers['cross-origin-resource-policy'], undefined, label);
}

function cookieFrom(app, user) {
  // newUser's client already holds the session; read it back through a fresh login cookie on the user object.
  return user.client.cookieHeader();
}
