'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { placeCameraPreview, rasterScene } = require('../desktop/preview-draw');
const { capturePreviewArgs, pickPreviewMode, previewFrameCost } = require('../desktop/broadcast/preview-pump');
const { uniqueWidgets } = require('../desktop/broadcast/widgets');

test('a camera-only scene paints inside the layer, and a fullscreen camera or a screen still works', () => {
  const face = { x: 1416, y: 786, w: 480, h: 270, opacity: 1, cutout: false };
  const only = placeCameraPreview({ hasProgram: false, face, camera: true });
  assert.equal(only.blank, true);
  assert.equal(only.background, null);
  assert.equal(only.pip, true);
  const px = rasterScene({ width: 1920, height: 1080, face, color: [20, 40, 60] });
  let outside = 0;
  let inside = 0;
  for (let y = 0; y < 1080; y += 8) {
    for (let x = 0; x < 1920; x += 8) {
      const i = (y * 1920 + x) * 4;
      const on = x >= face.x && x < face.x + face.w && y >= face.y && y < face.y + face.h;
      if (on) {
        inside += 1;
        assert.equal(px[i + 3], 255);
        assert.equal(px[i], 20);
      } else if (px[i] || px[i + 1] || px[i + 2] || px[i + 3]) outside += 1;
    }
  }
  assert.ok(inside > 0);
  assert.equal(outside, 0);
  const full = placeCameraPreview({ hasProgram: false, face: { x: 0, y: 0, w: 1920, h: 1080 }, camera: true });
  assert.equal(full.background, 'camera');
  assert.equal(full.pip, false);
  const both = placeCameraPreview({ hasProgram: true, face, camera: true });
  assert.equal(both.background, 'program');
  assert.equal(both.pip, true);
});

test('the camera preview copies the camera JPEG and does not re-encode it', () => {
  const modes = [
    { ffmpegFormat: 'mjpeg', width: 1920, height: 1080, fps: 30, selectable: true },
    { ffmpegFormat: 'mjpeg', width: 1280, height: 720, fps: 30, selectable: true },
    { ffmpegFormat: 'mjpeg', width: 640, height: 480, fps: 30, selectable: true },
  ];
  const picked = pickPreviewMode(modes, 480, 270);
  assert.equal(picked.width, 640);
  assert.equal(picked.height, 480);
  const video = ['-f', 'v4l2', '-input_format', 'mjpeg', '-framerate', '30', '-video_size', '640x480', '-i', '/dev/video0'];
  const args = capturePreviewArgs(video, picked);
  const cost = previewFrameCost(args);
  assert.equal(cost.jpegReencode, false);
  assert.equal(cost.copies, 1);
  assert.equal(cost.codec, 'copy');
  assert.equal(args.includes('image2pipe'), false);
  assert.equal(args.includes('-q:v'), false);
  const old = ['-f', 'v4l2', '-input_format', 'mjpeg', '-i', '/dev/video0', '-vf', 'scale=960:540', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'];
  const before = previewFrameCost(old);
  assert.equal(before.jpegReencode, true);
  assert.equal(before.copies, 3);
  const page = fs.readFileSync(path.join(__dirname, '../src/routes/pages.js'), 'utf8');
  assert.equal(page.includes('data-output-act="twitch"'), false);
  const main = fs.readFileSync(path.join(__dirname, '../desktop/main.js'), 'utf8');
  assert.match(main, /let forceShmScreen = false/);
  assert.equal(fs.readFileSync(path.join(__dirname, '../desktop/broadcast/pipeline.js'), 'utf8').includes('setPriority'), false);
  assert.match(fs.readFileSync(path.join(__dirname, '../desktop/broadcast/preview-pump.js'), 'utf8'), /setPriority\(child\.pid, 10\)/);
  const goals = uniqueWidgets([
    { id: 'widget-goal', builtinId: 'goal', url: 'https://example.test/studio/t?only=goal', x: 520, y: 40, w: 800, h: 90 },
    { id: 'goal-again', url: 'https://example.test/studio/t?only=goal', x: 40, y: 40, w: 640, h: 120 },
  ]);
  assert.equal(goals.length, 1);
  assert.equal(goals[0].id, 'widget-goal');
});

test('copying a camera JPEG uses less CPU than decoding and re-encoding it', { timeout: 20000 }, () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ob-preview-'));
  const clip = path.join(dir, 'cam.mjpeg');
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x480:rate=30', '-t', '1', '-an', '-c:v', 'mjpeg', '-q:v', '5', clip], { stdio: 'ignore' });
  assert.equal(made.status, 0);
  function userMs(args) {
    const started = process.hrtime.bigint();
    const result = spawnSync('ffmpeg', args, { stdio: 'ignore' });
    return { ms: Number(process.hrtime.bigint() - started) / 1e6, status: result.status };
  }
  const before = userMs(['-hide_banner', '-loglevel', 'error', '-i', clip, '-an', '-vf', 'scale=960:540', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1']);
  const after = userMs(['-hide_banner', '-loglevel', 'error', '-i', clip, '-an', '-c', 'copy', '-f', 'mjpeg', 'pipe:1']);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(before.status, 0);
  assert.equal(after.status, 0);
  console.log(`PREVIEW_CPU_MS reencode=${before.ms.toFixed(0)} copy=${after.ms.toFixed(0)}`);
  assert.ok(after.ms < before.ms, `copy ${after.ms} ms was not cheaper than re-encode ${before.ms} ms`);
});
