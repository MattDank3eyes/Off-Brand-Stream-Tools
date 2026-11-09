'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { findCaptureHolders, captureHolderMessage } = require('../desktop/instance');
const { killDescendantFfmpeg } = require('../desktop/broadcast/ffmpeg-child');
const { prepareSource } = require('../desktop/broadcast/capture');
const {
  parseXwininfoTree, x11ScreenVideo, x11WindowVideo, portalVideo, classifyElectronSource, desktopBackend,
} = require('../desktop/broadcast/desktop-grab');

const tree = `
     0x1800001 "bamfdaemon": ("bamfdaemon" "Bamfdaemon")  10x10+10+10  +10+10
     0x2600001 "Editor": ("code" "Code")  1920x1080+40+80  +40+80
     0xa00cbe (has no name): ()  1920x1200+0+0  +0+0
`;

test('a leftover ffmpeg on a capture device is named, and Quit kills descendant ffmpeg', () => {
  const holders = findCaptureHolders([
    { pid: 10, cmd: 'ffmpeg -f v4l2 -i /dev/video6 -c:v libx264' },
    { pid: 11, cmd: '/usr/bin/cat /dev/video0' },
    { pid: 4, cmd: 'ffmpeg -i /dev/video4' },
  ], 4);
  assert.strictEqual(holders.length, 1);
  assert.strictEqual(holders[0].device, '/dev/video6');
  const text = captureHolderMessage(holders, '0.2.11');
  assert.match(text.detail, /pid 10 has \/dev\/video6 open/);
  assert.match(text.detail, /Quit it from the tray/);
  const killed = [];
  const realKill = process.kill;
  process.kill = (pid, sig) => { killed.push([pid, sig]); };
  try {
    const pids = killDescendantFfmpeg(100, [
      { pid: 100, ppid: 1, cmd: 'electron' },
      { pid: 200, ppid: 100, cmd: '/usr/bin/ffmpeg -f v4l2 -i /dev/video6' },
      { pid: 201, ppid: 200, cmd: 'ffmpeg -f rawvideo -i pipe:0' },
      { pid: 300, ppid: 1, cmd: 'ffmpeg -i /dev/video0' },
    ]);
    assert.deepStrictEqual(pids, [200, 201]);
    assert.deepStrictEqual(killed, [[200, 'SIGKILL'], [201, 'SIGKILL']]);
  } finally {
    process.kill = realKill;
  }
});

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
    env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' },
    desktop: { id: 'window:42:0', name: 'Kate', kind: 'window', backend: 'portal' },
  });
  assert.strictEqual(portal.stdinFrames, true);
  assert.equal(portal.video.includes('x11grab'), false);

  const kde = await prepareSource('screen', {
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
    desktop: { id: 'HDMI-1', name: 'HDMI-1', kind: 'screen', backend: 'x11', width: 1920, height: 1080, x: 0, y: 0 },
  });
  assert.equal(kde.ok, false);
  assert.match(kde.blocker, /x11grab is not used/);
  assert.equal((kde.video || []).includes('x11grab'), false);

  const bare = await prepareSource('screen', {
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
    discovery: { screens: [{ name: 'eDP-1', width: 1920, height: 1080, x: 0, y: 0 }], wayland: { ok: false, blocker: 'portal' } },
  });
  assert.equal(bare.ok, false);
  assert.match(bare.blocker, /x11grab is not used/);
});
