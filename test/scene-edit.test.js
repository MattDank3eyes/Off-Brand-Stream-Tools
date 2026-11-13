'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { spawn } = require('child_process');
const geom = require('../desktop/scene-edit');
const { compositeLayers } = require('../desktop/broadcast/overlay-composite');
const { buildFfmpegArgs, validateArgs } = require('../desktop/broadcast/pipeline');
const { planFor } = require('../desktop/broadcast/encoders');
const { testPlan } = require('../desktop/broadcast/capture');

function redBitmap(w, h) {
  const bgra = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    bgra[i * 4] = 20;
    bgra[i * 4 + 1] = 30;
    bgra[i * 4 + 2] = 240;
    bgra[i * 4 + 3] = 255;
  }
  return bgra;
}

function rectRed(bgra, cw, x, y, w, h) {
  let n = 0;
  let hit = 0;
  const x1 = Math.min(cw, x + w);
  const y1 = Math.min(Math.floor(bgra.length / 4 / cw), y + h);
  for (let yy = Math.max(0, y); yy < y1; yy += 2) {
    for (let xx = Math.max(0, x); xx < x1; xx += 2) {
      const i = (yy * cw + xx) * 4;
      n += 1;
      if (bgra[i + 2] > 180 && bgra[i + 1] < 80 && bgra[i] < 80) hit += 1;
    }
  }
  return n ? hit / n : 0;
}

test('move, resize, snap, nudge, and the layer menu use 1920x1080 coordinates', () => {
  const layers = geom.ensureElements('capture', [], { face: true });
  const program = layers.find((layer) => layer.kind === 'program');
  const face = layers.find((layer) => layer.kind === 'face');
  assert.ok(geom.isFullFrame(program));
  assert.ok(geom.isDefaultFace(face));
  geom.resize(program, 'se', -400, -200, { keepAspect: false });
  const locked = { x: 0, y: 0, w: 400, h: 200, crop: { l: 0, t: 0, r: 0, b: 0 } };
  geom.resize(locked, 'se', 100, 20, { keepAspect: true, ctrl: true });
  assert.strictEqual(locked.w, 500);
  assert.strictEqual(locked.h, 220);
  assert.strictEqual(program.w, 1520);
  assert.strictEqual(program.h, 880);
  program.x = 12;
  program.y = 8;
  geom.snapMove(program, []);
  assert.strictEqual(program.x, 0);
  assert.strictEqual(program.y, 0);
  geom.nudge(face, 'ArrowRight', true);
  assert.strictEqual(face.x, 1426);
  geom.fitToScreen(face);
  assert.ok(face.w <= geom.CANVAS_W && face.h <= geom.CANVAS_H);
  geom.center(face);
  assert.strictEqual(face.x, Math.round((1920 - face.w) / 2));
  geom.bringForward(layers, program);
  assert.strictEqual(layers[layers.length - 1].id, 'program');
  geom.sendBack(layers, program);
  assert.strictEqual(layers[0].id, 'program');
  const hit = geom.hitTest(layers, face.x + 2, face.y + 2);
  assert.strictEqual(hit.id, 'face');
});

test('a moved test layer is in the preview buffer and in an encoded frame', async () => {
  const sw = 80;
  const sh = 48;
  const layer = { bgra: redBitmap(sw, sh), sw, sh, x: 40, y: 30, w: sw, h: sh, scale: 1, opacity: 1, visible: true, crop: { l: 0, t: 0, r: 0, b: 0 } };
  const moved = Object.assign({}, layer);
  geom.resize(moved, 'se', 40, 20, { keepAspect: false });
  moved.x = 400;
  moved.y = 180;
  const cw = 640;
  const ch = 360;
  const sx = cw / geom.CANVAS_W;
  const sy = ch / geom.CANVAS_H;
  const placed = {
    ...moved,
    x: Math.round(moved.x * sx),
    y: Math.round(moved.y * sy),
    scale: (moved.w / sw) * sx,
  };
  const frame = compositeLayers(cw, ch, [placed]);
  const old = rectRed(frame, cw, Math.round(40 * sx), Math.round(30 * sy), Math.round(sw * sx), Math.round(sh * sy));
  const next = rectRed(frame, cw, placed.x + 4, placed.y + 4, Math.round(moved.w * sx) - 8, Math.round(moved.h * sy) - 8);
  assert.ok(next > 0.8, `new box red ${next}`);
  assert.ok(old < 0.2, `old box red ${old}`);
  const png = '/tmp/obst-scene-moved.png';
  const ts = '/tmp/obst-scene-moved.ts';
  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${cw}x${ch}`, '-r', '30', '-i', 'pipe:0', '-frames:v', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-f', 'mpegts', ts], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(err)));
    child.stdin.write(frame);
    child.stdin.end();
  });
  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', ts, '-frames:v', '1', '-update', '1', png]);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error('grab failed')));
  });
  const raw = await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'bgra', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('decode failed')));
  });
  const encoded = rectRed(raw, cw, placed.x + 4, placed.y + 4, Math.round(moved.w * sx) - 8, Math.round(moved.h * sy) - 8);
  assert.ok(encoded > 0.5, `encoded red ${encoded}`);
  assert.ok(fs.existsSync(png));
  const filter = geom.programFilter(0, { x: moved.x, y: moved.y, w: moved.w, h: moved.h, crop: {} });
  assert.match(filter, new RegExp(`overlay=${moved.x}:${moved.y}`));
  assert.match(filter, new RegExp(`scale=${moved.w}:${moved.h}`));
  const args = buildFfmpegArgs({
    plan: planFor('libx264'),
    input: { ...testPlan(), videoKbps: 2500, programBox: { x: 100, y: 80, w: 800, h: 450, crop: {} } },
    muted: true,
    port: 9,
  });
  validateArgs(args, { video: true });
  assert.match(args.join(' '), /overlay=100:80/);
  assert.match(args.join(' '), /scale=800:450/);
});
