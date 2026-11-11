'use strict';
// V4L2 listing for a USB capture card. Names come from sysfs and do not open the device.
// Formats come from v4l2-ctl or ffmpeg -list_formats, which open the node briefly and exit.
// Nothing here assumes UVC, a Mirabox model, or a fixed size. This machine has no capture card.
const fs = require('fs');
const { exec } = require('./portal');

const FFMPEG_FORMAT = {
  YUYV: 'yuyv422',
  YUY2: 'yuyv422',
  UYVY: 'uyvy422',
  NV12: 'nv12',
  NV21: 'nv21',
  YU12: 'yuv420p',
  I420: 'yuv420p',
  MJPG: 'mjpeg',
  JPEG: 'mjpeg',
  H264: 'h264',
  RGB3: 'rgb24',
  BGR3: 'bgr24',
  GREY: 'gray',
};

function ffmpegFormatFor(fourcc) {
  const key = String(fourcc || '').trim().toUpperCase();
  return FFMPEG_FORMAT[key] || '';
}

function listVideoNodes({ readdirSync = fs.readdirSync, readFileSync = fs.readFileSync } = {}) {
  let names = [];
  try { names = readdirSync('/sys/class/video4linux'); } catch { return []; }
  const nodes = [];
  for (const node of names) {
    if (!/^video\d+$/.test(node)) continue;
    let name = '';
    try { name = String(readFileSync(`/sys/class/video4linux/${node}/name`, 'utf8')).trim(); } catch { name = ''; }
    nodes.push({ path: `/dev/${node}`, name: name || node, node });
  }
  nodes.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return nodes;
}

function modeId(mode) {
  if (mode.stepwise) return `${mode.fourcc || mode.ffmpegFormat || 'fmt'}-step-${mode.minWidth}x${mode.minHeight}-${mode.maxWidth}x${mode.maxHeight}`;
  return `${mode.fourcc || mode.ffmpegFormat || 'fmt'}-${mode.width}x${mode.height}@${mode.fps || 'na'}`;
}

function modeLabel(mode) {
  const fmt = [mode.fourcc, mode.ffmpegFormat].filter(Boolean).join(' ');
  if (mode.stepwise) return `${fmt} stepwise ${mode.minWidth}x${mode.minHeight} to ${mode.maxWidth}x${mode.maxHeight}. No single frame rate was listed.`;
  const rate = mode.fps ? `${mode.fps} fps` : 'frame rate was not listed';
  return `${fmt} ${mode.width}x${mode.height} ${rate}`.trim();
}

function parseFfmpegListFormats(text) {
  const modes = [];
  for (const line of String(text || '').split('\n')) {
    const m = /:\s+([a-z0-9]+)\s+:\s+([^:]+):\s+(.+)$/i.exec(line);
    if (!m) continue;
    const ffmpegFormat = m[1];
    const sizes = m[3].match(/\d+x\d+/g) || [];
    if (!sizes.length) {
      modes.push(finish({ fourcc: '', ffmpegFormat, stepwise: false, width: 0, height: 0, fps: 0, listedSize: false }));
      continue;
    }
    for (const size of sizes) {
      const [w, h] = size.split('x').map(Number);
      modes.push(finish({ fourcc: '', ffmpegFormat, stepwise: false, width: w, height: h, fps: 0 }));
    }
  }
  return modes;
}

