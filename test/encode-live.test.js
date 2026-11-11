'use strict';
// Synthetic go-live: one libx264 encode, an MKV copy, and an RTMP listener that is
// killed and started again. The encoder process stays the same across the drop.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { buildVideoOutput, audioEncodeArgs } = require('../desktop/broadcast/encode-profile');
const { profileFor } = require('../desktop/broadcast/platforms');
const { createRelay } = require('../desktop/broadcast/relay');
const { startBroadcast } = require('../desktop/broadcast/pipeline');
const { parseRtmpTarget, startPassthrough } = require('../desktop/broadcast/rtmp');
const { createReconnect, attachOutput } = require('../desktop/broadcast/reconnect');
const { mkvCopyArgs } = require('../desktop/broadcast/recording');

const report = { ffmpeg: true, softwareListed: true, hardware: [{ id: 'h264_nvenc', usable: false }] };

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ob-live-'));
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `${cmd} failed`);
  return result.stdout;
}

function keyTimes(file) {
  const text = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=key_frame,best_effort_timestamp_time', '-of', 'csv=p=0', file]);
  return text.trim().split('\n').map((line) => {
    const [key, time] = line.split(',');
    return key === '1' ? Number(time) : NaN;
  }).filter((n) => Number.isFinite(n));
}

function bitrate(file) {
  const text = run('ffprobe', ['-v', 'error', '-show_entries', 'format=bit_rate', '-of', 'default=nw=1:nk=1', file]);
  return Number(text.trim());
}

function listen(port, file) {
  return spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/local-key`, '-c', 'copy', file], { stdio: 'ignore' });
}

async function listenReady(port, file) {
  let last = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const child = listen(port, file);
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (child.exitCode == null) return child;
    last = child;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`RTMP listener on ${port} exited ${last && last.exitCode}`);
}

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const n = probe.address().port;
      probe.close(() => resolve(n));
    });
  });
}

test('ffprobe sees a 2 second keyframe interval and CBR near the requested rate', { timeout: 30000 }, async () => {
  const dir = tmp();
  const file = path.join(dir, 'encode.mkv');
  const profile = Object.assign(profileFor('rumble', 2500), { fps: 30, keyframeSec: 2 });
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '4',
    ...buildVideoOutput('libx264', profile),
    ...audioEncodeArgs(),
    '-f', 'matroska', file,
  ];
  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('encode exited ' + code))));
  });
  const times = keyTimes(file);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  const rate = bitrate(file);
  fs.writeFileSync(path.join(dir, 'ffprobe.json'), JSON.stringify({ times, gaps, bitrate: rate }, null, 2));
  fs.copyFileSync(path.join(dir, 'ffprobe.json'), '/tmp/ob-025-ffprobe.json');
  assert.ok(times.length >= 2, `keyframes ${times.join(',')}`);
  assert.ok(gaps.every((gap) => gap > 1.7 && gap < 2.3), `gaps ${gaps.join(',')}`);
  assert.ok(rate > 1500000 && rate < 4500000, `bitrate ${rate}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('killing the RTMP listener reconnects the output and the MKV keeps the same encoder', { timeout: 45000 }, async () => {
  const dir = tmp();
  const relay = await createRelay({ dir });
  const mkv = path.join(dir, 'record.mkv');
  const firstFile = path.join(dir, 'first.ts');
  const secondFile = path.join(dir, 'second.ts');
  const port = await freePort();
  let handle = null;
  let server = null;
  let recorder = null;
  let output = null;
  const encoderPids = [];
  try {
    handle = await startBroadcast({
      relay, report, source: 'test', allowSoftware: true, muted: false,
      sinks: ['rumble'], videoKbps: 2500,
      encodeProfile: Object.assign(profileFor('rumble', 2500), { fps: 30, keyframeSec: 2 }),
    });
    encoderPids.push(handle.pid);
    recorder = spawn('ffmpeg', mkvCopyArgs(mkv), { stdio: ['pipe', 'ignore', 'ignore'] });
    relay.addTap(recorder.stdin, { maxQueueBytes: 8 * 1024 * 1024 });
    server = await listenReady(port, firstFile);
    const target = parseRtmpTarget(`rtmp://127.0.0.1:${port}/live`, 'local-key');
    const machine = createReconnect({ delays: [200, 400] });
    let current = null;
    output = attachOutput({
      start: async () => {
        const next = startPassthrough(target);
        const detach = relay.addTap(next.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
        current = next;
        await next.ready;
        return { done: next.done, stop() { try { detach(); } catch { /* closed */ } return next.stop(); } };
      },
      machine,
      isStopped: () => false,
    });
    const first = startPassthrough(target);
    const detach = relay.addTap(first.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
    await first.ready;
    machine.markLive();
    await new Promise((r) => setTimeout(r, 1500));
    const before = fs.existsSync(mkv) ? fs.statSync(mkv).size : 0;
    server.kill('SIGKILL');
    try { detach(); } catch { /* closed */ }
    first.stop().catch(() => {});
    const wait = machine.markDropped();
    assert.equal(machine.state, 'reconnecting');
    assert.equal(machine.reconnects, 1);
    await new Promise((r) => setTimeout(r, wait));
    server = await listenReady(port, secondFile);
    await output.connect();
    assert.equal(machine.state, 'live');
    assert.equal(handle.pid, encoderPids[0]);
    await new Promise((r) => setTimeout(r, 1500));
    const after = fs.statSync(mkv).size;
    assert.ok(after > before, `mkv grew ${before} -> ${after}`);
    const secondBytes = await new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (fs.existsSync(secondFile) && fs.statSync(secondFile).size > 1000) return resolve(fs.statSync(secondFile).size);
        if (Date.now() - started > 8000) return reject(new Error('second ingest did not write'));
        setTimeout(tick, 250);
      };
      tick();
    });
    assert.ok(secondBytes > 1000);
    const streams = run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type', '-of', 'json', mkv]);
    const parsed = JSON.parse(streams);
    assert.ok(parsed.streams.some((s) => s.codec_name === 'h264'));
    assert.ok(parsed.streams.some((s) => s.codec_name === 'aac'));
    const evidence = { encoderPid: handle.pid, reconnects: machine.reconnects, mkvBytes: after, secondBytes: fs.statSync(secondFile).size, streams: parsed.streams };
    fs.writeFileSync('/tmp/ob-025-reconnect.json', JSON.stringify(evidence, null, 2));
    assert.equal(current && current.args && current.args.includes('copy'), true);
    assert.ok(!current.args.includes('libx264'));
  } finally {
    if (output) output.stop();
    if (recorder && recorder.exitCode === null) recorder.kill('SIGKILL');
    if (server && server.exitCode === null) server.kill('SIGKILL');
    if (handle) await handle.stop().catch(() => {});
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
