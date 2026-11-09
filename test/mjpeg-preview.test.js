'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { exec } = require('../desktop/broadcast/portal');
const { parseEnumeratorJson, captureCardPlan } = require('../desktop/broadcast/v4l2');

test('a long enumerator document is kept from the start and still parses', async () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({
    path: `/dev/video${i}`,
    name: 'MiraBox Capture ' + 'mode'.repeat(150),
    product: 'MiraBox Capture',
    index: 0,
    usb: 'usb1/1-3:1.0',
    driver: 'uvcvideo',
    capture: i === 6,
    metadata: i !== 6,
    openError: '',
    modes: i === 6 ? [{ fourcc: 'MJPG', stepwise: false, width: 1920, height: 1080, fps: 60 }] : [],
  }));
  const payload = JSON.stringify({ tool: 'v4l2-enum', nodes });
  assert.ok(payload.length > 4000);
  const listed = await exec(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(payload)})`], process.env, 5000);
  assert.ok(listed.out.startsWith('{"tool":"v4l2-enum"'));
  assert.ok(listed.out.length > 4000);
  const parsed = parseEnumeratorJson(listed.out);
  assert.strictEqual(parsed.length, 12);
  assert.strictEqual(parsed.find((n) => n.path === '/dev/video6').modes[0].fps, 60);
});

test('empty MJPEG packets do not stop a preview frame', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mjpeg-'));
  const jpeg = path.join(dir, 'one.jpg');
  const mix = path.join(dir, 'mix.mjpeg');
  const out = path.join(dir, 'out.jpg');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=1', '-frames:v', '1', '-c:v', 'mjpeg', jpeg], { stdio: 'ignore' });
  const good = fs.readFileSync(jpeg);
  const empty = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd9])]);
  const eoi = Buffer.from([0xff, 0xd9]);
  const parts = [];
  for (let i = 0; i < 6; i++) parts.push(eoi, empty, good);
  fs.writeFileSync(mix, Buffer.concat(parts));
  const plan = captureCardPlan({
    device: { path: '/dev/video6', name: 'MiraBox Capture' },
    mode: { ffmpegFormat: 'mjpeg', width: 1920, height: 1080, fps: 60, stepwise: false },
  });
  assert.ok(plan.video.some((arg) => String(arg).includes('discardcorrupt')));
  assert.ok(plan.video.includes('ignore_err'));
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-fflags', '+discardcorrupt', '-err_detect', 'ignore_err', '-f', 'mjpeg', '-i', mix, '-frames:v', '16', '-update', '1', out];
  execFileSync('ffmpeg', args, { stdio: 'ignore' });
  const written = fs.readFileSync(out);
  assert.ok(written.length > 100);
  assert.strictEqual(written[0], 0xff);
  assert.strictEqual(written[1], 0xd8);
  fs.rmSync(dir, { recursive: true, force: true });
});
