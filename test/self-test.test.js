'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { holdersOf, parseVolume, steadyFps, ms2109Note, runSelfTest } = require('../desktop/broadcast/self-test');
const { suggestPictureMode, suggestCardMode, emulatedCardModes, parseEnumeratorJson, normalizeListedFps } = require('../desktop/broadcast/v4l2');
const { pictureLabel, studioModes } = require('../desktop/preview-draw');
const { friendlyAudioLabel, hideAlsaDuplicates, parsePactlSources } = require('../desktop/broadcast/audio-devices');
const { captureStatus } = require('../desktop/preview-draw');

test('a busy capture device names the process that holds it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-proc-'));
  const dev = path.join(root, 'video6');
  fs.writeFileSync(dev, '');
  const proc = path.join(root, 'proc');
  fs.mkdirSync(path.join(proc, '4242', 'fd'), { recursive: true });
  fs.writeFileSync(path.join(proc, '4242', 'comm'), 'obs\n');
  fs.symlinkSync(dev, path.join(proc, '4242', 'fd', '3'));
  const holders = holdersOf(dev, proc, 1);
  assert.strictEqual(holders.length, 1);
  assert.strictEqual(holders[0].name, 'obs');
  assert.strictEqual(holders[0].pid, 4242);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a C920 interval list keeps 1080p30 MJPEG ahead of tiny YUYV modes', () => {
  const intervals = [30, 24, 20, 15, 10, 7.5, 5];
  const yuyv = [];
  for (let i = 0; i < 80; i++) yuyv.push({ fourcc: 'YUYV', width: 160, height: 90, fps: 5, stepwise: false });
  const mjpeg = [];
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    for (const fps of intervals) mjpeg.push({ fourcc: 'MJPG', stepwise: false, width, height, fps });
  }
  const nodes = parseEnumeratorJson(JSON.stringify({ tool: 'v4l2-enum', nodes: [{ path: '/dev/video4', name: 'HD Pro Webcam C920', capture: true, metadata: false, openError: '', modes: yuyv.concat(mjpeg) }] }));
  const suggestion = suggestPictureMode(nodes[0].modes);
  assert.strictEqual(suggestion.mode.width, 1920);
  assert.strictEqual(suggestion.mode.height, 1080);
  assert.strictEqual(suggestion.mode.fps, 30);
  assert.strictEqual(suggestion.mode.label, '1080p 30fps');
  const menu = studioModes(nodes[0].modes).map(pictureLabel);
  assert.deepStrictEqual(menu.filter((label, i) => menu.indexOf(label) === i).sort(), ['1080p 30fps', '720p 30fps']);
  assert.ok(Math.abs(normalizeListedFps(1 / 30) - 30) < 0.05);
  const both = parseEnumeratorJson(JSON.stringify({ nodes: [{ path: '/dev/video6', name: 'MiraBox', capture: true, modes: [
    { fourcc: 'MJPG', width: 1920, height: 1080, fps: 60, stepwise: false },
    { fourcc: 'MJPG', width: 1920, height: 1080, fps: 30, stepwise: false },
    { fourcc: 'YUYV', width: 1920, height: 1080, fps: 5, stepwise: false },
  ] }] }));
  const card = emulatedCardModes(both[0].modes);
  assert.deepStrictEqual(card.map((mode) => mode.label), ['1080p 60fps BGR3 (emulated)', '1080p 30fps BGR3 (emulated)']);
  assert.strictEqual(suggestCardMode(both[0].modes).mode.ffmpegFormat, 'bgr24');
  assert.strictEqual(suggestCardMode(both[0].modes).mode.fps, 60);
  assert.match(suggestCardMode(both[0].modes).reason, /YUYV 1920x1080 was listed at 5 fps/);
});

