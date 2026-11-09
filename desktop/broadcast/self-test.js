'use strict';
// Hardware check. Opens each listed video and audio device, then one short encode.
// Prints nothing by itself. The desktop entry writes the JSON to stdout and main.log.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { discover } = require('./devices');
const { suggestCameraMode, suggestCardMode } = require('./v4l2');
const { readProc, USER_HZ } = require('./proc');
const { probeEncoders, chooseEncoder } = require('./encoders');

function holdersOf(devicePath, root = '/proc', selfPid = process.pid) {
  if (!devicePath) return [];
  let real = devicePath;
  try { real = fs.realpathSync(devicePath); } catch { /* the node may be missing */ }
  const holders = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { return holders; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === selfPid) continue;
    let fds = [];
    try { fds = fs.readdirSync(path.join(root, name, 'fd')); } catch { continue; }
    for (const fd of fds) {
      let link = '';
      try { link = fs.readlinkSync(path.join(root, name, 'fd', fd)); } catch { continue; }
      if (link !== real && link !== devicePath) continue;
      let comm = 'unknown';
      try { comm = fs.readFileSync(path.join(root, name, 'comm'), 'utf8').trim(); } catch { /* keep unknown */ }
      holders.push({ pid, name: comm, device: devicePath });
      break;
    }
  }
  return holders;
}

function runFfmpeg(args, { ffmpegPath = 'ffmpeg', timeoutMs = 30000, onTick } = {}) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const tick = onTick ? setInterval(() => onTick(child), 40) : null;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    const finish = (code) => {
      clearTimeout(timer);
      if (tick) clearInterval(tick);
      resolve({ code, out, err });
    };
    child.on('error', (e) => { err = e.message; finish(-1); });
    child.on('close', (code) => finish(code));
  });
}

function lastNumber(text, key) {
  const matches = String(text || '').match(new RegExp(key + '=(-?\\d+(?:\\.\\d+)?)', 'g'));
  if (!matches) return null;
  const n = Number(matches[matches.length - 1].split('=')[1]);
  return Number.isFinite(n) ? n : null;
}

function parseVolume(text) {
  const mean = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(text || '');
  const peak = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(text || '');
  return {
    rmsDb: mean ? Number(mean[1]) : null,
    peakDb: peak ? Number(peak[1]) : null,
  };
}

function videoArgs(device, mode) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  const card = mode.ffmpegFormat === 'bgr24' || mode.emulated;
  if (!card && mode.ffmpegFormat === 'mjpeg') args.push('-threads', '2', '-flags', 'low_delay');
  args.push('-f', 'v4l2');
  if (card) args.push('-use_libv4l2', '1', '-input_format', 'bgr24', '-timestamps', 'abs');
  else if (mode.ffmpegFormat) args.push('-input_format', mode.ffmpegFormat);
  if (!card && mode.ffmpegFormat === 'mjpeg') args.push('-fflags', '+discardcorrupt+nobuffer', '-err_detect', 'ignore_err', '-use_wallclock_as_timestamps', '1');
  args.push('-framerate', String(mode.fps), '-video_size', `${mode.width}x${mode.height}`, '-i', device.path);
  return args;
}

function steadyFps(samples) {
  if (!samples || samples.length < 2) return null;
  const end = samples[samples.length - 1];
  const start = samples.find((sample) => sample.t >= 1000);
  if (!start || end.t - start.t < 400) return null;
  const dt = (end.t - start.t) / 1000;
  const df = end.frames - start.frames;
  if (df < 0) return null;
  return Math.round((df / dt) * 10) / 10;
}

function cpuPercent(start, end, seconds) {
  if (!start || !end || !start.available || !end.available || !(seconds > 0)) return null;
  return Math.round((((end.cpuTicks - start.cpuTicks) / USER_HZ) / seconds) * 1000) / 10;
}

function ms2109Note(device, mode, steadyFps) {
  const id = String((device && device.usbId) || '').toLowerCase();
  const name = `${device && device.friendly || ''} ${device && device.name || ''}`;
  const chip = id === '534d:2109' || /mirabox|macrosilicon/i.test(name);
  if (!chip || !mode || mode.height !== 1080 || Number(mode.fps) < 50) return '';
  if (steadyFps == null || steadyFps < 20 || steadyFps >= 50) return '';
  return 'card delivers ~30 at 1080p (MS2109 USB2 limit); 720p60 is real 60';
}

