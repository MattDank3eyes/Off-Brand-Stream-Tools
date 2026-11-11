'use strict';
// Fixture checks only. No capture card and no person were photographed.
const { test } = require('node:test');
const assert = require('node:assert');
const { parseV4l2CtlFormats, prefer1080p60, selectListedMode, captureCardPlan } = require('../desktop/broadcast/v4l2');
const { mixAudio, lastRms } = require('../desktop/broadcast/audio-devices');
const { compositeFace, overlayFilter } = require('../desktop/broadcast/composite');
const { prepareSource } = require('../desktop/broadcast/capture');
const { buildFfmpegArgs, validateArgs } = require('../desktop/broadcast/pipeline');
const { planFor } = require('../desktop/broadcast/encoders');
const { segmentPerson, session } = require('../desktop/broadcast/selfie');

const LIST = `
	[0]: 'YUYV' (YUYV 4:2:2)
		Size: Discrete 1920x1080
			Interval: Discrete 0.033s (30.000 fps)
		Size: Discrete 1280x720
			Interval: Discrete 0.017s (60.000 fps)
	[1]: 'MJPG' (Motion-JPEG)
		Size: Discrete 1920x1080
			Interval: Discrete 0.017s (60.000 fps)
			Interval: Discrete 0.0167s (59.940 fps)
		Size: Discrete 1280x720
			Interval: Discrete 0.033s (30.000 fps)
`;

test('1080p60 and 59.94 stay distinct, and 30 fps is not called 60', () => {
  const modes = parseV4l2CtlFormats(LIST);
  const sixty = selectListedMode(modes, { width: 1920, height: 1080, fps: 60, ffmpegFormat: 'mjpeg' });
  const film = selectListedMode(modes, { width: 1920, height: 1080, fps: 59.94, ffmpegFormat: 'mjpeg' });
  assert.strictEqual(sixty.ok, true);
  assert.strictEqual(film.ok, true);
  assert.notStrictEqual(sixty.mode.fps, film.mode.fps);
  const only30 = modes.filter((m) => m.width === 1280);
  const missing = selectListedMode(only30, { width: 1920, height: 1080, fps: 60 });
  assert.strictEqual(missing.ok, false);
  assert.match(missing.blocker, /did not list/);
  const best = prefer1080p60(modes);
  assert.strictEqual(best.mode.width, 1920);
  assert.ok(Math.abs(best.mode.fps - 60) < 0.011 || Math.abs(best.mode.fps - 59.94) < 0.02);
  const plan = captureCardPlan({ device: { path: '/dev/video2', name: 'fixture' }, mode: sixty.mode });
  assert.ok(plan.video.includes('1920x1080'));
  assert.ok(plan.video.includes('60'));
  assert.strictEqual(plan.videoFilter, '');
  assert.ok(!String(plan.videoFilter).includes('fps='));
  const slow = captureCardPlan({
    device: { path: '/dev/video2', name: 'fixture' },
    mode: modes.find((m) => m.width === 1920 && m.fps === 30),
  });
  assert.match(slow.note, /not 1080p60/);
});