test('picture modes stay at 720p or 1080p MJPEG, and steady fps ignores the first second', () => {
  const modes = [
    { id: 'tiny', width: 640, height: 480, fps: 30, ffmpegFormat: 'yuyv422', stepwise: false },
    { id: 'p720', width: 1280, height: 720, fps: 30, ffmpegFormat: 'mjpeg', stepwise: false },
    { id: 'p1080', width: 1920, height: 1080, fps: 30, ffmpegFormat: 'mjpeg', stepwise: false },
    { id: 'p1080-60', width: 1920, height: 1080, fps: 60, ffmpegFormat: 'mjpeg', stepwise: false },
  ];
  assert.strictEqual(suggestPictureMode(modes).mode.id, 'p1080');
  assert.strictEqual(suggestPictureMode(modes.filter((mode) => mode.id !== 'p1080-60')).mode.id, 'p1080');
  assert.strictEqual(suggestPictureMode([{ id: 'ir', width: 640, height: 360, fps: 15, ffmpegFormat: 'mjpeg', stepwise: false }]).mode, null);
  assert.strictEqual(steadyFps([{ t: 200, frames: 2 }, { t: 1000, frames: 8 }, { t: 3000, frames: 128 }]), 60);
  assert.match(ms2109Note({ usbId: '534d:2109', name: 'MiraBox' }, { height: 1080, fps: 60 }, 30), /MS2109 USB2 limit/);
  assert.strictEqual(ms2109Note({ usbId: '534d:2109', name: 'MiraBox' }, { height: 1080, fps: 60 }, 58), '');
  assert.strictEqual(friendlyAudioLabel('alsa_input.usb-MACROSILICON_MiraBox_Capture-02.analog-stereo'), 'MiraBox audio');
  assert.strictEqual(friendlyAudioLabel('alsa_input.usb-Logitech_Blue_Snowball_iCE_mono-fallback'), 'Blue Snowball mic');
  const pulse = parsePactlSources('1\talsa_input.usb-Logitech_Blue_Snowball_iCE_mono-fallback\t2\ts16le 1ch 48000Hz\tSUSPENDED');
  const hidden = hideAlsaDuplicates(pulse.concat([{ id: 'alsa:plughw:2,0', backend: 'alsa', name: 'plughw:2,0', label: 'ALSA plughw:2,0 Snowball', selectable: true }]));
  assert.strictEqual(hidden.find((row) => row.backend === 'alsa').selectable, false);
});

test('silence and clipping are notes, and a busy ALSA duplicate is not a failure', async () => {
  const report = await runSelfTest({
    machine: { captureDevices: [], audioDevices: { devices: [
      { id: 'pulse', name: 'alsa_input.usb-Logitech_Blue_Snowball', label: 'Blue Snowball mic', backend: 'pulse', selectable: true },
      { id: 'alsa', name: 'plughw:2,0 Snowball', label: 'ALSA Snowball', backend: 'alsa', selectable: true },
      { id: 'mira', name: 'mirabox', label: 'MiraBox audio', backend: 'pulse', selectable: true },
    ] } },
    probeAudio: async (device) => {
      if (device.backend === 'alsa') return { name: device.name, label: device.label, backend: 'alsa', error: 'Device or resource busy' };
      if (device.id === 'mira') return { name: 'MiraBox audio', label: 'MiraBox audio', backend: 'pulse', rmsDb: -91, peakDb: -90, flag: 'no sound detected', error: '' };
      return { name: device.name, label: device.label, backend: 'pulse', rmsDb: -20, peakDb: 0, flag: 'clipping/too loud', error: '' };
    },
    probeEncode: async () => ({ encoder: 'h264_nvenc', kind: 'hardware', error: '', bytes: 10, measuredFps: 30 }),
  });
  assert.strictEqual(report.ok, true);
  const below = await runSelfTest({
    machine: { captureDevices: [{ path: '/dev/video2', friendly: 'Integrated Camera IR', role: 'camera', selectable: true, modes: [{ id: 'ir', width: 640, height: 360, fps: 15, ffmpegFormat: 'gray', stepwise: false }] }], audioDevices: { devices: [] } },
    probeEncode: async () => ({ encoder: 'libx264', error: '', bytes: 1, measuredFps: 30 }),
  });
  assert.strictEqual(below.ok, false);
  assert.strictEqual(below.video[0].failedMinimum, true);
});

test('volume lines become peak and RMS, and the status line stays plain', () => {
  const levels = parseVolume('mean_volume: -22.5 dB\nmax_volume: -3.0 dB\n');
  assert.strictEqual(levels.rmsDb, -22.5);
  assert.strictEqual(levels.peakDb, -3);
  assert.strictEqual(captureStatus('MiraBox Capture', { height: 1080, fps: 60 }), 'MiraBox Capture connected - 1080p60');
});

test('self-test skips a held camera and still encodes a short file', async () => {
  const report = await runSelfTest({
    alpha: '0.2.13',
    encodeSeconds: 1,
    machine: {
      captureDevices: [{
        path: '/dev/video6', friendly: 'MiraBox Capture', role: 'capture-card', selectable: true,
        modes: [{ id: 'm', width: 1920, height: 1080, fps: 60, ffmpegFormat: 'mjpeg', selectable: true, stepwise: false }],
      }],
      audioDevices: { devices: [{ id: 'mic', name: 'alsa_input.mirabox', label: 'MiraBox audio', backend: 'pulse', selectable: true }] },
    },
    holdersOf: () => [{ pid: 4242, name: 'obs', device: '/dev/video6' }],
    probeAudio: async () => ({ id: 'mic', name: 'MiraBox audio', rmsDb: -21, peakDb: -4, error: '' }),
  });
  assert.strictEqual(report.video[0].busy, true);
  assert.match(report.video[0].error, /obs \(pid 4242\)/);
  assert.strictEqual(report.audio[0].peakDb, -4);
  assert.ok(report.encode.encoder);
  assert.ok(report.encode.bytes > 0);
  assert.ok(report.encode.measuredFps > 5);
});
