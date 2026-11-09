'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { applyPreviewFrame } = require('../desktop/preview-draw');
const { capturePreviewArgs, JpegSplitter, startJpegPreview } = require('../desktop/broadcast/preview-pump');
const { prepareSource } = require('../desktop/broadcast/capture');

test('the capture-card preview is a 960x540 MJPEG branch from BGR24', async () => {
  const plan = await prepareSource('capture', {
    platform: 'linux',
    preview: true,
    capture: {
      device: { path: '/dev/video6', name: 'MiraBox Capture' },
      mode: { ffmpegFormat: 'bgr24', emulated: true, width: 1920, height: 1080, fps: 60, stepwise: false },
    },
    mjpegDecode: { id: 'nvdec' },
  });
  const args = capturePreviewArgs(plan.video, { ffmpegFormat: 'bgr24' });
  assert.ok(args.includes('-use_libv4l2'));
  assert.ok(args.includes('bgr24'));
  assert.ok(args.includes('mjpeg'));
  assert.ok(args.includes('scale=960:540'));
  assert.ok(args.includes('30'));
  assert.equal(args.includes('copy'), false);
  assert.ok(args.includes('image2pipe'));
  assert.ok(args.includes('/dev/video6'));
  assert.equal(args.includes('scale=640:360'), false);
  assert.ok(args.includes('-r'));
  assert.equal(args.includes('mjpeg_cuvid'), false);
});

test('a capture-card JPEG reaches the renderer image', async () => {
  const frames = [];
  const pump = startJpegPreview({
    args: ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=8', '-frames:v', '2', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
    onFrame: (jpeg) => frames.push(jpeg),
  });
  const deadline = Date.now() + 8000;
  while (!frames.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  pump.stop();
  assert.ok(frames.length >= 1, 'ffmpeg did not emit a JPEG');
  assert.strictEqual(frames[0][0], 0xff);
  assert.strictEqual(frames[0][1], 0xd8);
  const img = { src: '', alt: '', dataset: {} };
  const lines = [];
  const drawn = applyPreviewFrame(
    { source: 'capture', jpegBase64: Buffer.from(frames[0]).toString('base64') },
    { img },
    (line) => lines.push(line),
  );
  assert.strictEqual(drawn.drawn, true);
  assert.ok(img.src.startsWith('data:image/jpeg;base64,'));
  assert.ok(img.src.length > 40);
  assert.deepStrictEqual(lines, ['preview capture frame drawn']);
  const split = new JpegSplitter();
  assert.strictEqual(split.push(Buffer.concat(frames)).length, frames.length);
});
