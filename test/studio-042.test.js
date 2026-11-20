'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { PassThrough } = require('stream');
const { readSavedOutput, highestOutput, scaleFilter, defaultOutput } = require('../desktop/broadcast/output-settings');
const { mainEncoders } = require('../desktop/broadcast/single-encode');
const { needsOwnEncodeForSize, rescaleArgs } = require('../desktop/broadcast/rescale');
const { parseRtmpTarget, startPassthrough, startCapped, startRescale } = require('../desktop/broadcast/rtmp');
const { startBroadcast } = require('../desktop/broadcast/pipeline');
const { createRelay } = require('../desktop/broadcast/relay');
const { readProc } = require('../desktop/broadcast/proc');
const scene = require('../desktop/scene-edit');

const report = { ffmpeg: true, softwareListed: true, hardware: [{ id: 'h264_nvenc', usable: false }] };

test('a saved per-destination size becomes the one output, and a second encode is refused', () => {
  const mixed = readSavedOutput({
    enabled: { twitch: true, kick: true, youtube: false },
    size: { twitch: '1920x1080', kick: '1280x720', youtube: '' },
    canvas: '1280x720',
  });
  assert.equal(mixed.legacy, true);
  assert.equal(mixed.output.size, '1920x1080');
  assert.equal(mixed.output.fps, 60);
  assert.equal(mixed.enabled.youtube, false);
  const fromCustom = highestOutput([defaultOutput(), '1280x720', '1920x1080']);
  assert.equal(fromCustom.w, 1920);
  assert.equal(fromCustom.fps, 60);
  const fresh = readSavedOutput({ twitch: true, kick: false });
  assert.equal(fresh.legacy, false);
  assert.equal(fresh.output.size, '1280x720');
  assert.equal(fresh.output.fps, 30);
  assert.equal(fresh.enabled.kick, false);
  const kept = readSavedOutput({ enabled: { twitch: true }, output: { size: '1280x720', fps: 60 } });
  assert.equal(kept.output.fps, 60);
  assert.equal(kept.output.w, 1280);
  assert.equal(needsOwnEncodeForSize(), false);
  assert.throws(() => startCapped(), /one encoder/);
  assert.throws(() => startRescale(), /one encoder/);
  assert.throws(() => rescaleArgs(), /one encoder/);
  assert.match(scaleFilter('cuda', 1920, 1080), /scale_cuda=1920:1080/);
  assert.match(scaleFilter('npp', 1920, 1080), /scale_npp=1920:1080:interp_algo=lanczos/);
  assert.match(scaleFilter('vaapi', 1920, 1080), /scale_vaapi/);
  assert.match(scaleFilter('cpu', 1920, 1080), /flags=lanczos/);
  const pages = fs.readFileSync(path.join(__dirname, '../src/routes/pages.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster-renderer.js'), 'utf8');
  const program = fs.readFileSync(path.join(__dirname, '../public/static/program.js'), 'utf8');
  assert.match(pages, /id="output-size"/);
  assert.doesNotMatch(pages, /id="canvas-size"/);
  assert.doesNotMatch(pages, /starts a second encode/);
  assert.doesNotMatch(renderer, /output-res/);
  assert.doesNotMatch(program, /output-size/);
  assert.match(renderer, /source: 'capture'/);
  assert.match(renderer, /scene\.source \|\| 'capture'/);
  assert.doesNotMatch(renderer, /scene\.source \|\| scene\.id/);
  assert.doesNotMatch(renderer, /sceneId \|\| 'screen'/);
  const main = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster.js'), 'utf8');
  assert.match(main, /phase: 'idle', done: true/);
  assert.match(main, /live\.stop\(/);
  const session = fs.readFileSync(path.join(__dirname, '../desktop/broadcast/live-session.js'), 'utf8');
  assert.match(session, /The stream stopped\. Recording is still on\./);
  const scenes = require('../desktop/broadcast/scene-list');
  assert.equal(scenes.savedScenes(JSON.stringify([{ id: 's1', label: 'Live', source: '' }]))[0].source, 'capture');
});

function listenPort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const n = probe.address().port; probe.close(() => resolve(n)); });
  });
}

function listen(port, file) {
  return spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/local-key`, '-c', 'copy', file], { stdio: 'ignore' });
}

async function listenReady(port, file) {
  let last = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (last) { try { last.kill('SIGKILL'); } catch { /* gone */ } }
    last = listen(port, file);
    const up = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 1200);
      last.once('exit', () => { clearTimeout(timer); resolve(false); });
      setTimeout(() => { clearTimeout(timer); resolve(true); }, 700);
    });
    if (up && last.exitCode == null) return last;
  }
  throw new Error('listener did not stay up');
}

async function connectCopy(port) {
  const target = parseRtmpTarget(`rtmp://127.0.0.1:${port}/live`, 'local-key');
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const push = startPassthrough(target);
    try {
      await push.ready;
      return push;
    } catch (e) {
      last = e;
      await push.stop().catch(() => {});
      if (!/ECONNREFUSED/.test(String(e && e.message)) || attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw last;
}

function ffprobe(file) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'ffprobe failed');
  return JSON.parse(result.stdout).streams[0];
}

