'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { isDesktopApp } = require('../src/desktop-gate');

test('Broadcast is desktop-only: the header is explicit and a user-agent is ignored', async () => {
  assert.strictEqual(isDesktopApp({ headers: { 'user-agent': 'Electron/42' }, socket: { remoteAddress: '127.0.0.1' } }), false);
  assert.strictEqual(isDesktopApp({ headers: { 'x-offbrand-desktop': '1', 'user-agent': 'Mozilla/5.0' }, socket: { remoteAddress: '8.8.8.8' } }), false);
  assert.strictEqual(isDesktopApp({ headers: { 'x-offbrand-desktop': '1' }, socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.strictEqual(isDesktopApp({ headers: { 'x-offbrand-desktop': '1' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  const main = fs.readFileSync(path.join(__dirname, '../desktop/main.js'), 'utf8');
  assert.match(main, /harden\(session\.defaultSession\)/);
  assert.match(main, /harden\(session\.fromPartition\('persist:broadcaster'\)\)/);
  assert.match(main, /onBeforeSendHeaders[\s\S]*X-Offbrand-Desktop': '1'/);
  assert.ok(main.indexOf('lockDownSessions()') < main.indexOf('await openFromSession()'), 'the header is set before the window loads');
  assert.doesNotMatch(isDesktopApp.toString(), /user-agent|userAgent/i);

  const app = await startApp();
  try {
    const A = await newUser(app, 'caster');
    const spoof = await A.client.get('/broadcast', { headers: { 'user-agent': 'Mozilla/5.0 Electron/42.0.0' } });
    assert.strictEqual(spoof.status, 302);
    assert.strictEqual(spoof.location, '/dashboard');
    const anon = await new Client(app.url).get('/broadcast');
    assert.strictEqual(anon.location, '/login');
    const studio = await A.client.get('/broadcast', { headers: { 'x-offbrand-desktop': '1' } });
    assert.strictEqual(studio.status, 200);
    assert.match(studio.text, /href="\/broadcast"/);
    assert.match(studio.text, /id="widget-dock"/);
    assert.match(studio.text, /id="preflight"/);
    assert.match(studio.text, /Choose a capture card/);
    assert.match(studio.text, /id="screen-retry"/);
    assert.match(studio.text, /id="screen-portal-restart"/);
    assert.match(studio.text, /If no KDE picker appeared, restart the screen-sharing service/);
    assert.match(studio.text, /Force shared-memory screen capture/);
    const hidden = await A.client.get('/dashboard');
    assert.strictEqual(hidden.status, 200);
    assert.ok(!hidden.text.includes('href="/broadcast"'));
    assert.match(hidden.text, /id="dash-stats"/);
    assert.match(hidden.text, /id="chat-log"/);
    assert.match(hidden.text, /Get the desktop app/);
    assert.match(hidden.text, /id="dash-preflight" hidden/);
    const draw = await A.client.get('/broadcast/preview-draw.js');
    assert.strictEqual(draw.status, 200);
    const appJs = await A.client.get('/broadcast/app.js');
    assert.strictEqual(appJs.location, '/dashboard');
    const script = await A.client.get('/broadcast/app.js', { headers: { 'x-offbrand-desktop': '1' } });
    assert.strictEqual(script.status, 200);
    assert.match(script.text, /data-widget/);
    assert.match(script.text, /pick\('Camera', 'camera'\)/);
    assert.match(script.text, /pick\('Capture card', 'capture'\)/);
    assert.match(script.text, /pick\('Screen', 'screen'\)/);
    assert.match(script.text, /pick\('Window', 'window'\)/);
  } finally { await app.close(); }
});
