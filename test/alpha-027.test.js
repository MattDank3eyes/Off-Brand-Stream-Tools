'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { parseFrames, parseCaptureStream, gameCapturePlan, captureMayRetry } = require('../desktop/broadcast/game-hook');
const { installVulkanLayer, LAUNCH_OPTION, manifestFor } = require('../desktop/broadcast/vk-layer');
const { runPreflight } = require('../desktop/broadcast/preflight');
const { probeHandshake } = require('../desktop/broadcast/rtmp');
const { toggleWidget, widgetSwitches, applyWidgetGear, obsStudioUrl } = require('../desktop/broadcast/widgets');
const { builtinCatalog } = require('../desktop/broadcast/overlay-store');

test('Vulkan hello, dma-buf, and shared-memory frames parse, and a failed connect is not retried', () => {
  const hello = Buffer.alloc(8 + 12);
  hello.write('OBGH', 0);
  hello.writeUInt32LE(12, 4);
  hello.write('winegame.exe', 8);
  const shmHead = Buffer.alloc(28);
  shmHead.write('OBGS', 0);
  shmHead.writeUInt32LE(2, 4);
  shmHead.writeUInt32LE(2, 8);
  shmHead.writeUInt32LE(8, 12);
  shmHead.writeUInt32LE(1, 16);
  shmHead.writeBigUInt64LE(7n, 20);
  const dma = Buffer.alloc(24);
  dma.write('OBGD', 0);
  dma.writeUInt32LE(1920, 4);
  dma.writeUInt32LE(1080, 8);
  dma.writeUInt32LE(1, 12);
  dma.writeBigUInt64LE(9n, 16);
  const parsed = parseCaptureStream(Buffer.concat([hello, shmHead, Buffer.alloc(32), dma]));
  assert.equal(parsed.messages[0].type, 'hello');
  assert.equal(parsed.messages[0].exe, 'winegame.exe');
  assert.equal(parsed.messages[1].transport, 'shm');
  assert.equal(parsed.messages[1].pixels.length, 16);
  assert.equal(parsed.messages[2].transport, 'dmabuf');
  assert.equal(parsed.messages[2].width, 1920);
  assert.equal(parsed.messages[2].pixels.length, 0);
  const gl = Buffer.alloc(28);
  gl.write('OBGC', 0);
  gl.writeUInt32LE(2, 4);
  gl.writeUInt32LE(2, 8);
  gl.writeUInt32LE(8, 12);
  gl.writeUInt32LE(1, 16);
  assert.equal(parseFrames(Buffer.concat([gl, Buffer.alloc(32)])).frames.length, 1);
  assert.equal(gameCapturePlan({ vulkanFrames: 1, hookFrames: 2, portal: true, games: ['winegame.exe'] }).mode, 'vulkan');
  assert.equal(gameCapturePlan({ vulkanFrames: 0, hookFrames: 2, portal: true }).mode, 'hook');
  assert.equal(gameCapturePlan({ vulkanFrames: 0, hookFrames: 0, portal: true, games: ['winegame.exe'] }).mode, 'portal');
  assert.equal(captureMayRetry(0), true);
  assert.equal(captureMayRetry(1), false);
  const layer = fs.readFileSync(path.join(__dirname, '../desktop/broadcast/vk-layer.c'), 'utf8');
  assert.match(layer, /OB_VKCAPTURE/);
  assert.match(layer, /gave_up/);
  assert.doesNotMatch(layer, /vkQueueSubmit/);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-vk-'));
  const installed = installVulkanLayer({ home, sourceSo: path.join(home, 'missing.so') });
  const manifest = JSON.parse(fs.readFileSync(installed.manifestPath, 'utf8'));
  assert.equal(manifest.layer.enable_environment.OB_VKCAPTURE, '1');
  assert.equal(manifest.layer.library_path, installed.destSo);
  assert.equal(LAUNCH_OPTION, 'OB_VKCAPTURE=1 %command%');
  assert.equal(manifestFor(installed.destSo).layer.name, 'VK_LAYER_OB_vkcapture');
});