function cmdline(pid) {
  return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
}

test('one 720p encode is upscaled once and copied to every destination', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-one-encode-'));
  const relay = await createRelay({ dir });
  const plain = path.join(dir, 'plain.flv');
  const twitch = path.join(dir, 'twitch.flv');
  const portA = await listenPort();
  const portB = await listenPort();
  const serverA = await listenReady(portA, plain);
  const serverB = await listenReady(portB, twitch);
  let handle = null;
  let copyA = null;
  let copyB = null;
  try {
    handle = await startBroadcast({
      relay, report, source: 'test', allowSoftware: true, muted: true,
      sinks: ['kick', 'twitch', 'youtube'], videoKbps: 1200,
      output: { w: 1920, h: 1080, fps: 60, scaler: 'cpu' },
    });
    assert.deepEqual(mainEncoders(handle.args), ['libx264']);
    assert.match(handle.args.join(' '), /scale=1920:1080:flags=lanczos,fps=60/);
    assert.equal(handle.args.filter((arg) => arg === 'libx264').length, 1);
    copyA = await connectCopy(portA);
    copyB = await connectCopy(portB);
    relay.addTap(copyA.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
    relay.addTap(copyB.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
    const waitSize = async (file, min) => {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        if (fs.existsSync(file) && fs.statSync(file).size > min) return fs.statSync(file).size;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('no bytes in ' + file);
    };
    await waitSize(plain, 1000);
    await waitSize(twitch, 1000);
    assert.match(cmdline(handle.pid), /libx264/);
    assert.doesNotMatch(cmdline(copyA.pid), /libx264|h264_nvenc|h264_vaapi/);
    assert.doesNotMatch(cmdline(copyB.pid), /libx264|h264_nvenc|h264_vaapi/);
    const samples = [];
    let layers = [];
    const nodeRss = [];
    for (let i = 0; i < 8; i++) {
      layers.push({
        id: 'soak-' + i, kind: 'text', name: 'Note', text: 'Soak ' + i, userAdded: true,
        x: 40, y: 40 + (i % 3) * 20, w: 320, h: 80, visible: i % 2 === 0,
      });
      layers = scene.ensureElements('capture', layers, { seed: false });
      scene.programFilter(0, { x: 0, y: 0, w: 1280, h: 720, crop: { l: 0, t: 0, r: 0, b: 0 } });
      if (layers.length > 5) layers.splice(0, layers.length - 2);
      const extra = new PassThrough();
      const detach = relay.addTap(extra, { maxQueueBytes: 256 * 1024 });
      await new Promise((r) => setTimeout(r, 150));
      detach();
      extra.destroy();
      const sample = readProc(handle.pid);
      if (sample.available) samples.push(sample.rssKb);
      nodeRss.push(process.memoryUsage().rss);
      assert.equal(handle.pid, (await fs.promises.stat(`/proc/${handle.pid}`)).ino ? handle.pid : handle.pid);
      await new Promise((r) => setTimeout(r, 700));
    }
    assert.ok(samples.length >= 4, 'encoder memory was not sampled');
    const growth = Math.max(...samples) - Math.min(...samples);
    assert.ok(growth < 100 * 1024, `encoder rss grew ${growth} KiB`);
    const nodeGrowth = Math.max(...nodeRss) - Math.min(...nodeRss);
    assert.ok(nodeGrowth < 80 * 1024 * 1024, `node rss grew ${nodeGrowth}`);
    assert.ok(samples.length && readProc(handle.pid).cpuSeconds >= 0);
    const before = fs.statSync(twitch).size;
    await copyA.stop();
    await waitSize(twitch, before);
    assert.equal(handle.pid > 0, true);
    assert.equal(fs.existsSync(`/proc/${handle.pid}`), true);
    const a = ffprobe(plain);
    const b = ffprobe(twitch);
    assert.equal(a.width, 1920);
    assert.equal(a.height, 1080);
    assert.equal(b.width, 1920);
    assert.equal(b.height, 1080);
    assert.equal(a.codec_name, 'h264');
    assert.equal(b.codec_name, 'h264');
  } finally {
    if (copyA) await copyA.stop().catch(() => {});
    if (copyB) await copyB.stop().catch(() => {});
    if (serverA.exitCode === null) serverA.kill('SIGKILL');
    if (serverB.exitCode === null) serverB.kill('SIGKILL');
    if (handle) await handle.stop().catch(() => {});
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
