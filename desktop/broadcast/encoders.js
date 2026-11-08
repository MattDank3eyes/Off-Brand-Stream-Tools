'use strict';
// One H.264 video encoder for the whole send.
// Hardware encoders are probed and used when they actually open.
// Software libx264 is never selected unless the caller passes allowSoftware.
// HEVC, AV1, and the slow software encoders are listed so we can show them, then left unused:
// a second codec would mean a second encode or a server transcode, which is a later phase.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const HARDWARE = [
  { id: 'h264_videotoolbox', platforms: ['darwin'] },
  { id: 'h264_nvenc', platforms: ['linux', 'win32'] },
  { id: 'h264_qsv', platforms: ['linux', 'win32'] },
  { id: 'h264_amf', platforms: ['win32'] },
  { id: 'h264_mf', platforms: ['win32'] },
  { id: 'h264_vaapi', platforms: ['linux'], needsDri: true },
  { id: 'h264_v4l2m2m', platforms: ['linux'] },
];

// Present on many ffmpeg builds. Never chosen for this send.
const LEAVE_UNUSED = [
  'hevc_videotoolbox', 'hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'hevc_vaapi', 'hevc_v4l2m2m', 'libx265',
  'av1_nvenc', 'av1_qsv', 'av1_vaapi', 'av1_amf', 'libaom-av1', 'librav1e', 'libsvtav1', 'libvpx', 'libvpx-vp9',
];

const SOFTWARE_ID = 'libx264';

function parseEncoderList(text) {
  const names = new Set();
  for (const line of String(text).split('\n')) {
    const m = /^\s*[VAS.][A-Z.]{5}\s+(\S+)/.exec(line);
    if (m) names.add(m[1]);
  }
  return names;
}

function driDevice() {
  try {
    const name = fs.readdirSync('/dev/dri').find((n) => n.startsWith('renderD'));
    return name ? path.join('/dev/dri', name) : null;
  } catch {
    return null;
  }
}

function run(ffmpeg, args, timeoutMs) {
  return new Promise((resolve) => {
    let err = '';
    let settled = false;
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, err: err.slice(-600) });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, timeoutMs);
    child.stderr.on('data', (d) => { err = (err + d.toString()).slice(-2000); });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

function probeArgs(id, device) {
  const src = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'nullsrc=s=160x120:r=10', '-t', '0.2'];
  if (id === 'h264_vaapi') {
    return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-vaapi_device', device, '-f', 'lavfi', '-i', 'nullsrc=s=160x120:r=10', '-t', '0.2', '-vf', 'format=nv12,hwupload', '-c:v', id, '-f', 'null', '-'];
  }
  return [...src, '-c:v', id, '-f', 'null', '-'];
}

async function probeEncoders({ ffmpeg = 'ffmpeg', platform = process.platform, timeoutMs = 4000 } = {}) {
  const table = await captureStdout(ffmpeg, ['-hide_banner', '-encoders'], timeoutMs);
  const names = parseEncoderList(table.out);
  if (!names.size) {
    return { ffmpeg: false, hardware: [], softwareListed: false, leftUnused: [], error: 'ffmpeg is not on PATH' };
  }
  const hardware = [];
  for (const hw of HARDWARE) {
    if (!hw.platforms.includes(platform)) continue;
    if (!names.has(hw.id)) {
      hardware.push({ id: hw.id, usable: false, reason: 'not in this ffmpeg build' });
      continue;
    }
    if (hw.needsDri) {
      const device = driDevice();
      if (!device) {
        hardware.push({ id: hw.id, usable: false, reason: 'no /dev/dri render node' });
        continue;
      }
      const tried = await run(ffmpeg, probeArgs(hw.id, device), timeoutMs);
      hardware.push({ id: hw.id, usable: tried.code === 0, reason: tried.code === 0 ? '' : compact(tried.err), device });
      continue;
    }
    const tried = await run(ffmpeg, probeArgs(hw.id), timeoutMs);
    hardware.push({ id: hw.id, usable: tried.code === 0, reason: tried.code === 0 ? '' : compact(tried.err) });
  }
  return {
    ffmpeg: true,
    hardware,
    softwareListed: names.has(SOFTWARE_ID),
    leftUnused: LEAVE_UNUSED.filter((id) => names.has(id)),
    error: '',
  };
}

function captureStdout(ffmpeg, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out });
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null); }, timeoutMs);
    child.stdout.on('data', (d) => { out = (out + d.toString()).slice(-20000); });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

function compact(err) {
  const lines = String(err || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const useful = lines.find((l) => !/Nothing was written|Error while filtering|maybe incorrect parameters|Failed to inject/.test(l));
  return (useful || lines[0] || 'encoder did not open').replace(/^\[[^\]]+\]\s*/, '').slice(0, 160);
}

function planFor(id, device) {
  if (id === SOFTWARE_ID) {
    return {
      id,
      kind: 'software',
      codec: 'h264',
      label: 'H.264 software (libx264, ultrafast). CPU fallback, turned on for this send.',
      preInput: [],
      output: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-b:v', '400k', '-maxrate', '400k', '-bufsize', '800k', '-g', '30'],
    };
  }
  if (id === 'h264_vaapi') {
    return {
      id,
      kind: 'hardware',
      codec: 'h264',
      label: 'H.264 hardware (h264_vaapi).',
      preInput: ['-vaapi_device', device],
      output: ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-b:v', '400k'],
    };
  }
  if (id === 'h264_nvenc') {
    return {
      id, kind: 'hardware', codec: 'h264', label: 'H.264 hardware (h264_nvenc).',
      preInput: [],
      output: ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-b:v', '400k', '-pix_fmt', 'yuv420p'],
    };
  }
  return {
    id, kind: 'hardware', codec: 'h264', label: `H.264 hardware (${id}).`,
    preInput: [],
    output: ['-c:v', id, '-b:v', '400k'],
  };
}

function chooseEncoder(report, { allowSoftware = false } = {}) {
  if (report && Array.isArray(report.hardware)) {
    for (const hw of report.hardware) {
      if (hw.usable) return planFor(hw.id, hw.device);
    }
  }
  if (allowSoftware && report && report.softwareListed) return planFor(SOFTWARE_ID);
  return null;
}

module.exports = {
  HARDWARE, LEAVE_UNUSED, SOFTWARE_ID, parseEncoderList, probeEncoders, chooseEncoder, planFor,
};
