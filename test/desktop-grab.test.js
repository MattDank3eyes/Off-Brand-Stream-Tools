'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { prepareSource } = require('../desktop/broadcast/capture');
const {
  parseXwininfoTree, x11ScreenVideo, x11WindowVideo, portalVideo, classifyElectronSource, desktopBackend,
} = require('../desktop/broadcast/desktop-grab');

const tree = `
     0x1800001 "bamfdaemon": ("bamfdaemon" "Bamfdaemon")  10x10+10+10  +10+10
     0x2600001 "Editor": ("code" "Code")  1920x1080+40+80  +40+80
     0xa00cbe (has no name): ()  1920x1200+0+0  +0+0
`;

test('window listing keeps named windows and drops tiny ones', () => {
  const rows = parseXwininfoTree(tree);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].name, 'Editor');
  assert.strictEqual(rows[0].xid, 0x2600001);
  assert.strictEqual(rows[0].backend, 'x11');
});

test('X11 screen and window grabs stay on x11grab, and a portal source does not', () => {
  const screen = x11ScreenVideo(':0', { width: 1920, height: 1080, x: 0, y: 0 });
  assert.ok(screen.includes('x11grab'));
  assert.ok(screen.includes('1280x720'));
  assert.ok(screen.includes(':0+0,0'));
  assert.equal(screen.includes('mjpeg_cuvid'), false);
  const win = x11WindowVideo(':0', { xid: 0x2600001, width: 800, height: 600 });
  assert.ok(win.includes('-window_id'));
  assert.ok(win.includes(String(0x2600001)));
  assert.deepStrictEqual(portalVideo().slice(0, 2), ['-f', 'image2pipe']);
  assert.strictEqual(classifyElectronSource({ id: 'window:12:0', name: 'Kate' }).kind, 'window');
  assert.strictEqual(classifyElectronSource({ id: '../etc/passwd', name: 'no' }), null);
  assert.strictEqual(desktopBackend({ kind: 'wayland-with-xwayland' }), 'portal');
  assert.strictEqual(desktopBackend({ kind: 'x11' }), 'x11');
});

test('a camera preview uses software MJPEG and a screen can sit with a face camera', async () => {
  const camera = await prepareSource('camera', {
    platform: 'linux',
    preview: true,
    face: {
      device: { path: '/dev/video4', name: 'HD Pro Webcam C920' },
      mode: { ffmpegFormat: 'mjpeg', width: 1280, height: 720, fps: 30, stepwise: false },
    },
    mjpegDecode: { id: 'nvdec' },
  });
  assert.strictEqual(camera.decode.id, 'software');
  assert.equal(camera.video.includes('mjpeg_cuvid'), false);
  assert.ok(camera.video.includes('/dev/video4'));

  const screen = await prepareSource('screen', {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    desktop: { id: 'HDMI-1', name: 'HDMI-1', kind: 'screen', backend: 'x11', width: 1920, height: 1080, x: 0, y: 0 },
    face: {
      device: { path: '/dev/video4', name: 'C920' },
      mode: { ffmpegFormat: 'mjpeg', width: 640, height: 480, fps: 30, stepwise: false },
      cutout: false,
      modelReady: true,
    },
    audioMix: {},
  });
  assert.ok(screen.video.includes('x11grab'));
  assert.ok(screen.faceVideo.join(' ').includes('/dev/video4'));
  assert.equal(screen.video.includes('mjpeg_cuvid'), false);

  const portal = await prepareSource('window', {
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
    desktop: { id: 'window:42:0', name: 'Kate', kind: 'window', backend: 'portal' },
  });
  assert.strictEqual(portal.stdinFrames, true);
  assert.equal(portal.video.includes('x11grab'), false);
});
