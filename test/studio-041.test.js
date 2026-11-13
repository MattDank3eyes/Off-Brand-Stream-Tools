'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { mirrorProgram } = require('../desktop/broadcast/program-mirror');
const { scaleFilter, needsOwnEncodeForSize, rescaleArgs } = require('../desktop/broadcast/rescale');
const { parseRtmpTarget, startPassthrough, startRescale } = require('../desktop/broadcast/rtmp');

test('the dashboard program view matches the program frame and opens no capture', () => {
  const page = fs.readFileSync(path.join(__dirname, '../public/static/program.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../src/views.js'), 'utf8');
  assert.doesNotMatch(page, /watchPreview/);
  assert.doesNotMatch(page, /Add source/);
  assert.match(page, /frame\.program/);
  assert.match(page, /Not live/);
  assert.match(html, /id="program-empty">Not live/);
  assert.doesNotMatch(html, /id="prog-scenes"/);
  const camera = Buffer.from('camera');
  const program = Buffer.from('program');
  const idle = mirrorProgram({ live: false, programFrame: program });
  assert.equal(idle.state, 'not-live');
  assert.equal(idle.frame, null);
  assert.equal(idle.opensCapture, false);
  const live = mirrorProgram({ live: true, programFrame: program });
  assert.equal(live.frame, program);
  assert.notEqual(live.frame, camera);
  assert.equal(live.opensCapture, false);
});

test('a different output size needs its own encode; the same size does not', () => {
  const canvas = { w: 1280, h: 720 };
  assert.equal(needsOwnEncodeForSize(canvas, '', 30), false);
  assert.equal(needsOwnEncodeForSize(canvas, '1280x720', 30), false);
  assert.equal(needsOwnEncodeForSize(canvas, '1920x1080', 30), true);
  assert.match(scaleFilter('cuda', 1920, 1080), /scale_cuda=1920:1080/);
  assert.match(scaleFilter('vaapi', 1920, 1080), /scale_vaapi/);
  assert.match(scaleFilter('cpu', 1920, 1080), /flags=lanczos/);
  const args = rescaleArgs({ width: 1920, height: 1080, fps: 60, kbps: 6000, scaler: 'cpu' });
  assert.match(args.join(' '), /scale=1920:1080:flags=lanczos,fps=60/);
  assert.ok(!args.join('\n').includes('rtmp://'));
});

function listenPort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const n = probe.address().port; probe.close(() => resolve(n)); });
  });
}

function ffprobe(file) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || 'ffprobe failed');
  return JSON.parse(r.stdout).streams[0];
}

test('a 720p canvas is shared at 720p and rescaled to 1080p60 for one RTMP output', { timeout: 40000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-rescale-'));
  const plain = path.join(dir, 'plain.flv');
  const twitch = path.join(dir, 'twitch.flv');
  const portA = await listenPort();
  const portB = await listenPort();
  const serverA = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${portA}/live/plain-key`, '-c', 'copy', plain], { stdio: 'ignore' });
  const serverB = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${portB}/live/twitch-key`, '-c', 'copy', twitch], { stdio: 'ignore' });
  let pass;
  let scaled;
  let source;
  try {
    await new Promise((r) => setTimeout(r, 500));
    pass = startPassthrough(parseRtmpTarget(`rtmp://127.0.0.1:${portA}/live`, 'plain-key'));
    scaled = startRescale(parseRtmpTarget(`rtmp://127.0.0.1:${portB}/live`, 'twitch-key'), { width: 1920, height: 1080, fps: 60, kbps: 2500, scaler: 'cpu' });
    assert.match(scaled.args.join(' '), /1920:1080/);
    await pass.ready;
    await scaled.ready;
    source = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-f', 'mpegts', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    source.stdout.on('data', (chunk) => {
      if (pass.stdin.writable) pass.stdin.write(chunk);
      if (scaled.stdin.writable) scaled.stdin.write(chunk);
    });
    await new Promise((resolve, reject) => {
      source.on('error', reject);
      source.on('close', (code) => code === 0 ? resolve() : reject(new Error('source exited ' + code)));
    });
    pass.stdin.end();
    scaled.stdin.end();
    await pass.done;
    await scaled.done;
    await new Promise((resolve) => { if (serverA.exitCode !== null) resolve(); else serverA.once('exit', resolve); });
    await new Promise((resolve) => { if (serverB.exitCode !== null) resolve(); else serverB.once('exit', resolve); });
    const a = ffprobe(plain);
    const b = ffprobe(twitch);
    assert.equal(a.width, 1280);
    assert.equal(a.height, 720);
    assert.equal(b.width, 1920);
    assert.equal(b.height, 1080);
    assert.equal(a.codec_name, 'h264');
    assert.equal(b.codec_name, 'h264');
  } finally {
    if (source && source.exitCode === null) source.kill('SIGKILL');
    if (pass) await pass.stop().catch(() => {});
    if (scaled) await scaled.stop().catch(() => {});
    if (serverA.exitCode === null) serverA.kill('SIGKILL');
    if (serverB.exitCode === null) serverB.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
