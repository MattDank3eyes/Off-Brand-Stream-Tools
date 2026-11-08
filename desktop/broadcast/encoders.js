'use strict';
// One H.264 video encoder for the whole send.
// Hardware encoders are probed and used when they actually open.
// Software libx264 is never selected unless the caller passes allowSoftware.
// HEVC, AV1, and the slow software encoders are listed so we can show them, then left unused:
// a second codec would mean a second encode or a server transcode, which is a later phase.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { LADDER } = require('./ladder');

const HARDWARE = [
  { id: 'h264_videotoolbox', platforms: ['darwin'], vendor: 'Apple' },
  { id: 'h264_nvenc', platforms: ['linux', 'win32'], vendor: 'NVIDIA' },
  { id: 'h264_qsv', platforms: ['linux', 'win32'], vendor: 'Intel' },
  { id: 'h264_amf', platforms: ['linux', 'win32'], vendor: 'AMD' },
  { id: 'h264_mf', platforms: ['win32'], vendor: 'Windows Media Foundation' },
  { id: 'h264_vaapi', platforms: ['linux'], vendor: 'Intel or AMD', needsDri: true },
  { id: 'h264_v4l2m2m', platforms: ['linux'], vendor: 'V4L2' },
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
  const src = `${LADDER.width}x${LADDER.height}`;
  const head = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  const input = ['-f', 'lavfi', '-i', `nullsrc=s=${src}:r=${LADDER.fps}`, '-t', '0.15'];
  if (id === 'h264_vaapi') {
    return [...head, '-vaapi_device', device, ...input, '-vf', 'format=nv12,hwupload', '-c:v', id, '-b:v', LADDER.videoBitrate, '-f', 'null', '-'];
  }
  return [...head, ...input, '-c:v', id, '-b:v', LADDER.videoBitrate, '-f', 'null', '-'];
}

function advice(id, reason, probed) {
  if (!probed) {
    if (id === 'h264_videotoolbox') return 'Not opened here. On macOS the app opens h264_videotoolbox for 0.15 s at 1280x720. Run that on an Intel Mac and again on an Apple Silicon Mac.';
    if (id === 'h264_amf') return 'Not opened here. AMD on Windows is h264_amf. AMD on Linux is h264_vaapi when /dev/dri exists.';
    if (id === 'h264_mf') return 'Not opened here. Windows Media Foundation is probed by a 0.15 s open on Windows.';
    return 'Not opened on this operating system.';
  }
  if (/not in this ffmpeg build/.test(reason)) {
    if (id === 'h264_amf') return 'This ffmpeg has no h264_amf. On Linux, AMD H.264 goes through VAAPI (h264_vaapi), not AMF.';
    return 'This ffmpeg was built without that encoder.';
  }
  if (/libcuda|CUDA/i.test(reason)) return 'NVIDIA NVENC is listed, and libcuda.so.1 did not load. Install the NVIDIA driver, then probe again.';
  if (/MFX|qsv/i.test(reason)) return 'Intel Quick Sync did not open a session. It needs an Intel GPU and, on Linux, a /dev/dri node.';
  if (/render node|\/dev\/dri/i.test(reason)) return 'VAAPI did not open. Intel and AMD on Linux need a /dev/dri render node. None was found.';
  if (/valid device/i.test(reason)) return 'No V4L2 encoder device was found. This is not the NVIDIA, Intel, or AMD path.';
  return reason;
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
    const row = { id: hw.id, vendor: hw.vendor, probed: true, usable: false, reason: '', advice: '' };
    if (!names.has(hw.id)) {
      row.reason = 'not in this ffmpeg build';
      row.advice = advice(hw.id, row.reason, true);
      hardware.push(row);
      continue;
    }
    if (hw.needsDri) {
      const device = driDevice();
      if (!device) {
        row.reason = 'no /dev/dri render node';
        row.advice = advice(hw.id, row.reason, true);
        hardware.push(row);
        continue;
      }
      const tried = await run(ffmpeg, probeArgs(hw.id, device), timeoutMs);
      row.usable = tried.code === 0;
      row.reason = tried.code === 0 ? '' : compact(tried.err);
      row.advice = row.usable ? '' : advice(hw.id, row.reason, true);
      row.device = device;
      hardware.push(row);
      continue;
    }
    const tried = await run(ffmpeg, probeArgs(hw.id), timeoutMs);
    row.usable = tried.code === 0;
    row.reason = tried.code === 0 ? '' : compact(tried.err);
    row.advice = row.usable ? '' : advice(hw.id, row.reason, true);
    hardware.push(row);
  }
  for (const hw of HARDWARE) {
    if (hw.platforms.includes(platform)) continue;
    hardware.push({
      id: hw.id, vendor: hw.vendor, probed: false, usable: false,
      reason: 'not probed on this operating system',
      advice: advice(hw.id, '', false),
    });
  }
  return {
    ffmpeg: true,
    hardware,
    softwareListed: names.has(SOFTWARE_ID),
    leftUnused: LEAVE_UNUSED.filter((id) => names.has(id)),
    ladder: `${LADDER.width}x${LADDER.height}@${LADDER.fps}`,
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
      output: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'high', '-level', '4.1', '-bf', '0', '-refs', '1', '-pix_fmt', 'yuv420p', '-b:v', LADDER.videoBitrate, '-maxrate', LADDER.videoBitrate, '-bufsize', '5000k', '-g', String(LADDER.fps * 2)],
    };
  }
  if (id === 'h264_vaapi') {
    return {
      id,
      kind: 'hardware',
      codec: 'h264',
      label: 'H.264 hardware (h264_vaapi).',
      preInput: ['-vaapi_device', device],
      output: ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-b:v', LADDER.videoBitrate],
    };
  }
  if (id === 'h264_nvenc') {
    return {
      id, kind: 'hardware', codec: 'h264', label: 'H.264 hardware (h264_nvenc).',
      preInput: [],
      output: ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-b:v', LADDER.videoBitrate, '-pix_fmt', 'yuv420p'],
    };
  }
  return {
    id, kind: 'hardware', codec: 'h264', label: `H.264 hardware (${id}).`,
    preInput: [],
    output: ['-c:v', id, '-b:v', LADDER.videoBitrate],
  };
}

function chooseEncoder(report, { allowSoftware = false } = {}) {
  if (report && Array.isArray(report.hardware)) {
    for (const hw of report.hardware) {
      if (hw.usable && hw.probed !== false) return planFor(hw.id, hw.device);
    }
  }
  if (allowSoftware && report && report.softwareListed) return planFor(SOFTWARE_ID);
  return null;
}

module.exports = {
  HARDWARE, LEAVE_UNUSED, SOFTWARE_ID, parseEncoderList, probeEncoders, chooseEncoder, planFor, advice,
};
