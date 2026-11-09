'use strict';
// Live device discovery. Parsers for Windows and macOS lists are covered by fixtures.
// Those lists are spawned only on that operating system.
const fs = require('fs');
const { LADDER } = require('./ladder');
const { exec, probeWayland, sessionEnv } = require('./portal');
const { parseXwininfoTree } = require('./desktop-grab');
const { enumerateCaptureDevices, presentVideoNodes, resolveBin } = require('./v4l2');
const { probeMjpegDecode } = require('./mjpeg-decode');
const { listAudioDevices } = require('./audio-devices');
const { describeGpu } = require('./gpu');

function parseXrandr(text) {
  const screens = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\S+)\s+connected(?:\s+primary)?\s+(\d+)x(\d+)\+(\d+)\+(\d+)/.exec(line.trim());
    if (m) screens.push({ name: m[1], width: Number(m[2]), height: Number(m[3]), x: Number(m[4]), y: Number(m[5]) });
  }
  return screens;
}

function parseDshow(text) {
  let kind = null;
  const video = [];
  const audio = [];
  for (const line of String(text || '').split('\n')) {
    if (/DirectShow video devices/i.test(line)) { kind = 'video'; continue; }
    if (/DirectShow audio devices/i.test(line)) { kind = 'audio'; continue; }
    if (/Alternative name/i.test(line)) continue;
    const m = /"([^"]+)"/.exec(line);
    if (!m || !kind) continue;
    (kind === 'video' ? video : audio).push(m[1]);
  }
  return { video, audio };
}

function parseAvfoundation(text) {
  let kind = null;
  const video = [];
  const audio = [];
  for (const line of String(text || '').split('\n')) {
    if (/AVFoundation video devices/i.test(line)) { kind = 'video'; continue; }
    if (/AVFoundation audio devices/i.test(line)) { kind = 'audio'; continue; }
    const m = /\[(\d+)\]\s+(.+?)\s*$/.exec(line);
    if (!m || !kind) continue;
    const item = { index: Number(m[1]), name: m[2].trim() };
    (kind === 'video' ? video : audio).push(item);
  }
  return { video, audio };
}

function grabSize(screen) {
  return {
    width: Math.min(LADDER.width, screen.width),
    height: Math.min(LADDER.height, screen.height),
  };
}

function x11GrabArgs(display, screen) {
  const size = grabSize(screen);
  return {
    size,
    video: [
      '-f', 'x11grab', '-draw_mouse', '0',
      '-video_size', `${size.width}x${size.height}`,
      '-framerate', String(LADDER.fps),
      '-i', `${display}+${screen.x},${screen.y}`,
    ],
  };
}

function gdigrabArgs() {
  return [
    '-f', 'gdigrab', '-framerate', String(LADDER.fps),
    '-offset_x', '0', '-offset_y', '0',
    '-video_size', `${LADDER.width}x${LADDER.height}`,
    '-i', 'desktop',
  ];
}

function dshowArgs(name, kind) {
  const prefix = kind === 'audio' ? 'audio=' : 'video=';
  return ['-f', 'dshow', '-framerate', String(LADDER.fps), '-i', prefix + name];
}

function avfoundationArgs(videoIndex, audioIndex) {
  const video = videoIndex == null ? 'none' : String(videoIndex);
  const audio = audioIndex == null ? 'none' : String(audioIndex);
  return ['-f', 'avfoundation', '-framerate', String(LADDER.fps), '-i', `${video}:${audio}`];
}

function ffmpegBin(env = process.env) {
  return resolveBin(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg', env);
}

function parseDeviceNames(text) {
  const names = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*[DE. ][DE. ]\s+(\S+)/.exec(line);
    if (m) names.push(m[1].split(',')[0]);
  }
  return names;
}

async function inspectFfmpeg({ env = process.env, run = exec } = {}) {
  const bin = ffmpegBin(env);
  let version = '';
  let devices = [];
  let devicesText = '';
  try {
    const ver = await run(bin, ['-hide_banner', '-version'], env, 8000);
    version = ((ver.out || '').match(/ffmpeg version (\S+)/) || [])[1] || '';
    const dev = await run(bin, ['-hide_banner', '-devices'], env, 8000);
    devicesText = dev.out || '';
    devices = parseDeviceNames(devicesText);
  } catch (e) {
    return { path: bin, version: '', devices: [], pipewire: false, error: e.message, devicesText: '' };
  }
  return { path: bin, version, devices, pipewire: devices.includes('pipewire'), error: version ? '' : 'ffmpeg did not report a version', devicesText };
}

