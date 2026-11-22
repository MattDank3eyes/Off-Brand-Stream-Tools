'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  bundledRoot, resolveEditorFile, handleRequest, createController, CSP, START_URL,
} = require('../desktop/obstcut');
const { ALPHA_VERSION } = require('../desktop/updates');

test('desktop OBSTcut is the pinned relative build, with the license files', () => {
  const root = path.join(__dirname, '..');
  const pin = fs.readFileSync(path.join(root, 'vendor/obstcut/PINNED_SHA'), 'utf8').trim();
  assert.strictEqual(pin, '24d3d414bc12cb33e5a2d8446dc91f9354441a12');
  const dir = bundledRoot('');
  assert.strictEqual(path.resolve(dir), path.resolve(root, 'vendor/obstcut/desktop'));
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.match(html, /src="\.\/assets\//);
  for (const rel of ['LICENSE', 'THIRD_PARTY_NOTICES', 'ffmpeg/ffmpeg-core.js', 'ffmpeg/ffmpeg-core.wasm']) {
    assert.ok(fs.statSync(path.join(dir, rel)).size > 0, rel);
  }
  const pkg = require('../package.json');
  const packed = pkg.build.extraResources.find((row) => row.to === 'obstcut');
  assert.strictEqual(packed.from, 'vendor/obstcut/desktop');
  assert.strictEqual(ALPHA_VERSION, '0.2.46');
  assert.match(CSP, /wasm-unsafe-eval/);
  assert.match(CSP, /worker-src blob: 'self'/);
});

test('the editor protocol stays inside the bundle and sets isolation headers', () => {
  const root = bundledRoot('');
  assert.strictEqual(resolveEditorFile(root, '/../package.json').status, 404);
  assert.strictEqual(resolveEditorFile(root, '/%2e%2e/package.json').status, 404);
  const index = handleRequest(root, START_URL);
  assert.strictEqual(index.status, 200);
  assert.strictEqual(index.headers['Cross-Origin-Embedder-Policy'], 'require-corp');
  assert.strictEqual(index.headers['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.strictEqual(index.headers['Cross-Origin-Resource-Policy'], 'same-origin');
  assert.match(index.headers['Content-Security-Policy'], /media-src 'self' blob: data:/);
  const wasm = handleRequest(root, 'obstcut://editor/ffmpeg/ffmpeg-core.wasm');
  assert.strictEqual(wasm.status, 200);
  assert.strictEqual(wasm.headers['Content-Type'], 'application/wasm');
  const license = handleRequest(root, 'obstcut://editor/LICENSE');
  assert.strictEqual(license.status, 200);
  assert.match(fs.readFileSync(license.file, 'utf8'), /Permission is hereby granted/);
  assert.strictEqual(handleRequest(root, 'obstcut://elsewhere/index.html').status, 404);
});

test('opening OBSTcut does not touch the encoder, and closing it does not stop a send', () => {
  const events = [];
  let closed = null;
  const win = {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    show() { events.push('show'); },
    focus() { events.push('focus'); },
    loadURL(url) { events.push('load ' + url); },
    on(name, fn) { if (name === 'closed') closed = fn; },
  };
  const stops = [];
  const controller = createController({
    root: bundledRoot(''),
    protocol: { handle(scheme, fn) { events.push('protocol ' + scheme); this.fn = fn; } },
    session: {
      fromPartition(name) { events.push('session ' + name); return this; },
      webRequest: { onHeadersReceived(fn) { events.push('headers'); this.headers = fn; } },
      on(name) { events.push('on ' + name); },
    },
    app: { getPath() { return '/tmp'; } },
    BrowserWindow(opts) {
      events.push('window ' + opts.title);
      assert.strictEqual(opts.webPreferences.nodeIntegration, false);
      assert.strictEqual(opts.webPreferences.sandbox, true);
      assert.ok(events.includes('session obstcut'));
      return win;
    },
  });
  assert.strictEqual(controller.installed(), false, 'nothing is loaded before the click');
  controller.open();
  assert.strictEqual(controller.isOpen(), true);
  assert.ok(events.includes('window OBSTcut'));
  assert.ok(events.includes('load obstcut://editor/index.html'));
  assert.deepStrictEqual(stops, []);
  closed();
  assert.strictEqual(controller.isOpen(), false);
  assert.deepStrictEqual(controller.stops(), []);
  controller.noteStop('should-not-happen-from-close');
  assert.deepStrictEqual(controller.stops(), ['should-not-happen-from-close']);
});