test('capture audio and the microphone are separate, and the card is not cut out', async () => {
  const card = { id: 'alsa:plughw:1,0', backend: 'alsa', name: 'plughw:1,0', selectable: true };
  const mic = { id: 'alsa:plughw:0,0', backend: 'alsa', name: 'plughw:0,0', selectable: true };
  const mix = mixAudio({ card, mic, cardVolume: 80, micVolume: 40, levelDir: '/tmp/oblevels', firstAudioIndex: 2 });
  assert.strictEqual(mix.inputs.length, 2);
  assert.match(mix.filter, /volume=0\.80/);
  assert.match(mix.filter, /volume=0\.40/);
  assert.match(mix.filter, /\[2:a\]/);
  assert.match(mix.filter, /\[3:a\]/);
  assert.ok(!mix.filter.includes('[1:a]'));
  assert.strictEqual(mixAudio({ card, mic: card }).error.includes('same device'), true);
  assert.strictEqual(mixAudio({ masterMuted: true, card }).inputs.length, 0);
  assert.strictEqual(lastRms('lavfi.astats.Overall.RMS_level=-12.5\nlavfi.astats.Overall.RMS_level=-4'), -4);

  const modes = parseV4l2CtlFormats(LIST);
  const mode = selectListedMode(modes, { width: 1920, height: 1080, fps: 60, ffmpegFormat: 'mjpeg' }).mode;
  const faceMode = modes.find((m) => m.width === 1280 && m.fps === 30);
  const plan = await prepareSource('capture', {
    capture: { device: { path: '/dev/video2', name: 'card' }, mode },
    face: { device: { path: '/dev/video3', name: 'face' }, mode: faceMode, cutout: true, modelReady: true },
    audioMix: { card, mic, cardVolume: 100, micVolume: 50, levelDir: '/tmp/oblevels' },
  });
  assert.strictEqual(plan.ok, true);
  assert.match(plan.overlayGraph, /eof_action=pass/);
  assert.match(plan.note, /capture card is not segmented/);
  assert.ok(!plan.overlayGraph.includes('/dev/video2'));
  const args = buildFfmpegArgs({
    plan: planFor('libx264'),
    input: { ...plan, videoKbps: 2500 },
    muted: false,
    port: 9,
  });
  validateArgs(args, { video: true });
  assert.strictEqual(args.filter((a) => a === '-c:v').length, 1);
  assert.ok(args.includes('/dev/video2'));
  assert.ok(!args.join(' ').includes('fps=60'));
  const same = await prepareSource('capture', {
    capture: { device: { path: '/dev/video2', name: 'card' }, mode },
    face: { device: { path: '/dev/video2', name: 'card' }, mode, cutout: true, modelReady: true },
  });
  assert.match(same.blocker, /same device/);
});

test('a face mask changes only the overlay pixels', () => {
  const bw = 4, bh = 2, fw = 2, fh = 1;
  const base = Buffer.alloc(bw * bh * 4, 0);
  for (let i = 0; i < base.length; i += 4) { base[i] = 10; base[i + 3] = 255; }
  const face = Buffer.alloc(fw * fh * 4, 0);
  face[0] = 200; face[3] = 255; face[4] = 200; face[7] = 255;
  const out = compositeFace(base, face, [1, 0], { bw, bh, x: 1, y: 0, fw, fh });
  assert.strictEqual(out[0], 10, 'pixel left of the face stays the capture card');
  assert.strictEqual(out[4], 200, 'masked face pixel replaces the card');
  assert.strictEqual(out[8], 10, 'zero alpha keeps the capture card');
});

test('the selfie model runs on a synthetic frame and does not touch a capture-card buffer', async () => {
  const { MODEL_W, MODEL_H } = require('../desktop/broadcast/selfie');
  const rgb = Buffer.alloc(MODEL_W * MODEL_H * 3, 20);
  for (let y = 0; y < MODEL_H; y++) {
    for (let x = 0; x < MODEL_W; x++) {
      const dx = (x - 128) / 40;
      const dy = (y - 72) / 55;
      if (dx * dx + dy * dy < 1) {
        const i = (y * MODEL_W + x) * 3;
        rgb[i] = rgb[i + 1] = rgb[i + 2] = 180;
      }
    }
  }
  await session();
  const t0 = Date.now();
  const person = await segmentPerson(rgb);
  const ms = Date.now() - t0;
  assert.strictEqual(person.length, MODEL_W * MODEL_H);
  let inside = 0, insideN = 0, outside = 0, outsideN = 0;
  for (let y = 0; y < MODEL_H; y++) {
    for (let x = 0; x < MODEL_W; x++) {
      const dx = (x - 128) / 40;
      const dy = (y - 72) / 55;
      const v = person[y * MODEL_W + x];
      if (dx * dx + dy * dy < 1) { inside += v; insideN++; }
      else { outside += v; outsideN++; }
    }
  }
  assert.ok(inside / insideN > outside / outsideN, 'the oval scored as more person than the background');
  assert.ok(ms < 3000, 'inference ms ' + ms);
  const graph = overlayFilter(1, 0, false);
  assert.match(graph, /\[0:v\]/);
  assert.ok(!graph.includes('scale='));
});