function listCameras(exists = fs.existsSync) {
  const found = [];
  for (let i = 0; i < 8; i++) {
    const dev = `/dev/video${i}`;
    if (exists(dev)) found.push(dev);
  }
  return found;
}

function micStatus(env = process.env, exists = fs.existsSync) {
  const uid = env.BROADCASTER_UID || (typeof process.getuid === 'function' ? String(process.getuid()) : '');
  const runtime = env.XDG_RUNTIME_DIR || (uid ? `/run/user/${uid}` : '');
  const pulse = runtime ? `${runtime}/pulse/native` : '';
  const pipewire = runtime ? `${runtime}/pipewire-0` : '';
  return {
    pulse: !!(pulse && exists(pulse)),
    pipewire: !!(pipewire && exists(pipewire)),
    pulsePath: pulse,
    pipewirePath: pipewire,
  };
}

async function discover({ platform = process.platform, env = process.env, exists = fs.existsSync, run = exec, probeFormats = true } = {}) {
  env = sessionEnv(env);
  const ffmpeg = await inspectFfmpeg({ env, run });
  const wayland = platform === 'linux'
    ? await probeWayland({ env, exec: run, ffmpegHasPipewire: ffmpeg.pipewire })
    : { ok: false, executed: false, blocker: 'The Wayland portal check runs on Linux.' };
  let screens = [];
  let screensError = '';
  let x11Windows = [];
  if (platform === 'linux' && env.DISPLAY) {
    try {
      const xr = await run('xrandr', ['--current'], env, 4000);
      screens = parseXrandr(xr.out || '');
      if (!screens.length) screensError = (xr.err || xr.out || 'xrandr listed no connected output').trim().slice(0, 240);
    } catch (e) {
      screensError = e.code === 'ENOENT' ? 'xrandr is not installed.' : e.message;
    }
    if (env.DISPLAY) {
      try {
        const tree = await run('xwininfo', ['-root', '-tree'], env, 4000);
        x11Windows = parseXwininfoTree(`${tree.out || ''}\n${tree.err || ''}`);
      } catch (e) {
        if (e.code !== 'ENOENT') screensError = screensError || `Window list failed (${e.message}).`;
      }
    }
  }
  let windows = { executed: false, video: [], audio: [] };
  let mac = { executed: false, video: [], audio: [] };
  if (platform === 'win32') {
    try {
      const listed = await run(ffmpeg.path || 'ffmpeg', ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], env, 8000);
      windows = { executed: true, ...parseDshow(`${listed.out}\n${listed.err}`) };
    } catch (e) {
      windows = { executed: true, video: [], audio: [], error: e.message };
    }
  }
  if (platform === 'darwin') {
    try {
      const listed = await run(ffmpeg.path || 'ffmpeg', ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], env, 8000);
      mac = { executed: true, ...parseAvfoundation(`${listed.out}\n${listed.err}`) };
    } catch (e) {
      mac = { executed: true, video: [], audio: [], error: e.message };
    }
  }
  let captureDevices = [];
  let videoNotes = [];
  let mjpegDecode = null;
  let audioDevices = { devices: [], notes: [], selected: null };
  let gpu = null;
  if (platform === 'linux') {
    if (probeFormats) {
      const listed = await enumerateCaptureDevices({ run, ffmpeg: ffmpeg.path || 'ffmpeg', env });
      captureDevices = listed.devices;
      videoNotes = listed.notes;
    } else {
      videoNotes = ['Formats were not probed while an encode might be using the device.'];
    }
    audioDevices = await listAudioDevices({ run, env, ffmpegHasPipewire: ffmpeg.pipewire });
    const presented = presentVideoNodes(captureDevices, audioDevices.devices || []);
    captureDevices = presented.devices;
    videoNotes = videoNotes.concat(presented.notes);
    gpu = await describeGpu({ platform, env, run, exists });
    mjpegDecode = await probeMjpegDecode({ run, ffmpeg: ffmpeg.path || 'ffmpeg', env, exists });
  }
  return {
    ffmpeg,
    wayland,
    screens,
    screensError,
    x11Windows,
    cameras: platform === 'linux' ? listCameras(exists) : [],
    captureDevices,
    videoNotes,
    audioDevices,
    gpu,
    mjpegDecode,
    mic: platform === 'linux' ? micStatus(env, exists) : null,
    windows,
    mac,
    ladder: `${LADDER.width}x${LADDER.height}@${LADDER.fps}`,
  };
}

module.exports = {
  parseXrandr, parseDshow, parseAvfoundation, grabSize, x11GrabArgs, gdigrabArgs, dshowArgs, avfoundationArgs,
  parseDeviceNames, inspectFfmpeg, listCameras, micStatus, discover,
};
