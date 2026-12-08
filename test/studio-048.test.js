'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { listenOnPort } = require('../desktop/broadcast/port-listen');
const { createErrorReporter, redactReport } = require('../desktop/broadcast/error-report');

test('a renderer preview port uses the DOM message listener and still exposes the bridge', () => {
  const port = {
    started: 0,
    addEventListener(type, fn) { this.type = type; this.fn = fn; },
    start() { this.started += 1; },
    on() { throw new Error('DOM ports have no on()'); },
  };
  assert.equal(listenOnPort(port, () => {}), 'dom');
  assert.equal(port.type, 'message');
  assert.equal(port.started, 1);
  const main = { events: {}, on(type, fn) { this.events[type] = fn; }, start() {} };
  assert.equal(listenOnPort(main, () => {}), 'main');
  const src = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster-preload.js'), 'utf8');
  const bridge = src.indexOf('contextBridge.exposeInMainWorld');
  const listen = src.indexOf("ipcRenderer.on('bc-preview-port'");
  assert.ok(bridge > 0 && bridge < listen);
  assert.match(src, /addEventListener\('message'/);
  const dom = src.indexOf("addEventListener('message'");
  const fallback = src.indexOf("typeof port.on === 'function'");
  assert.ok(dom > 0 && (fallback === -1 || dom < fallback));
  assert.equal(src.includes("require('./broadcast/port-listen')"), false);
  assert.match(src, /try \{ contextBridge\.exposeInMainWorld/);
});

test('error reports are redacted, batched, and rate limited', () => {
  let clock = 1000;
  const sent = [];
  const reporter = createErrorReporter({
    now: () => clock,
    maxPerMinute: 2,
    batchMs: 1000,
    send: (batch) => sent.push(batch),
  });
  const row = reporter.push({ source: 'ffmpeg', message: 'failed rtmp://live.example/app/secretKey', stack: 'stream_key=abc123' });
  assert.match(row.message, /rtmp:\/\/\[redacted\]/);
  assert.doesNotMatch(row.message, /secretKey/);
  assert.match(row.stack, /\[redacted\]/);
  reporter.push({ source: 'renderer', message: 'one' });
  reporter.push({ source: 'renderer', message: 'two' });
  const first = reporter.flush();
  assert.equal(first.sent, 2);
  assert.equal(first.held, 1);
  assert.equal(sent.length, 1);
  clock += 61000;
  const second = reporter.flush();
  assert.equal(second.sent, 1);
  assert.equal(redactReport('bearer abc.def').includes('abc.def'), false);
});

test('a dismissed setup dialog cannot cover the page', () => {
  const css = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster.css'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '../src/routes/pages.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster-renderer.js'), 'utf8');
  assert.match(css, /#setup-wizard:not\(\[open\]\), #setup-wizard\[hidden\] \{ display: none !important; pointer-events: none !important; \}/);
  assert.match(page, /id="wizard-close"/);
  assert.match(page, /id="help-send-logs"/);
  assert.match(renderer, /function dismissWizard/);
  assert.match(renderer, /dlg\.removeAttribute\('open'\)/);
  assert.match(renderer, /window\.addEventListener\('unhandledrejection'/);
});