function parseV4l2CtlFormats(text) {
  const modes = [];
  let fourcc = '';
  let ffmpegFormat = '';
  let current = null;
  const pushSize = () => { if (current) modes.push(finish(current)); current = null; };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const fmt = /^\[[0-9]+\]:\s+'([A-Za-z0-9]+)'/.exec(line);
    if (fmt) {
      pushSize();
      fourcc = fmt[1].toUpperCase();
      ffmpegFormat = ffmpegFormatFor(fourcc);
      continue;
    }
    const discrete = /^Size:\s+Discrete\s+(\d+)x(\d+)/i.exec(line);
    if (discrete) {
      pushSize();
      current = { fourcc, ffmpegFormat, stepwise: false, width: Number(discrete[1]), height: Number(discrete[2]), fps: 0 };
      continue;
    }
    const step = /^Size:\s+Stepwise\s+(\d+)x(\d+)\s+-\s+(\d+)x(\d+)/i.exec(line);
    if (step) {
      pushSize();
      current = {
        fourcc, ffmpegFormat, stepwise: true,
        minWidth: Number(step[1]), minHeight: Number(step[2]), maxWidth: Number(step[3]), maxHeight: Number(step[4]),
        width: 0, height: 0, fps: 0,
      };
      continue;
    }
    const fps = /^Interval:\s+Discrete\s+[0-9.]+s\s+\(([0-9.]+)\s*fps\)/i.exec(line);
    if (fps && current && !current.stepwise) {
      const rate = roundFps(fps[1]);
      if (!current.fps) current.fps = rate;
      else modes.push(finish({ ...current, fps: rate }));
    }
  }
  pushSize();
  return modes;
}

function finish(mode) {
  const row = { ...mode, fps: mode.fps ? roundFps(mode.fps) : 0 };
  row.id = modeId(row);
  row.label = modeLabel(row);
  return row;
}

function roundFps(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.round(v * 1000) / 1000;
}

function fpsClose(listed, wanted) {
  const a = Number(listed);
  const b = Number(wanted);
  if (!a || !b) return false;
  return Math.abs(a - b) < (b >= 50 ? 0.03 : 0.011) && Math.abs(a - b) < 0.03 && (Math.abs(b - 60) < 0.011 ? Math.abs(a - 60) < 0.011 : true) && (Math.abs(b - 59.94) < 0.02 && Math.abs(b - 60) >= 0.011 ? Math.abs(a - 59.94) < 0.02 && Math.abs(a - 60) >= 0.011 : true);
}

function discreteModes(modes) {
  return (modes || []).filter((m) => m && !m.stepwise && m.width && m.height && m.fps);
}

function prefer1080p60(modes) {
  const rows = discreteModes(modes).filter((m) => m.width === 1920 && m.height === 1080 && (Math.abs(m.fps - 60) < 0.011 || Math.abs(m.fps - 59.94) < 0.02));
  if (!rows.length) {
    return { mode: null, reason: 'This device did not list 1920x1080 at 60 or 59.94 fps. Nothing is being called 1080p60.' };
  }
  const rank = (m) => (Math.abs(m.fps - 60) < 0.011 ? 2 : 1) + (m.ffmpegFormat === 'mjpeg' ? 0.5 : 0);
  rows.sort((a, b) => rank(b) - rank(a));
  const mode = rows[0];
  const uncompressed = rows.some((m) => m.ffmpegFormat && m.ffmpegFormat !== 'mjpeg');
  const reason = mode.ffmpegFormat === 'mjpeg' && uncompressed
    ? '1920x1080 at the listed high rate is suggested as MJPEG because an uncompressed mode at that rate was also listed and uses more USB bandwidth. This was not measured on a Mirabox.'
    : `Suggested from the device list: ${mode.label}. This is not a promise the USB link will hold it.`;
  return { mode, reason };
}

function selectListedMode(modes, request) {
  const want = request || {};
  const matches = discreteModes(modes).filter((m) => m.width === Number(want.width) && m.height === Number(want.height) && fpsClose(m.fps, want.fps) && (!want.ffmpegFormat || m.ffmpegFormat === want.ffmpegFormat));
  if (matches.length) return { ok: true, mode: matches[0] };
  const alternatives = discreteModes(modes).map((m) => m.label);
  return {
    ok: false,
    alternatives,
    blocker: `This device did not list ${want.width || '?'}x${want.height || '?'} at ${want.fps || '?'} fps. Listed discrete modes: ${alternatives.join('; ') || 'none'}.`,
  };
}

