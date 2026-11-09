'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareSource } = require('../desktop/broadcast/capture');
const { previewFrame } = require('../desktop/broadcast/pipeline');
const { frameArrived, aliveOwned, killOwned } = require('../desktop/broadcast/ffmpeg-child');
const { probeMjpegDecode } = require('../desktop/broadcast/mjpeg-decode');

const mira = {
  device: { path: '/dev/video6', name: 'MiraBox Capture' },
  mode: { ffmpegFormat: 'mjpeg', width: 1920, height: 1080, fps: 60, stepwise: false },
};

function hangScript(dir) {
  const file = path.join(dir, 'hang-ffmpeg.sh');
  const node = process.execPath.replace(/'/g, `'\\''`);
  fs.writeFileSync(file, `#!/bin/sh\nexec '${node}' -e 'process.on("SIGTERM",()=>{}); process.on("SIGINT",()=>{}); setInterval(()=>{}, 1000)'\n`, { mode: 0o755 });
  return file;
}

test('a capture card does not use mjpeg_cuvid even when a generated probe said nvdec', async () => {
  const plan = await prepareSource('capture', {
    platform: 'linux',
    preview: true,
    capture: mira,
    mjpegDecode: { id: 'nvdec', detail: 'generated frame' },
  });
  assert.strictEqual(plan.decode.id, 'software');
  assert.ok(!plan.video.includes('mjpeg_cuvid'));
  assert.ok(!plan.video.includes('cuda'));
  assert.ok(!plan.video.includes('vaapi'));
  assert.ok(plan.video.includes('-input_format') && plan.video.includes('mjpeg'));
  const probed = await probeMjpegDecode();
  assert.strictEqual(probed.id, 'software');
  assert.match(probed.detail, /mjpeg_cuvid is not used/);
});

test('frame progress ignores a zero frame count', () => {
  assert.strictEqual(frameArrived('frame=0\nfps=0.0\nprogress=continue\n'), false);
  assert.strictEqual(frameArrived('frame=0\nframe=12\nprogress=continue\n'), true);
});

test('a preview that writes no frame is killed with SIGKILL and a later open is not blocked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-watch-'));
  const script = hangScript(dir);
  const events = [];
  const log = (event) => events.push(event);
  let firstPid = null;
  const first = previewFrame({
    source: 'capture',
    outFile: path.join(dir, 'first.jpg'),
    ffmpegPath: script,
    capture: mira,
    mjpegDecode: { id: 'nvdec' },
    firstFrameMs: 20000,
    log: (event) => { if (event.type === 'start') firstPid = event.pid; },
  }).then(() => null, (err) => err);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(firstPid);
  const started = Date.now();
  const failed = await previewFrame({
    source: 'capture',
    outFile: path.join(dir, 'second.jpg'),
    ffmpegPath: script,
    capture: mira,
    firstFrameMs: 400,
    log,
  }).then(() => null, (err) => err);
  const elapsed = Date.now() - started;
  const firstErr = await first;
  try {
    assert.ok(elapsed < 2000, `watchdog waited ${elapsed} ms`);
    assert.strictEqual(failed.code, 'PREVIEW_WATCHDOG');
    assert.match(failed.message, /SIGKILL/);
    assert.ok(!failed.args.includes('mjpeg_cuvid'));
    assert.ok(events.some((event) => event.type === 'start' && event.args.join(' ').includes('/dev/video6')));
    assert.ok(events.some((event) => event.type === 'fail'));
    assert.throws(() => process.kill(firstPid, 0));
    assert.ok(firstErr && (firstErr.code === 'PREVIEW_WATCHDOG' || firstErr.code === 'PREVIEW_FAILED'));
    assert.strictEqual(aliveOwned().length, 0);
  } finally {
    killOwned();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a software preview still records the first frame', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-preview-ok-'));
  const outFile = path.join(dir, 'frame.jpg');
  const events = [];
  try {
    const shot = await previewFrame({
      source: 'test',
      outFile,
      firstFrameMs: 5000,
      log: (event) => events.push(event),
    });
    assert.ok(shot.firstFrameMs >= 0 && shot.firstFrameMs < 5000);
    assert.ok(fs.statSync(outFile).size > 100);
    assert.ok(events.some((event) => event.type === 'start'));
    assert.ok(events.some((event) => event.type === 'first-frame'));
    assert.ok(!String((events.find((event) => event.type === 'start') || {}).args).includes('mjpeg_cuvid'));
  } finally {
    killOwned();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