function audioFlag(levels) {
  if (levels && levels.peakDb != null && levels.peakDb >= -0.05) return 'clipping/too loud';
  if (levels && levels.rmsDb != null && levels.rmsDb <= -80) return 'no sound detected';
  return '';
}

async function probeVideo(device, mode, opts = {}) {
  const progress = path.join(os.tmpdir(), `ob-self-v-${process.pid}-${Date.now()}.txt`);
  const started = Date.now();
  let firstFrameMs = null;
  let cpuStart = null;
  let cpuEnd = null;
  const samples = [];
  const seconds = opts.videoSeconds || 3;
  const args = [
    ...videoArgs(device, mode),
    '-t', String(seconds),
    '-an', '-progress', progress, '-f', 'null', '-',
  ];
  const result = await runFfmpeg(args, {
    ffmpegPath: opts.ffmpegPath,
    timeoutMs: Math.ceil(seconds * 1000) + 8000,
    onTick: (child) => {
      const t = Date.now() - started;
      if (!cpuStart && child) cpuStart = readProc(child.pid);
      if (child) cpuEnd = readProc(child.pid);
      try {
        const frames = lastNumber(fs.readFileSync(progress, 'utf8'), 'frame');
        if (frames == null) return;
        if (firstFrameMs == null && frames >= 1) firstFrameMs = t;
        samples.push({ t, frames });
      } catch { /* not written yet */ }
    },
  });
  let text = '';
  try { text = fs.readFileSync(progress, 'utf8'); } catch { text = ''; }
  try { fs.rmSync(progress, { force: true }); } catch { /* ignore */ }
  const frames = lastNumber(text, 'frame');
  const elapsed = Math.max(0.001, (Date.now() - started) / 1000);
  const busy = /busy|Device or resource busy/i.test(`${result.err}\n${result.out}`);
  const steady = steadyFps(samples);
  return {
    path: device.path,
    name: device.friendly || device.name || device.path,
    mode: `${mode.width}x${mode.height}@${mode.fps} ${mode.ffmpegFormat || ''}`.trim(),
    width: mode.width,
    height: mode.height,
    frames,
    measuredFps: frames == null ? null : Math.round((frames / elapsed) * 10) / 10,
    steadyFps: steady,
    cpuPercent: cpuPercent(cpuStart, cpuEnd, elapsed),
    firstFrameMs,
    busy,
    note: ms2109Note(device, mode, steady) || (steady == null ? '' : 'steadyFps is decoded frames after the first second.'),
    error: result.code === 0 ? '' : (result.err || result.out || `ffmpeg exited ${result.code}`).trim().slice(0, 400),
  };
}

async function probeAudio(device, opts = {}) {
  const seconds = opts.audioSeconds || 2;
  const args = ['-hide_banner', '-nostdin'];
  if (device.backend === 'pulse') args.push('-f', 'pulse', '-i', device.name);
  else if (device.backend === 'alsa') args.push('-f', 'alsa', '-i', device.name);
  else if (device.backend === 'pipewire' && device.nodeId != null) args.push('-f', 'pipewire', '-i', String(device.nodeId));
  else return { id: device.id, name: device.label || device.name, error: 'This audio device has no open path.' };
  args.push('-t', String(seconds), '-af', 'volumedetect', '-f', 'null', '-');
  const result = await runFfmpeg(args, { ffmpegPath: opts.ffmpegPath, timeoutMs: Math.ceil(seconds * 1000) + 8000 });
  const levels = parseVolume(`${result.out}\n${result.err}`);
  const flag = result.code === 0 ? audioFlag(levels) : '';
  return {
    id: device.id,
    name: device.label || device.name,
    backend: device.backend,
    seconds,
    rmsDb: levels.rmsDb,
    peakDb: levels.peakDb,
    flag,
    hint: flag === 'no sound detected' ? 'Play something on the console, then test again.' : (flag === 'clipping/too loud' ? 'Lower this source. The peak hit 0 dB.' : ''),
    error: result.code === 0 ? '' : (result.err || `ffmpeg exited ${result.code}`).trim().slice(0, 400),
  };
}