function captureCardPlan({ device, mode, audio } = {}) {
  const devPath = device && device.path;
  if (!devPath || !/^\/dev\/video[0-9]+$/.test(devPath)) {
    return { ok: false, executed: false, runnable: false, blocker: 'Select a capture device. No video device is opened until you do.' };
  }
  if (!mode || mode.stepwise || !mode.width || !mode.height || !mode.fps) {
    return { ok: false, executed: false, runnable: false, blocker: 'Select a discrete mode the device listed, including its frame rate. This build does not invent 1080p60 or duplicate frames up to 60.' };
  }
  const video = ['-f', 'v4l2'];
  if (mode.ffmpegFormat) video.push('-input_format', mode.ffmpegFormat);
  video.push('-framerate', String(mode.fps), '-video_size', `${mode.width}x${mode.height}`, '-i', devPath);
  let audioArgs = null;
  if (audio) {
    if (audio.backend === 'pulse' && audio.name && !/[\r\n]/.test(audio.name)) audioArgs = ['-f', 'pulse', '-i', audio.name];
    else if (audio.backend === 'alsa' && audio.name && !/[\r\n]/.test(audio.name)) audioArgs = ['-f', 'alsa', '-i', audio.name];
    else if (audio.backend === 'pipewire' && audio.nodeId != null) audioArgs = ['-f', 'pipewire', '-i', String(audio.nodeId)];
    else return { ok: false, executed: false, runnable: false, blocker: 'That audio device cannot be opened. Leave capture-card audio unselected, or pick a listed Pulse, PipeWire, or ALSA device.' };
  }
  const high = mode.width === 1920 && mode.height === 1080 && (Math.abs(mode.fps - 60) < 0.011 || Math.abs(mode.fps - 59.94) < 0.02);
  return {
    ok: true,
    runnable: true,
    executed: true,
    video,
    audio: audioArgs,
    videoFilter: '',
    outputRate: { width: mode.width, height: mode.height, fps: mode.fps },
    reportInput: true,
    note: `${device.name || devPath} (${devPath}). Input and output stay ${mode.width}x${mode.height} at ${mode.fps} fps from the listed mode. ${high ? 'This listed rate is 1080p60 or 59.94.' : 'This listed rate is not 1080p60.'} ${mode.ffmpegFormat === 'mjpeg' ? 'MJPEG from the card is decoded in this same process and encoded once to H.264.' : 'The pixel format is the one the device listed.'} Person cutout is not applied. ${audioArgs ? '' : 'No capture-card audio is attached yet.'}`,
  };
}

async function probeVideoFormats(device, { run = exec, ffmpeg = 'ffmpeg', env = process.env, v4l2Ctl = true } = {}) {
  if (v4l2Ctl) {
    try {
      const listed = await run('v4l2-ctl', ['-d', device, '--list-formats-ext'], env, 4000);
      const modes = parseV4l2CtlFormats(`${listed.out || ''}\n${listed.err || ''}`);
      if (modes.length) return { tool: 'v4l2-ctl', modes, error: '' };
    } catch (e) {
      if (e.code !== 'ENOENT') return { tool: 'v4l2-ctl', modes: [], error: e.message };
    }
  }
  try {
    const listed = await run(ffmpeg, ['-hide_banner', '-f', 'v4l2', '-list_formats', 'all', '-i', device], env, 4000);
    const modes = parseFfmpegListFormats(`${listed.out || ''}\n${listed.err || ''}`);
    return { tool: 'ffmpeg', modes, error: modes.length ? '' : 'ffmpeg listed no pixel formats for this node.' };
  } catch (e) {
    return { tool: 'ffmpeg', modes: [], error: e.code === 'ENOENT' ? 'ffmpeg is not on PATH, so formats were not listed.' : e.message };
  }
}

module.exports = {
  FFMPEG_FORMAT, ffmpegFormatFor, listVideoNodes, parseFfmpegListFormats, parseV4l2CtlFormats,
  prefer1080p60, selectListedMode, captureCardPlan, probeVideoFormats,
};
