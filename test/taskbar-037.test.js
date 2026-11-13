'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

test('the Wayland app id matches the menu file, and a second launch does not open another window', () => {
  const main = fs.readFileSync(path.join(root, 'desktop/main.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.desktopName, 'off-brand-stream-tools.desktop');
  assert.strictEqual(pkg.build.linux.syncDesktopName, true);
  assert.match(main, /CHROME_DESKTOP = 'off-brand-stream-tools\.desktop'/);
  assert.match(main, /appendSwitch\('class', 'off-brand-stream-tools'\)/);
  assert.match(main, /setDesktopName\('off-brand-stream-tools\.desktop'\)/);
  const handler = main.slice(main.indexOf("app.on('second-instance'"), main.indexOf('app.whenReady().then(boot)'));
  assert.match(handler, /focusRunningWindow\(\)/);
  assert.doesNotMatch(handler, /openFromSession/);
  assert.doesNotMatch(main, /flashFrame|setProgressBar|setOverlayIcon/);
});

test('speech recognition is not started, so the mic upload cannot retry', () => {
  const renderer = fs.readFileSync(path.join(root, 'desktop/broadcaster-renderer.js'), 'utf8');
  assert.doesNotMatch(renderer, /SpeechRecognition|webkitSpeechRecognition|rec\.start\(/);
  assert.match(renderer, /OnSizeReceived/);
  const grab = fs.readFileSync(path.join(root, 'desktop/broadcast/portal-grab.js'), 'utf8');
  assert.match(grab, /skipTaskbar: true/);
  assert.doesNotMatch(grab, /setSkipTaskbar|flashFrame|setProgressBar/);
});
