'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseEnumeratorJson, presentVideoNodes } = require('../desktop/broadcast/v4l2');
const { classifyNode, productLabel, pickBestMode, stableDeviceId, rememberChoice, mergeDisconnected, supportsStudio } = require('../desktop/broadcast/device-class');
const { parsePactlSources } = require('../desktop/broadcast/audio-devices');

function node(extra) {
  return parseEnumeratorJson(JSON.stringify({ nodes: [Object.assign({
    path: '/dev/video2', name: 'USB Video', product: '', capture: true, metadata: false, modes: [
      { fourcc: 'MJPG', width: 1920, height: 1080, fps: 60, stepwise: false },
      { fourcc: 'MJPG', width: 1920, height: 1080, fps: 30, stepwise: false },
      { fourcc: 'MJPG', width: 1280, height: 720, fps: 30, stepwise: false },
      { fourcc: 'YUYV', width: 1920, height: 1080, fps: 5, stepwise: false },
    ],
  }, extra)] }))[0];
}

test('known USB ids name the C920, Brio, MS2109, MS2130, Elgato, and AVerMedia', () => {
  const c920 = node({ usbId: '046d:082d', name: 'HD Pro Webcam C920', product: 'HD Pro Webcam C920' });
  const brio = node({ usbId: '046d:085e', name: 'Logitech BRIO', product: '' });
  const ms2109 = node({ usbId: '534d:2109', name: 'USB Video', product: '' });
  const ms2130 = node({ usbId: '534d:2130', idModel: 'USB3.0 Capture', product: '' });
  const elgato = node({ usbId: '0fd9:0066', idModel: 'Cam Link 4K', product: '' });
  const aver = node({ usbId: '07ca:5131', name: 'Live Gamer', product: '' });
  assert.strictEqual(classifyNode(c920).role, 'camera');
  assert.strictEqual(productLabel(c920, classifyNode(c920)), 'HD Pro Webcam C920');
  assert.strictEqual(productLabel(brio, classifyNode(brio)), 'Logitech Brio');
  assert.strictEqual(classifyNode(ms2109).chip, 'MS2109');
  assert.strictEqual(productLabel(ms2109, classifyNode(ms2109)), 'MiraBox Video Capture');
  assert.strictEqual(classifyNode(ms2130).chip, 'MS2130');
  assert.strictEqual(productLabel(ms2130, classifyNode(ms2130)), 'USB3.0 Capture');
  assert.strictEqual(productLabel(elgato, classifyNode(elgato)), 'Cam Link 4K');
  assert.strictEqual(classifyNode(aver).role, 'capture-card');
  assert.match(productLabel(aver, classifyNode(aver)), /Live Gamer|AVerMedia/);
});

test('a generic UVC device stays unassigned and an IR camera that cannot do 720p is hidden', () => {
  const generic = node({ name: 'USB2.0 UVC', product: 'USB2.0 UVC', usbId: '1234:5678', serial: 'ABC' });
  assert.strictEqual(classifyNode(generic).known, false);
  assert.strictEqual(classifyNode(generic).role, 'video');
  assert.strictEqual(productLabel(generic, classifyNode(generic)), 'USB2.0 UVC');
  assert.doesNotMatch(productLabel(generic, classifyNode(generic)), /\/dev\/video/);
  const ir = node({
    path: '/dev/video3', name: 'Integrated Camera: Integrated I', product: '', modes: [{ fourcc: 'YUYV', width: 640, height: 480, fps: 30, stepwise: false }],
  });
  assert.strictEqual(supportsStudio(ir.modes), false);
  const audio = parsePactlSources('9\talsa_input.usb-Elgato_Cam_Link_4K_analog-stereo\t1\ts16le 2ch 48000Hz\tSUSPENDED');
  const shown = presentVideoNodes([generic, ir], audio);
  const listed = shown.devices.filter((d) => !d.hidden && !d.metadata);
  assert.strictEqual(listed.length, 1);
  assert.strictEqual(listed[0].friendly, 'USB2.0 UVC');
  assert.strictEqual(listed[0].role, 'video');
  assert.ok(shown.devices.find((d) => d.path === ir.path).hidden);
});

test('mode picker prefers MJPEG for cameras and BGR3 for cards, then YUYV or NV12', () => {
  const cam = node({ name: 'HD Pro Webcam C920', product: 'HD Pro Webcam C920', role: 'camera' });
  cam.role = 'camera';
  const best = pickBestMode(cam);
  assert.strictEqual(best.mode.ffmpegFormat, 'mjpeg');
  assert.strictEqual(best.mode.width, 1920);
  assert.strictEqual(best.mode.fps, 60);
  const card = node({ name: 'MiraBox', product: 'MiraBox Capture', usbId: '534d:2109' });
  card.role = 'capture-card';
  const cardBest = pickBestMode(card);
  assert.strictEqual(cardBest.mode.ffmpegFormat, 'bgr24');
  assert.strictEqual(cardBest.mode.fps, 60);
  const yuyvOnly = node({
    role: 'capture-card', modes: [
      { fourcc: 'YUYV', width: 1280, height: 720, fps: 30, stepwise: false },
      { fourcc: 'NV12', width: 1920, height: 1080, fps: 30, stepwise: false },
    ],
  });
  yuyvOnly.role = 'capture-card';
  const fallback = pickBestMode(yuyvOnly);
  assert.strictEqual(fallback.mode.ffmpegFormat, 'yuyv422');
  assert.strictEqual(fallback.mode.height, 720);
  const nv12 = node({ modes: [{ fourcc: 'NV12', width: 1920, height: 1080, fps: 30, stepwise: false }] });
  nv12.role = 'camera';
  assert.strictEqual(pickBestMode(nv12).mode.ffmpegFormat, 'nv12');
});

test('a replugged card is remembered by USB serial, not videoN, and shows Disconnected while it is gone', () => {
  const first = node({ path: '/dev/video6', usbId: '534d:2109', serial: 'MB1', product: 'MiraBox Capture' });
  first.stableId = stableDeviceId(first);
  first.friendly = 'MiraBox Capture';
  first.selectable = true;
  const memory = rememberChoice({}, { cardId: first.stableId, done: true });
  assert.match(memory.cardId, /^usb:534d:2109:MB1$/);
  const gone = mergeDisconnected([first], [], memory);
  assert.strictEqual(gone[0].disconnected, true);
  assert.strictEqual(gone[0].skipReason, 'Disconnected');
  const again = node({ path: '/dev/video9', usbId: '534d:2109', serial: 'MB1', product: 'MiraBox Capture' });
  again.stableId = stableDeviceId(again);
  again.selectable = true;
  const back = mergeDisconnected(gone, [again], memory);
  assert.strictEqual(back.length, 1);
  assert.strictEqual(back[0].path, '/dev/video9');
  assert.strictEqual(back[0].disconnected, false);
  assert.strictEqual(back[0].stableId, memory.cardId);
  const byId = stableDeviceId({ byId: '/dev/v4l/by-id/usb-MiraBox-video-index0', path: '/dev/video1' });
  assert.match(byId, /^by-id:\/dev\/v4l\/by-id\//);
});