test('preflight covers every enabled output and does not publish', async () => {
  const report = await runPreflight({
    devices: [{ id: 'card', name: 'MiraBox' }],
    mics: [{ id: 'mic', name: 'Snowball' }],
    outputs: [
      { id: 'rumble', label: 'Rumble', videoKbps: 8000, audioKbps: 160 },
      { id: 'twitch', label: 'Twitch', videoKbps: 6000, audioKbps: 160 },
    ],
  }, {
    openDevice: async (device) => ({ opened: true, id: device.id, name: device.name, width: 1920, height: 1080, fps: 58, wantedFps: 60 }),
    micSignal: async (mic) => ({ opened: true, id: mic.id, name: mic.name, signal: true }),
    openEncoder: async () => ({ opened: true, encoder: 'libx264', fallback: true }),
    diskFree: async () => 5 * 1024 * 1024 * 1024,
    bandwidth: async () => ({ measuredBps: 1000 * 1000 }),
    handshake: async (out) => ({ ok: out.id === 'rumble', detail: out.id === 'rumble' ? '' : 'timed out' }),
  });
  const byId = Object.fromEntries(report.items.map((row) => [row.id, row.status]));
  assert.equal(byId['device:card'], 'pass');
  assert.equal(byId['mic:mic'], 'pass');
  assert.equal(byId.encoder, 'warn');
  assert.equal(byId.disk, 'pass');
  assert.equal(byId.bandwidth, 'warn');
  assert.equal(byId['output:rumble'], 'pass');
  assert.equal(byId['output:twitch'], 'fail');
  assert.match(report.log, /preflight output:twitch fail/);
  assert.equal(report.ok, false);
  const source = fs.readFileSync(path.join(__dirname, '../desktop/broadcast/preflight.js'), 'utf8');
  assert.doesNotMatch(source, /amfString\('publish'\)/);

  const got = await new Promise((resolve) => {
    let bytes = Buffer.alloc(0);
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length >= 1537 && !socket.replied) {
          socket.replied = true;
          socket.write(Buffer.alloc(1 + 1536 + 1536, 3));
        }
      });
      socket.on('close', () => { server.close(); resolve(bytes); });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      probeHandshake({ host: '127.0.0.1', port, tls: false, app: 'live', streamName: 'secret-key', tcUrl: `rtmp://127.0.0.1:${port}/live` }, { timeoutMs: 2000 });
    });
  });
  assert.ok(got.length > 0 && got.length <= 3073);
  assert.equal(got.indexOf('publish'), -1);
  assert.equal(got.indexOf('connect'), -1);
});

test('widget switches add a native source and keep the URL out of the switch', () => {
  const catalog = builtinCatalog('http://127.0.0.1:9', 'tokentokentokentoken12');
  const alerts = catalog.find((row) => row.id === 'alerts');
  const media = catalog.find((row) => row.id === 'media');
  assert.ok(alerts.url.endsWith('/overlay/tokentokentokentoken12'));
  assert.match(media.url, /\?only=media$/);
  let layers = toggleWidget([], alerts, true);
  assert.equal(layers.length, 1);
  assert.equal(layers[0].kind, 'builtin');
  assert.equal(layers[0].visible, true);
  assert.equal(widgetSwitches(layers).find((row) => row.id === 'alerts').on, true);
  assert.equal(widgetSwitches(layers).find((row) => row.id === 'chat').on, false);
  assert.ok(!widgetSwitches(layers).some((row) => row.url));
  layers = toggleWidget(layers, alerts, false);
  assert.equal(layers.length, 0);
  const geared = applyWidgetGear({ id: 'widget-chat', w: 100, h: 80, css: '' }, { preset: 'full', theme: 'body{color:#fff}' });
  assert.equal(geared.w, 1920);
  assert.equal(geared.h, 1080);
  assert.match(geared.css, /color:#fff/);
  assert.match(obsStudioUrl('http://127.0.0.1:9', 'tokentokentokentoken12'), /\/studio\/tokentokentokentoken12$/);
  const studio = fs.readFileSync(path.join(__dirname, '../public/static/studio.js'), 'utf8');
  assert.match(studio, /get\('only'\)/);
});