async function probeEncode(opts = {}) {
  const seconds = opts.encodeSeconds || 5;
  const file = path.join(os.tmpdir(), `ob-self-enc-${process.pid}.mp4`);
  try { fs.rmSync(file, { force: true }); } catch { /* fresh file */ }
  const report = opts.encoderReport || await probeEncoders({ ffmpegPath: opts.ffmpegPath });
  const hardware = chooseEncoder(report, { allowSoftware: false });
  const software = chooseEncoder(report, { allowSoftware: true });
  const order = [];
  if (hardware) order.push(hardware);
  if (software && (!hardware || software.id !== hardware.id)) order.push(software);
  let used = null;
  let lastError = '';
  for (const plan of order) {
    const progress = path.join(os.tmpdir(), `ob-self-enc-${process.pid}.txt`);
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y', '-nostdin',
      '-f', 'lavfi', '-i', `testsrc=size=1280x720:rate=30`,
      '-t', String(seconds), '-an', '-c:v', plan.id,
      ...(plan.id === 'libx264' ? ['-preset', 'ultrafast'] : []),
      '-progress', progress, file,
    ];
    const result = await runFfmpeg(args, { ffmpegPath: opts.ffmpegPath, timeoutMs: Math.ceil(seconds * 1000) + 15000 });
    let text = '';
    try { text = fs.readFileSync(progress, 'utf8'); } catch { text = ''; }
    try { fs.rmSync(progress, { force: true }); } catch { /* ignore */ }
    if (result.code === 0) {
      const frames = lastNumber(text, 'frame');
      used = {
        encoder: plan.id,
        kind: plan.kind,
        seconds,
        frames,
        measuredFps: frames == null ? null : Math.round((frames / seconds) * 10) / 10,
        bytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
        file,
        error: '',
      };
      break;
    }
    lastError = (result.err || `ffmpeg exited ${result.code}`).trim().slice(0, 400);
  }
  try { fs.rmSync(file, { force: true }); } catch { /* the report keeps the byte count */ }
  return used || { encoder: '', kind: '', seconds, frames: null, measuredFps: null, bytes: 0, error: lastError || 'No H.264 encoder opened.' };
}

async function runSelfTest(opts = {}) {
  const machine = opts.machine || await (opts.discover || discover)();
  const videos = [];
  for (const device of (machine.captureDevices || []).filter((d) => d.selectable && d.role !== 'metadata')) {
    const suggestion = device.role === 'capture-card' ? suggestCardMode(device.modes || []) : suggestCameraMode(device.modes || []);
    const mode = suggestion && suggestion.mode;
    if (!mode) {
      videos.push({
        path: device.path,
        name: device.friendly || device.name,
        error: suggestion.reason || 'No 720p or 1080p mode at 30 or 60 fps.',
        failedMinimum: true,
      });
      continue;
    }
    const holders = (opts.holdersOf || holdersOf)(device.path);
    if (holders.length) {
      videos.push({
        path: device.path,
        name: device.friendly || device.name || device.path,
        mode: `${mode.width}x${mode.height}@${mode.fps}`,
        busy: true,
        holders,
        error: `${holders.map((h) => `${h.name} (pid ${h.pid})`).join(', ')} has ${device.path} open.`,
      });
      continue;
    }
    const probed = opts.probeVideo ? await opts.probeVideo(device, mode) : await probeVideo(device, mode, opts);
    if (probed.busy && !probed.holders) probed.holders = (opts.holdersOf || holdersOf)(device.path);
    videos.push(probed);
  }
  const audios = [];
  for (const device of ((machine.audioDevices && machine.audioDevices.devices) || []).filter((d) => d.selectable && !d.monitor)) {
    audios.push(opts.probeAudio ? await opts.probeAudio(device) : await probeAudio(device, opts));
  }
  const encode = opts.probeEncode ? await opts.probeEncode() : await probeEncode(opts);
  const audioFailed = (row) => {
    if (!row.error) return false;
    if (row.flag) return false;
    if (row.backend === 'alsa' && /busy/i.test(row.error)) {
      const blob = `${row.name} ${row.label || ''}`.toLowerCase();
      return !audios.some((other) => other !== row && other.backend === 'pulse' && !other.error && blob.split(/[^a-z0-9]+/).some((word) => word.length >= 4 && `${other.name} ${other.label || ''}`.toLowerCase().includes(word)));
    }
    return true;
  };
  const failed = videos.some((v) => v.error) || audios.some(audioFailed) || !!encode.error;
  return {
    alpha: opts.alpha || '',
    ok: !failed,
    video: videos,
    audio: audios,
    encode,
  };
}

module.exports = { holdersOf, parseVolume, steadyFps, audioFlag, ms2109Note, runFfmpeg, probeVideo, probeAudio, probeEncode, runSelfTest, videoArgs };
