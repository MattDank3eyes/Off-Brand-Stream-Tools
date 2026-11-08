'use strict';
// Broadcaster: one encode, one uplink, relay copies bytes to local sinks.
// The media tests shell out to the system ffmpeg. They do not open a platform account.
const { describe, test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');
const { SINKS, assertSinkId, assertNotRemote } = require('../desktop/broadcast/sinks');
const { redact } = require('../desktop/broadcast/redact');
const { readProc } = require('../desktop/broadcast/proc');
const { SOURCES, OS_TARGETS, screenPlan, cameraPlan, microphonePlan, resolveSource } = require('../desktop/broadcast/capture');
const { parseEncoderList, probeEncoders, chooseEncoder, planFor, LEAVE_UNUSED } = require('../desktop/broadcast/encoders');
const { createRelay } = require('../desktop/broadcast/relay');
const { buildFfmpegArgs, validateArgs, startBroadcast, previewFrame, remuxCopy, encoderRunning } = require('../desktop/broadcast/pipeline');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ob-bc-'));
function once(emitter, ev) {
  return new Promise((resolve, reject) => {
    emitter.once(ev, resolve);
    emitter.once('error', reject);
  });
}
function ffprobe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout).streams;
}
function ffmpegKids() {
  if (process.platform !== 'linux') return [];
  const kids = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[1];
      if (ppid !== String(process.pid)) continue;
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`).toString();
      if (cmd.includes('ffmpeg')) kids.push(name);
    } catch { /* process exited */ }
  }
  return kids;
}
function labels(rows) { return rows.map((r) => r.label); }

test('destination lists stay A-Z and remote targets are refused', () => {
  assert.deepStrictEqual(labels(SINKS), [...labels(SINKS)].sort((a, b) => a.localeCompare(b, 'en')));
  assert.deepStrictEqual(labels(SOURCES), [...labels(SOURCES)].sort((a, b) => a.localeCompare(b, 'en')));
  assert.deepStrictEqual(labels(OS_TARGETS), ['Linux', 'macOS', 'Windows']);
  assert.ok(!OS_TARGETS.some((o) => /ios|iphone|ipad/i.test(o.label)));
  assert.strictEqual(assertSinkId('kick').label, 'Kick');
  assert.throws(() => assertSinkId('rtmp://example/live/secret'), /local test sinks/);
  assert.throws(() => assertNotRemote('rtmp://example/live/abc'), (e) => e.code === 'REMOTE_DESTINATION_DISABLED');
  assert.throws(() => assertNotRemote('kick?stream_key=supersecret'), (e) => e.code === 'REMOTE_DESTINATION_DISABLED');
  assert.doesNotThrow(() => assertNotRemote('youtube'));
});

test('logs drop tokens and stream keys', () => {
  const out = redact('connect tcp://127.0.0.1/x?token=abc123&stream_key=supersecret Bearer abc.def');
  assert.ok(!out.includes('abc123'));
  assert.ok(!out.includes('supersecret'));
  assert.ok(!out.includes('abc.def'));
});

test('encoder policy: one H.264, hardware first, software only when asked, HEVC and AV1 never', () => {
  const listed = parseEncoderList(' V....D libx264             H.264\n V....D h264_nvenc          NVENC\n V....D libaom-av1          AV1\n');
  assert.ok(listed.has('libx264') && listed.has('h264_nvenc') && listed.has('libaom-av1'));
  const hw = { ffmpeg: true, softwareListed: true, hardware: [{ id: 'h264_nvenc', usable: true }], leftUnused: ['libaom-av1'] };
  assert.strictEqual(chooseEncoder(hw, { allowSoftware: false }).id, 'h264_nvenc');
  assert.strictEqual(chooseEncoder(hw, { allowSoftware: true }).kind, 'hardware');
  const none = { ffmpeg: true, softwareListed: true, hardware: [{ id: 'h264_nvenc', usable: false, reason: 'no device' }], leftUnused: LEAVE_UNUSED };
  assert.strictEqual(chooseEncoder(none, { allowSoftware: false }), null);
  assert.strictEqual(chooseEncoder(none, { allowSoftware: true }).id, 'libx264');
  assert.strictEqual(chooseEncoder({ ffmpeg: true, softwareListed: false, hardware: [], leftUnused: ['libaom-av1'] }, { allowSoftware: true }), null);
  const args = buildFfmpegArgs({ plan: planFor('libx264'), input: resolveSource('test'), muted: false, seconds: 2, port: 9 });
  const checked = validateArgs(args, { video: true });
  assert.deepStrictEqual(checked.videoEncoders, ['libx264']);
  assert.strictEqual(args.filter((a) => a === '-c:a').length, 1);
  assert.strictEqual(args.filter((a) => String(a).startsWith('tcp://')).length, 1);
  assert.ok(!args.join(' ').includes('kick'));
  const muted = buildFfmpegArgs({ plan: planFor('libx264'), input: resolveSource('test'), muted: true, seconds: 2, port: 9 });
  assert.ok(muted.includes('-an'));
  assert.ok(!muted.includes('sine=frequency=440:sample_rate=48000'));
  assert.ok(!muted.includes('-c:a'));
  const audioOnly = buildFfmpegArgs({
    plan: planFor('libx264'),
    input: { video: null, audio: ['-f', 'pulse', '-i', 'default'] },
    muted: false,
    port: 9,
  });
  validateArgs(audioOnly, { video: false });
  assert.ok(audioOnly.includes('-vn'));
  assert.ok(!audioOnly.includes('-c:v'));
});

test('capture profiles: X11 is runnable, Wayland portal is a blocker, Windows and macOS are configured only', () => {
  const x = screenPlan('linux', { DISPLAY: ':1', WAYLAND_DISPLAY: '' });
  assert.strictEqual(x.ok, true);
  assert.ok(x.video.includes('x11grab') && x.video.includes(':1') && x.video.includes('640x360'));
  const wayland = screenPlan('linux', { DISPLAY: '', WAYLAND_DISPLAY: 'wayland-0' });
  assert.strictEqual(wayland.ok, false);
  assert.match(wayland.blocker, /xdg-desktop-portal/);
  assert.match(wayland.blocker, /PipeWire/);
  const both = screenPlan('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' });
  assert.match(both.note, /XWayland|portal/);
  const win = screenPlan('win32', {});
  assert.strictEqual(win.runnable, false);
  assert.ok(win.video.includes('gdigrab'));
  const mac = screenPlan('darwin', {});
  assert.strictEqual(mac.runnable, false);
  assert.match(mac.note, /macOS/);
  assert.match(mac.note, /Not run from Linux/);
  assert.match(cameraPlan('darwin', {}).note, /Not iOS|not iOS|Not iOS/);
  const cam = cameraPlan('linux', {}, () => false);
  assert.match(cam.blocker, /V4L2/);
  const mic = microphonePlan('linux', { XDG_RUNTIME_DIR: '/no/such/runtime' }, () => false);
  assert.match(mic.blocker, /PulseAudio/);
  assert.match(mic.blocker, /PipeWire/);
  const pipeOnly = microphonePlan('linux', { XDG_RUNTIME_DIR: '/run/user/1' }, (p) => p.endsWith('pipewire-0'));
  assert.match(pipeOnly.blocker, /pipewire-pulse/);
});

test('Linux proc sampler reads this process', () => {
  if (process.platform !== 'linux') return;
  const s = readProc(process.pid);
  assert.strictEqual(s.available, true);
  assert.ok(s.rssKb > 1000);
  assert.ok(s.hwmKb >= s.rssKb);
});

describe('relay fan-out', { concurrency: 1 }, () => {
  let report;
  before(async () => {
    report = await probeEncoders();
    console.log('BROADCAST_PROBE ' + JSON.stringify({
      ffmpeg: report.ffmpeg,
      error: report.error,
      softwareListed: report.softwareListed,
      hardware: report.hardware,
      leftUnused: report.leftUnused,
    }));
  });

  test('one publisher, loopback only, token required, byte copy to every sink', async () => {
    const dir = tmp();
    const relay = await createRelay({ dir });
    try {
      assert.strictEqual(relay.address, '127.0.0.1');
      assert.strictEqual(relay.mediaAddress, '127.0.0.1');
      const health = await fetch(relay.url + '/health');
      const healthBody = await health.json();
      assert.strictEqual(healthBody.role, 'broadcaster-relay');
      assert.ok(!JSON.stringify(healthBody).includes(relay.token));
      assert.strictEqual((await fetch(relay.url + '/status')).status, 401);
      const denied = await fetch(relay.url + '/session', {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sinks: ['rtmp://example/live/secret'] }),
      });
      assert.strictEqual(denied.status, 400);
      const session = relay.arm({ sinks: ['youtube', 'kick', 'x'] });
      const first = net.connect(session.mediaPort, '127.0.0.1');
      await once(first, 'connect');
      const second = net.connect(session.mediaPort, '127.0.0.1');
      second.on('error', () => {});
      await once(second, 'close');
      first.end(Buffer.from('hello-uplink'));
      await session.done;
      const files = ['kick', 'x', 'youtube'].map((id) => fs.readFileSync(path.join(session.sessionDir, `${id}.ts`)));
      for (const file of files) assert.ok(file.equals(files[0]));
      assert.strictEqual(files[0].toString(), 'hello-uplink');
      assert.strictEqual(relay.snapshot().publisherBytes, Buffer.byteLength('hello-uplink'));
      const snap = JSON.stringify(relay.snapshot());
      assert.ok(!snap.includes(relay.token));
    } finally {
      await relay.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('software H.264 stays off when no hardware encoder is usable, and idle starts nothing', async () => {
    const dir = tmp();
    const relay = await createRelay({ dir });
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.deepStrictEqual(ffmpegKids(), []);
      assert.strictEqual(encoderRunning(), false);
      if (report.hardware.some((h) => h.usable)) {
        const chosen = chooseEncoder(report, { allowSoftware: false });
        assert.strictEqual(chosen.kind, 'hardware');
        return;
      }
      assert.strictEqual(chooseEncoder(report, { allowSoftware: false }), null);
      await assert.rejects(
        () => startBroadcast({ relay, report, source: 'test', sinks: ['kick'], allowSoftware: false, seconds: 1 }),
        (err) => err.code === 'SOFTWARE_ENCODE_OFF',
      );
      assert.deepStrictEqual(ffmpegKids(), []);
    } finally {
      await relay.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('one explicit encode fans out identical H.264 to every local sink', { timeout: 40000 }, async () => {
    const dir = tmp();
    const relay = await createRelay({ dir });
    let handle;
    try {
      const wallStart = Date.now();
      handle = await startBroadcast({
        relay, report, source: 'test', allowSoftware: true, muted: false,
        sinks: SINKS.map((s) => s.id), seconds: 3,
      });
      const cmd = fs.readFileSync(`/proc/${handle.pid}/cmdline`).toString().split('\0').filter(Boolean);
      assert.strictEqual(cmd.filter((a) => a === '-c:v').length, 1);
      assert.strictEqual(cmd.filter((a) => String(a).startsWith('tcp://')).length, 1);
      assert.ok(!cmd.join(' ').includes(relay.token));
      assert.deepStrictEqual(ffmpegKids(), [String(handle.pid)]);
      assert.throws(
        () => previewFrame({ source: 'test', outFile: path.join(dir, 'nope.jpg') }),
        (err) => err.code === 'PREVIEW_WHILE_LIVE',
      );
      const result = await handle.done;
      handle = null;
      const wallMs = Date.now() - wallStart;
      const paths = result.status.sinks.map((s) => s.path);
      assert.strictEqual(paths.length, SINKS.length);
      const buffers = paths.map((p) => fs.readFileSync(p));
      for (const buf of buffers) {
        assert.ok(buf.length > 1000);
        assert.strictEqual(buf[0], 0x47);
        assert.ok(buf.equals(buffers[0]));
        assert.strictEqual(buf.length, result.status.publisherBytes);
      }
      const streams = ffprobe(paths[0]);
      assert.ok(streams.some((s) => s.codec_name === 'h264' && s.codec_type === 'video'));
      assert.ok(streams.some((s) => s.codec_name === 'aac' && s.codec_type === 'audio'));
      assert.strictEqual(streams.filter((s) => s.codec_type === 'video').length, 1);
      const copy = path.join(dir, 'copy.ts');
      const remuxArgs = await remuxCopy({ inFile: paths[0], outFile: copy });
      assert.ok(remuxArgs.includes('copy'));
      assert.ok(!remuxArgs.includes('libx264'));
      const copied = ffprobe(copy);
      assert.deepStrictEqual(copied.map((s) => s.codec_name).sort(), streams.map((s) => s.codec_name).sort());
      assert.strictEqual(result.plan.codec, 'h264');
      assert.ok(result.sample.available);
      assert.ok(result.sample.cpuSeconds > 0);
      assert.ok(result.sample.cpuSeconds < 8);
      assert.ok(result.sample.hwmKb < 300 * 1024);
      assert.deepStrictEqual(ffmpegKids(), []);
      const usage = {
        encoder: result.plan,
        cpuSeconds: result.sample.cpuSeconds,
        hwmKb: result.sample.hwmKb,
        publisherBytes: result.status.publisherBytes,
        sinkCount: paths.length,
        identical: true,
        wallMs,
      };
      console.log('BROADCAST_USAGE ' + JSON.stringify(usage));
      const again = await startBroadcast({
        relay, report, source: 'test', allowSoftware: true, muted: true,
        sinks: ['kick', 'rumble'], seconds: 1,
      });
      const second = await again.done;
      const secondFiles = second.status.sinks.map((s) => fs.readFileSync(s.path));
      assert.ok(secondFiles[0].length > 500 && secondFiles[0].equals(secondFiles[1]));
      assert.ok(!ffprobe(second.status.sinks[0].path).some((s) => s.codec_type === 'audio'));
    } finally {
      if (handle) await handle.stop().catch(() => {});
      await relay.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mute leaves audio out of the single encode', { timeout: 30000 }, async () => {
    const dir = tmp();
    const relay = await createRelay({ dir });
    let handle;
    try {
      handle = await startBroadcast({
        relay, report, source: 'test', allowSoftware: true, muted: true,
        sinks: ['kick', 'twitch'], seconds: 2,
      });
      const cmd = fs.readFileSync(`/proc/${handle.pid}/cmdline`).toString();
      assert.ok(cmd.includes('-an'));
      assert.ok(!cmd.includes('-c:a'));
      assert.strictEqual(ffmpegKids().length, 1);
      const result = await handle.done;
      handle = null;
      const streams = ffprobe(result.status.sinks[0].path);
      assert.ok(streams.some((s) => s.codec_name === 'h264'));
      assert.ok(!streams.some((s) => s.codec_type === 'audio'));
      const a = fs.readFileSync(result.status.sinks[0].path);
      const b = fs.readFileSync(result.status.sinks[1].path);
      assert.ok(a.equals(b));
    } finally {
      if (handle) await handle.stop().catch(() => {});
      await relay.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('screen capture on this machine, or a concrete blocker', { timeout: 30000 }, async () => {
    const plan = resolveSource('screen');
    if (!plan.ok || !plan.runnable) {
      assert.ok(plan.blocker);
      console.log('SCREEN_BLOCKER ' + JSON.stringify({ blocker: plan.blocker }));
      return;
    }
    if (process.platform !== 'linux') {
      console.log('SCREEN_CONFIGURED_NOT_RUN ' + plan.note);
      return;
    }
    const dir = tmp();
    const relay = await createRelay({ dir });
    let handle;
    try {
      handle = await startBroadcast({
        relay, report, source: 'screen', allowSoftware: true, muted: true,
        sinks: ['kick', 'youtube'], seconds: 2,
      });
      assert.strictEqual(ffmpegKids().length, 1);
      const result = await handle.done;
      handle = null;
      const buffers = result.status.sinks.map((s) => fs.readFileSync(s.path));
      assert.ok(buffers[0].length > 500 && buffers[0].equals(buffers[1]));
      const streams = ffprobe(result.status.sinks[0].path);
      assert.ok(streams.some((s) => s.codec_name === 'h264'));
      console.log('SCREEN_OK ' + JSON.stringify({
        encoder: result.plan.id,
        bytes: result.status.publisherBytes,
        cpuSeconds: result.sample.cpuSeconds,
        hwmKb: result.sample.hwmKb,
      }));
    } finally {
      if (handle) await handle.stop().catch(() => {});
      await relay.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('microphone and camera on this machine, or a concrete blocker', () => {
    const mic = resolveSource('microphone');
    const cam = resolveSource('camera');
    if (mic.ok && mic.runnable) console.log('MIC_RUNNABLE ' + mic.note);
    else {
      assert.ok(mic.blocker);
      console.log('MIC_BLOCKER ' + JSON.stringify({ blocker: mic.blocker }));
    }
    if (cam.ok && cam.runnable) console.log('CAMERA_RUNNABLE ' + cam.note);
    else {
      assert.ok(cam.blocker);
      console.log('CAMERA_BLOCKER ' + JSON.stringify({ blocker: cam.blocker }));
    }
  });

  test('preview is one still frame and does not leave an encoder running', async () => {
    const dir = tmp();
    const outFile = path.join(dir, 'frame.jpg');
    try {
      await previewFrame({ source: 'test', outFile });
      const buf = fs.readFileSync(outFile);
      assert.strictEqual(buf[0], 0xff);
      assert.strictEqual(buf[1], 0xd8);
      assert.ok(buf.length > 500);
      assert.deepStrictEqual(ffmpegKids(), []);
      assert.strictEqual(encoderRunning(), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
