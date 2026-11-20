'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createLiveSession } = require('../desktop/broadcast/live-session');
const { explainCaptureFailure, screenBackend, createDeviceOwner, CAMERA_BUSY } = require('../desktop/broadcast/capture-owner');
const { chooseEncoder } = require('../desktop/broadcast/encoders');
const { rememberChoice } = require('../desktop/broadcast/device-class');
const { waylandSession } = require('../desktop/broadcast/session');

test('one session stays one encoder when a destination drops, and idle is the end state', () => {
  const live = createLiveSession();
  live.begin();
  assert.equal(live.phase(), 'live');
  assert.equal(live.destinationDown().interruptEncoder, false);
  assert.equal(live.phase(), 'live');
  const held = live.stop({ recording: true });
  assert.equal(held.stopEncoder, false);
  assert.match(held.message, /Recording is still on/);
  assert.throws(() => live.begin(), /already running/);
  const ended = live.stop({ recording: true });
  assert.equal(ended.stopEncoder, true);
  assert.equal(live.phase(), 'idle');
  const again = createLiveSession();
  again.begin();
  const crashed = again.encoderEnded();
  assert.equal(crashed.phase, 'idle');
  assert.equal(again.streaming(), false);
  again.begin();
  again.failStart();
  assert.equal(again.phase(), 'idle');
});

test('NVENC is chosen before VAAPI, and VAAPI before other hardware, then x264', () => {
  const both = {
    ffmpeg: true,
    softwareListed: true,
    hardware: [
      { id: 'h264_qsv', usable: true },
      { id: 'h264_vaapi', usable: true, device: '/dev/dri/renderD128' },
      { id: 'h264_nvenc', usable: true },
    ],
  };
  assert.equal(chooseEncoder(both, { allowSoftware: true }).id, 'h264_nvenc');
  const noNvidia = {
    ffmpeg: true,
    softwareListed: true,
    hardware: [
      { id: 'h264_nvenc', usable: false },
      { id: 'h264_qsv', usable: true },
      { id: 'h264_vaapi', usable: true, device: '/dev/dri/renderD128' },
    ],
  };
  const va = chooseEncoder(noNvidia, { allowSoftware: true });
  assert.equal(va.id, 'h264_vaapi');
  assert.equal(va.preInput[0], '-vaapi_device');
  const cpu = chooseEncoder({
    ffmpeg: true,
    softwareListed: true,
    hardware: [{ id: 'h264_nvenc', usable: false }, { id: 'h264_vaapi', usable: false }],
  }, { allowSoftware: true });
  assert.equal(cpu.id, 'libx264');
});

test('Wayland capture uses the portal, and a busy C920 is not opened twice', () => {
  assert.equal(screenBackend({ XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), 'portal');
  assert.equal(screenBackend({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), 'x11');
  assert.equal(waylandSession({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }), true);
  const busy = explainCaptureFailure('camera', 'ioctl(VIDIOC_STREAMON): Device or resource busy');
  assert.equal(busy.code, 'EBUSY');
  assert.equal(busy.message, CAMERA_BUSY);
  const card = explainCaptureFailure('capture', 'Device or resource busy');
  assert.equal(card.code, 'EBUSY');
  assert.match(card.message, /capture card is in use/);
  const owner = createDeviceOwner();
  const release = owner.claim('/dev/video0');
  assert.throws(() => owner.claim('/dev/video0'), /in use by another app/);
  release();
  owner.claim('/dev/video0');
});

test('desktop, mic, and capture-card mix settings are remembered globally', () => {
  const saved = rememberChoice({}, {
    desktopId: 'pulse:monitor',
    micId: 'pulse:snowball',
    cardVolume: 80,
    micVolume: 40,
    desktopMuted: true,
    micOffsetMs: 120,
    micFilters: { rnnoise: true, gate: false, compressor: true, monitor: 'both' },
  });
  assert.equal(saved.desktopId, 'pulse:monitor');
  assert.equal(saved.micVolume, 40);
  assert.equal(saved.desktopMuted, true);
  assert.equal(saved.micOffsetMs, 120);
  assert.equal(saved.micFilters.rnnoise, true);
  assert.equal(saved.micFilters.monitor, 'both');
  const again = rememberChoice(saved, { micVolume: 900 });
  assert.equal(again.micVolume, 100);
  assert.equal(again.micFilters.compressor, true);
});
