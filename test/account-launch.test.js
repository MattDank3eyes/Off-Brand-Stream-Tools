'use strict';
// Drives the desktop app against a local fixture account. Not part of the default run:
// CI's test job does not download Electron. Set OFFBRAND_ELECTRON_LOGIN=1 to run it.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const PASSWORD = 'correct-horse-battery';
const SQLITE = path.join(__dirname, '../node_modules/better-sqlite3/build/Release/better_sqlite3.node');

function prepareAbis() {
  execFileSync('npm', ['rebuild', 'better-sqlite3'], { stdio: 'ignore' });
  const nodeAbi = fs.readFileSync(SQLITE);
  execFileSync('npx', ['electron-rebuild', '-f', '-w', 'better-sqlite3'], { stdio: 'ignore' });
  const electronAbi = fs.readFileSync(SQLITE);
  fs.writeFileSync(SQLITE, nodeAbi);
  return { nodeAbi, electronAbi };
}

function useAbi(bytes) {
  const side = SQLITE + '.holding';
  fs.renameSync(SQLITE, side);
  fs.writeFileSync(SQLITE, bytes);
  fs.rmSync(side, { force: true });
}

function targets(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('debugger timed out')); });
    req.on('error', reject);
  });
}

async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  let last = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e.message; }
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what + (last ? ' (' + last + ')' : ''));
    await new Promise((r) => setTimeout(r, 200));
  }
}

function evaluate(wsUrl, expression) {
  const WebSocket = require('ws');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { ws.close(); reject(new Error('debugger timed out')); }, 8000);
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })));
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString());
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.result && msg.result.exceptionDetails) reject(new Error('page script failed'));
      else resolve(msg.result && msg.result.result ? msg.result.result.value : undefined);
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

test('desktop first window is the real login, then Broadcast, and a saved session skips the form', { skip: process.env.OFFBRAND_ELECTRON_LOGIN !== '1' }, async () => {
  const abis = prepareAbis();
  const fixture = spawn(process.execPath, [path.join(__dirname, '../scripts/login-fixture-server.js')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let fixtureLog = '';
  fixture.stderr.on('data', (b) => { fixtureLog += b.toString(); });
  const appUrl = await new Promise((resolve, reject) => {
    let buf = '';
    fixture.stdout.on('data', (b) => { buf += b.toString(); const line = buf.split('\n')[0]; if (line.startsWith('http')) resolve(line.trim()); });
    fixture.on('exit', (code) => reject(new Error('fixture exited ' + code + ' ' + fixtureLog.slice(0, 300))));
    setTimeout(() => reject(new Error('fixture did not start')), 15000);
  });
  const app = { url: appUrl, close: () => new Promise((resolve) => { if (fixture.exitCode != null) return resolve(); fixture.once('exit', () => resolve()); fixture.kill('SIGTERM'); }) };
  useAbi(abis.electronAbi);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-login-'));
  const debugPort = 39221;
  const electron = require('electron');
  const logs = [];
  function launch() {
    const child = spawn(electron, [
      '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--remote-allow-origins=*',
      '--remote-debugging-port=' + debugPort,
      '--user-data-dir=' + userData,
      path.join(__dirname, '..', 'desktop', 'main.js'),
    ], {
      env: { ...process.env, OFFBRAND_ACCOUNT_ORIGIN: app.url, ELECTRON_ENABLE_LOGGING: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (b) => logs.push(b.toString()));
    child.stderr.on('data', (b) => logs.push(b.toString()));
    return child;
  }
  const stop = (child) => new Promise((resolve) => {
    if (!child || child.exitCode != null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => { if (child.exitCode == null) child.kill('SIGKILL'); }, 4000);
  });
  let child = launch();
  try {
    const login = await waitFor(async () => {
      const list = await targets(debugPort);
      return list.find((t) => t.type === 'page' && t.url === app.url + '/login');
    }, 20000, 'login window');
    const loginText = await evaluate(login.webSocketDebuggerUrl, 'document.body.innerText');
    assert.ok(loginText.includes('Log in'));
    assert.ok(!loginText.includes('X keys are not set'));
    assert.ok(!loginText.includes('not set up on this server yet'));
    const wrong = await evaluate(login.webSocketDebuggerUrl, `(function () {
      const form = document.querySelector('form.auth-form');
      form.identifier.value = 'caster';
      form.password.value = 'not-the-password';
      form.submit();
      return form.action;
    })()`);
    assert.strictEqual(wrong, app.url + '/login');
    const stillOut = await waitFor(async () => {
      const list = await targets(debugPort);
      const page = list.find((t) => t.type === 'page' && t.url.startsWith(app.url));
      if (!page || !page.url.includes('/login')) return null;
      const text = await evaluate(page.webSocketDebuggerUrl, 'document.body.innerText');
      return text.includes('Wrong username/email or password.') ? page.url : null;
    }, 15000, 'wrong password staying on login');
    assert.strictEqual(stillOut, app.url + '/login');
    const pages = await targets(debugPort);
    assert.ok(!pages.some((t) => t.type === 'page' && /\/broadcast$/.test(new URL(t.url).pathname)), 'a wrong password must not open Broadcast');

    const again = pages.find((t) => t.type === 'page' && t.url.startsWith(app.url));
    await evaluate(again.webSocketDebuggerUrl, `(function () {
      const form = document.querySelector('form.auth-form');
      form.identifier.value = 'caster';
      form.password.value = ${JSON.stringify(PASSWORD)};
      form.submit();
      return true;
    })()`);
    const broadcast = await waitFor(async () => {
      const list = await targets(debugPort);
      return list.find((t) => t.type === 'page' && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/broadcast$/.test(t.url));
    }, 20000, 'broadcast window');
    const shown = await waitFor(async () => {
      const raw = await evaluate(broadcast.webSocketDebuggerUrl, `JSON.stringify({session:(document.getElementById('session-text')||{}).textContent||'', gap:(document.getElementById('broadcast-gap')||{}).textContent||'', scripts:document.scripts.length, bc:typeof window.bc})`);
      const parsed = JSON.parse(raw);
      if (parsed.session) return parsed;
      if (parsed.gap && !parsed.gap.startsWith('Waiting')) return parsed;
      return null;
    }, 30000, 'broadcast status');
    assert.ok(!/not the desktop app/.test(shown.gap), JSON.stringify(shown));
    assert.ok(shown.session.length > 0, JSON.stringify(shown));
    const joined = logs.join('');
    assert.ok(!joined.includes(PASSWORD), 'the fixture password was written to a desktop log');
    assert.ok(!/sid=/.test(joined), 'a session cookie was written to a desktop log');

    await stop(child);
    child = null;
    await new Promise((r) => setTimeout(r, 1500));
    child = launch();
    child.once('exit', (code) => { if (!child.ok) logs.push('second launch exited ' + code); });
    const saved = await waitFor(async () => {
      if (child.exitCode != null) throw new Error('second launch exited ' + child.exitCode + ' ' + logs.join('\n').slice(-900));
      const list = await targets(debugPort);
      return list.find((t) => t.type === 'page' && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/broadcast$/.test(t.url));
    }, 20000, 'saved session broadcast');
    assert.ok(saved);
    const early = await targets(debugPort);
    assert.ok(!early.some((t) => t.type === 'page' && t.url === app.url + '/login'), 'a saved session opens Broadcast without the login form');
  } finally {
    await stop(child);
    await app.close();
    fs.rmSync(userData, { recursive: true, force: true });
    fs.writeFileSync(SQLITE, abis.nodeAbi);
  }
});
