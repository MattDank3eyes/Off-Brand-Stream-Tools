'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { holdersOf, parseVolume, runSelfTest } = require('../desktop/broadcast/self-test');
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
