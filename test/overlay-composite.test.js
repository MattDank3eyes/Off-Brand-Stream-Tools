'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { compositeLayers, countColor } = require('../desktop/broadcast/overlay-composite');
const { builtinCatalog, saveOverlays, loadOverlays } = require('../desktop/broadcast/overlay-store');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('a colored overlay box survives compositing and settings round-trip', () => {
  const sw = 40;
  const sh = 30;
  const bgra = Buffer.alloc(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    bgra[i * 4] = 20;
    bgra[i * 4 + 1] = 30;
    bgra[i * 4 + 2] = 240;
    bgra[i * 4 + 3] = 255;
  }
  const frame = compositeLayers(80, 60, [{ bgra, sw, sh, x: 10, y: 8, opacity: 1, visible: true, scale: 1 }]);
  const red = countColor(frame, 80, 60, 'red');
  assert.ok(red.percent > 5);
  const hidden = compositeLayers(80, 60, [{ bgra, sw, sh, x: 0, y: 0, opacity: 0, visible: true, scale: 1 }]);
  assert.strictEqual(countColor(hidden, 80, 60, 'red').percent, 0);
  const file = path.join(os.tmpdir(), `ob-ov-${process.pid}.json`);
  saveOverlays(file, { scenes: { capture: [{ id: 'a', kind: 'browser', name: 'Box', url: 'https://example.test/overlay', x: 4, y: 6, w: 1920, h: 1080, opacity: 0.5, visible: true }] } });
  const loaded = loadOverlays(file);
  assert.strictEqual(loaded.scenes.capture[0].url, 'https://example.test/overlay');
  assert.strictEqual(loaded.scenes.capture[0].opacity, 0.5);
  fs.rmSync(file, { force: true });
  const catalog = builtinCatalog('http://127.0.0.1:3000', 'tokentokentokentoken12');
  assert.ok(catalog.some((row) => row.id === 'alerts' && row.url.endsWith('/overlay/tokentokentokentoken12')));
  assert.ok(catalog.some((row) => row.name === 'Chat'));
});

test('a browser overlay stays on the one H.264 encode', () => {
  const { buildFfmpegArgs, validateArgs } = require('../desktop/broadcast/pipeline');
  const { planFor } = require('../desktop/broadcast/encoders');
  const { testPlan } = require('../desktop/broadcast/capture');
  const input = {
    ...testPlan(),
    videoKbps: 2500,
    previewMjpeg: true,
    browserPipe: { width: 960, height: 540, fps: 15, fd: 3 },
    overlayAudio: { fd: 4 },
  };
  const args = buildFfmpegArgs({ plan: planFor('libx264'), input, muted: false, port: 9 });
  validateArgs(args, { video: true });
  const joined = args.join(' ');
  assert.ok(joined.includes('pipe:3'));
  assert.ok(joined.includes('pipe:4'));
  assert.ok(joined.includes('overlay=0:0:format=auto:eof_action=pass'));
  assert.strictEqual(args.filter((arg, i) => arg === '-c:v' && args[i + 1] !== 'mjpeg').length, 1);
  assert.strictEqual(args.filter((arg) => String(arg).startsWith('tcp://')).length, 1);
});
