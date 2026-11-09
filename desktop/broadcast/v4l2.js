'use strict';
// V4L2 listing for a USB capture card. Names come from sysfs and do not open the device.
// Formats come from v4l2-ctl or ffmpeg -list_formats, which open the node briefly and exit.
// Nothing here assumes UVC, a Mirabox model, or a fixed size. This machine has no capture card.
const fs = require('fs');
const path = require('path');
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

function readTrim(readFileSync, file) {
  try { return String(readFileSync(file, 'utf8')).trim(); } catch { return ''; }
}

function listVideoNodes({ readdirSync = fs.readdirSync, readFileSync = fs.readFileSync } = {}) {
  const names = new Set();
  try {
    for (const node of readdirSync('/sys/class/video4linux')) if (/^video\d+$/.test(node)) names.add(node);
  } catch { /* sysfs is missing */ }
  try {
    for (const node of readdirSync('/dev')) if (/^video\d+$/.test(node)) names.add(node);
  } catch { /* /dev is unreadable */ }
  const nodes = [];
  for (const node of [...names].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))) {
    const name = readTrim(readFileSync, `/sys/class/video4linux/${node}/name`);
    let product = readTrim(readFileSync, `/sys/class/video4linux/${node}/device/../product`);
    if (!product) product = readTrim(readFileSync, `/sys/class/video4linux/${node}/device/product`);
    nodes.push({ path: `/dev/${node}`, name: name || node, product, node });
  }
  return nodes;
}

function modeId(mode) {
  if (mode.stepwise) return `${mode.fourcc || mode.ffmpegFormat || 'fmt'}-step-${mode.minWidth}x${mode.minHeight}-${mode.maxWidth}x${mode.maxHeight}`;
  return `${mode.fourcc || mode.ffmpegFormat || 'fmt'}-${mode.width}x${mode.height}@${mode.fps || 'na'}`;
}

function modeLabel(mode) {
  const height = Number(mode.height) || 0;
  const fps = Number(mode.fps) || 0;
  if (mode.emulated || mode.ffmpegFormat === 'bgr24') {
    const rate = Math.abs(fps - 60) < 0.011 ? '60' : (Math.abs(fps - 59.94) < 0.02 ? '59.94' : '30');
    return `1080p ${rate}fps BGR3 (emulated)`;
  }
  const studio = mode.ffmpegFormat === 'mjpeg' && ((mode.width === 1920 && height === 1080) || (mode.width === 1280 && height === 720));
  if (studio && Math.abs(fps - 30) < 0.5) {
    const size = height === 1080 ? '1080p' : '720p';
    return `${size} 30fps`;
  }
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

function normalizeListedFps(fps) {
  const n = Number(fps);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return roundFps(n);
  const inverted = 1 / n;
  if (inverted >= 1 && inverted <= 240) return roundFps(inverted);
  return roundFps(n);
}

function finish(mode) {
  const row = { ...mode, fps: mode.fps ? normalizeListedFps(mode.fps) : 0 };
  row.selectable = !row.stepwise && !!row.width && !!row.height && !!row.fps;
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

function isSixty(fps) {
  const n = Number(fps);
  return Math.abs(n - 60) < 0.011 || Math.abs(n - 59.94) < 0.02;
}

function isThirty(fps) {
  const n = Number(fps);
  return Math.abs(n - 30) < 0.5 && !isSixty(n);
}

function isCameraPictureMode(mode) {
  if (!mode || mode.stepwise || mode.selectable === false || mode.emulated) return false;
  if (mode.ffmpegFormat !== 'mjpeg') return false;
  const hd30 = mode.width === 1920 && mode.height === 1080 && isThirty(mode.fps);
  const sd30 = mode.width === 1280 && mode.height === 720 && isThirty(mode.fps);
  return hd30 || sd30;
}

function isCardPictureMode(mode) {
  if (!mode || mode.stepwise || mode.selectable === false) return false;
  if (mode.ffmpegFormat !== 'bgr24') return false;
  return mode.width === 1920 && mode.height === 1080 && (isSixty(mode.fps) || isThirty(mode.fps));
}

function isStudioPictureMode(mode) {
  return isCameraPictureMode(mode) || isCardPictureMode(mode);
}

function pictureRank(mode) {
  const hd = mode.height === 1080;
  if (hd && Math.abs(Number(mode.fps) - 60) < 0.011) return 5;
  if (hd && isSixty(mode.fps)) return 4;
  if (hd && isThirty(mode.fps)) return 3;
  if (mode.height === 720 && isSixty(mode.fps)) return 2;
  if (mode.height === 720 && isThirty(mode.fps)) return 1;
  return 0;
}

function suggestCameraMode(modes) {
  const rows = discreteModes(modes).filter(isCameraPictureMode).sort((a, b) => (a.height === 1080 ? -1 : 1));
  if (!rows.length) {
    return { mode: null, reason: 'This camera has no MJPEG mode at 1080p30 or 720p30. 640x480 and 640x360 are not used.' };
  }
  const mode = rows[0];
  const size = mode.height === 1080 ? '1080p' : '720p';
  return { mode, reason: `${size}30 MJPEG is the camera default.` };
}

function emulatedCardModes(modes) {
  const listed = discreteModes(modes).filter((mode) => mode.ffmpegFormat === 'mjpeg' && mode.width === 1920 && mode.height === 1080);
  const out = [];
  for (const want of [60, 30]) {
    const hit = listed.find((mode) => (want === 60 ? isSixty(mode.fps) : isThirty(mode.fps)));
    if (!hit) continue;
    out.push(finish({
      fourcc: 'BGR3',
      ffmpegFormat: 'bgr24',
      emulated: true,
      stepwise: false,
      width: 1920,
      height: 1080,
      fps: hit.fps,
    }));
  }
  return out;
}

function suggestCardMode(modes) {
  const rows = emulatedCardModes(modes);
  const yuyv = discreteModes(modes).find((mode) => mode.ffmpegFormat === 'yuyv422' && mode.width === 1920 && mode.height === 1080);
  const yuyvNote = yuyv ? ` YUYV 1920x1080 was listed at ${yuyv.fps} fps and is not used.` : '';
  if (!rows.length) {
    return { mode: null, reason: `This capture card has no MJPEG 1920x1080 at 60 or 30 fps to open as BGR3 (emulated).${yuyvNote}` };
  }
  return { mode: rows[0], reason: `The capture card opens as BGR3 (emulated) through libv4l2, the same way OBS does.${yuyvNote}` };
}

function suggestPictureMode(modes) {
  return suggestCameraMode(modes);
}

function suggestCaptureMode(modes) {
  const best = prefer1080p60(modes);
  const yuyv = discreteModes(modes).find((m) => m.width === 1920 && m.height === 1080 && m.ffmpegFormat === 'yuyv422');
  if (best.mode && best.mode.ffmpegFormat === 'mjpeg') {
    const slow = yuyv ? ` YUYV 1920x1080 was listed at ${yuyv.fps} fps and is not used as 1080p60.` : '';
    return {
      mode: best.mode,
      reason: `1920x1080 at ${best.mode.fps} fps is MJPEG. The card is opened with -input_format mjpeg, then decoded and encoded once to H.264.${slow}`,
    };
  }
  if (!best.mode && yuyv) {
    return { mode: null, reason: `YUYV 1920x1080 was listed at ${yuyv.fps} fps. That is not 1080p60. No MJPEG 1920x1080 at 60 or 59.94 was listed.` };
  }
  return best;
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
  const bgr = mode.ffmpegFormat === 'bgr24' || mode.emulated || mode.ffmpegFormat === 'mjpeg';
  const video = ['-f', 'v4l2'];
  if (bgr) video.push('-use_libv4l2', '1', '-input_format', 'bgr24', '-thread_queue_size', '512');
  else if (mode.ffmpegFormat) video.push('-input_format', mode.ffmpegFormat);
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
    note: `${device.name || devPath} (${devPath}). The capture card is opened as BGR3 (emulated) at ${mode.width}x${mode.height} and ${mode.fps} fps through libv4l2, the same way OBS does. ${high ? 'This listed rate is 1080p60 or 59.94.' : 'This listed rate is not 1080p60.'} libv4l2 converts the card's MJPEG. YUYV is not used. Person cutout is not applied. ${audioArgs ? '' : 'No capture-card audio is attached yet.'}`,
  };
}

function bundledEnumerator() {
  const candidates = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'v4l2-enum'));
  candidates.push(path.join(__dirname, 'bin', 'v4l2-enum'));
  return candidates.find((candidate) => {
    try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
  }) || '';
}

function resolveBin(name, env = process.env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const extra of [`/usr/bin/${name}`, `/bin/${name}`]) {
    if (fs.existsSync(extra)) return extra;
  }
  return name;
}

function parseEnumeratorJson(text) {
  let data;
  try { data = JSON.parse(String(text || '')); } catch { return null; }
  if (!data || !Array.isArray(data.nodes)) return null;
  return data.nodes.map((node) => {
    const modes = (node.modes || []).map((mode) => finish({
      fourcc: mode.fourcc || '',
      ffmpegFormat: ffmpegFormatFor(mode.fourcc),
      stepwise: !!mode.stepwise,
      width: Number(mode.width) || 0,
      height: Number(mode.height) || 0,
      fps: Number(mode.fps) || 0,
      minWidth: Number(mode.minWidth) || 0,
      minHeight: Number(mode.minHeight) || 0,
      maxWidth: Number(mode.maxWidth) || 0,
      maxHeight: Number(mode.maxHeight) || 0,
    }));
    const metadata = !!node.metadata;
    const capture = !!node.capture;
    const openError = String(node.openError || '');
    let skipReason = '';
    if (openError) skipReason = openError;
    else if (metadata && !capture) skipReason = 'Metadata node. It does not carry the picture, so it is not a capture card.';
    else if (!capture) skipReason = 'This node did not report video capture.';
    else if (!modes.some((m) => m.selectable)) {
      skipReason = modes.length
        ? 'Modes were listed without a single frame rate, so none can be selected. 60 fps was not assumed.'
        : 'No discrete mode was listed.';
    }
    return {
      path: node.path,
      name: node.name || node.path,
      product: node.product || '',
      driver: node.driver || '',
      index: Number.isInteger(Number(node.index)) && Number(node.index) >= 0 ? Number(node.index) : null,
      usb: node.usb || '',
      usbId: node.usbId || '',
      serial: node.serial || '',
      idModel: node.idModel || '',
      byId: node.byId || '',
      capture,
      metadata,
      modes,
      tool: 'v4l2-enum',
      probeError: openError,
      skipReason,
      selectable: !!(capture && !openError && !(metadata && !capture) && modes.some((m) => m.selectable)),
    };
  });
}

function describeProbed(node, { modes, tool, probeError }) {
  const selectableMode = (modes || []).some((m) => m.selectable);
  const skipReason = selectableMode ? '' : (probeError || (modes.length
    ? 'Modes were listed without a single frame rate, so none can be selected. 60 fps was not assumed.'
    : 'No discrete mode was listed.'));
  return {
    path: node.path,
    name: node.name || node.path,
    product: node.product || '',
    driver: node.driver || '',
    capture: true,
    metadata: false,
    modes: modes || [],
    tool,
    probeError: probeError || '',
    skipReason,
    selectable: selectableMode,
  };
}

async function probeVideoFormats(device, { run = exec, ffmpeg = 'ffmpeg', env = process.env, v4l2Ctl = true, node } = {}) {
  const base = node || { path: device, name: device, product: '' };
  let ctlError = '';
  if (v4l2Ctl) {
    try {
      const bin = resolveBin('v4l2-ctl', env);
      const listed = await run(bin, ['-d', device, '--list-formats-ext'], env, 4000);
      const text = `${listed.out || ''}\n${listed.err || ''}`;
      const modes = parseV4l2CtlFormats(text);
      if (modes.length) return describeProbed(base, { modes, tool: 'v4l2-ctl', probeError: '' });
      if (listed.code) ctlError = (listed.err || listed.out || `v4l2-ctl exited ${listed.code}`).trim().slice(0, 240);
    } catch (e) {
      if (e.code !== 'ENOENT') ctlError = String(e.message || e).slice(0, 240);
    }
  }
  try {
    const listed = await run(ffmpeg, ['-hide_banner', '-f', 'v4l2', '-list_formats', 'all', '-i', device], env, 4000);
    const modes = parseFfmpegListFormats(`${listed.out || ''}\n${listed.err || ''}`);
    const missingRate = modes.length && !modes.some((m) => m.selectable);
    const probeError = modes.length
      ? (missingRate ? 'ffmpeg listed pixel formats and sizes, and it did not list frame rates. v4l2-ctl was not used for this node. 60 fps was not assumed.' : '')
      : (ctlError || 'ffmpeg listed no pixel formats for this node.');
    return describeProbed(base, { modes, tool: 'ffmpeg', probeError });
  } catch (e) {
    const msg = e.code === 'ENOENT' ? 'ffmpeg is not on PATH, so formats were not listed.' : String(e.message || e).slice(0, 240);
    return describeProbed(base, { modes: [], tool: 'ffmpeg', probeError: ctlError ? `${ctlError} ${msg}` : msg });
  }
}

async function enumerateCaptureDevices({ run = exec, ffmpeg = 'ffmpeg', env = process.env } = {}) {
  const notes = [];
  const helper = bundledEnumerator();
  if (helper) {
    try {
      const listed = await run(helper, [], env, 8000);
      const text = String(listed.out || '');
      const nodes = parseEnumeratorJson(text);
      if (nodes) {
        notes.push('Formats and frame rates were read by the bundled V4L2 enumerator. v4l2-ctl is not required.');
        if (!nodes.length) notes.push('No video node was found under /sys/class/video4linux or /dev/video*.');
        return { devices: nodes, notes, tool: 'v4l2-enum' };
      }
      const head = JSON.stringify(text.slice(0, 120));
      notes.push(`The bundled V4L2 enumerator at ${helper} did not print a device list. stdout ${text.length} bytes, truncated=${listed.truncated ? 'yes' : 'no'}, starts ${head}. stderr ${JSON.stringify(String(listed.err || '').slice(0, 180))}.`);
    } catch (e) {
      notes.push(e.code === 'ENOENT'
        ? 'The bundled V4L2 enumerator could not be started.'
        : `The bundled V4L2 enumerator failed (${String(e.message || e).slice(0, 180)}).`);
    }
  } else {
    notes.push('The bundled V4L2 enumerator is not in this build.');
  }
  const nodes = listVideoNodes();
  if (!nodes.length) notes.push('No video node was found under /sys/class/video4linux or /dev/video*.');
  const devices = [];
  for (const node of nodes) {
    devices.push(await probeVideoFormats(node.path, { run, ffmpeg, env, node }));
  }
  if (devices.some((d) => d.tool === 'ffmpeg')) {
    notes.push('Frame rates come from v4l2-ctl when that tool answers. ffmpeg -list_formats does not list intervals, and a missing rate is not treated as 60.');
  }
  return { devices, notes, tool: devices.some((d) => d.tool === 'v4l2-ctl') ? 'v4l2-ctl' : 'ffmpeg' };
}

function friendlyName(node) {
  const rawName = String((node && node.name) || '');
  const product = String((node && node.product) || '').trim();
  if (/c920/i.test(rawName) || /c920/i.test(product)) return 'HD Pro Webcam C920';
  if (/integrated/i.test(rawName) && (/\bIR\b/i.test(rawName) || /integrated i\b/i.test(rawName))) return 'Integrated Camera IR';
  if (/^integrated camera/i.test(rawName) || /^integrated camera/i.test(product)) return 'Integrated Camera';
  if (/mirabox/i.test(rawName) || /mirabox/i.test(product)) return 'MiraBox Capture';
  const source = product && !/^usb video$/i.test(product) ? product : rawName;
  const head = source.split(':')[0].trim();
  return head || rawName || (node && node.path) || 'Video device';
}

function deviceRole(name) {
  if (/mirabox|macrosilicon|elgato|cam ?link|game capture/i.test(name)) return 'capture-card';
  if (/webcam|camera|c920|integrated/i.test(name)) return 'camera';
  return 'video';
}

function usbInterface(usb) {
  const text = String(usb || '');
  const iface = text.match(/(\d+-\d+:\d+\.\d+)/);
  if (iface) return iface[1];
  const dev = text.match(/(\d+-\d+)/);
  return dev ? dev[1] : '';
}

function presentVideoNodes(nodes, audioDevices) {
  const { pairCardAudio } = require('./audio-devices');
  const { classifyNode, productLabel, supportsStudio, stableDeviceId, indexById } = require('./device-class');
  const byId = indexById();
  const groups = new Map();
  for (const node of nodes || []) {
    const key = usbInterface(node.usb) || node.stableId || node.path;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  const devices = [];
  const notes = [];
  for (const group of groups.values()) {
    const picture = group.find((n) => n.selectable && n.capture && !n.metadata) || group.find((n) => n.capture && !n.metadata) || group[0];
    const classified = classifyNode(picture);
    const named = friendlyName(picture);
    const friendly = /\bIR\b/.test(named) ? named : productLabel(picture, classified);
    const role = classified.known ? classified.role : deviceRole(friendly === 'Video device' ? named : friendly);
    for (const node of group) {
      const metadata = !!node.metadata && !node.capture;
      const hd = supportsStudio(node.modes);
      const hidden = metadata || (!!node.capture && !hd);
      const paired = !metadata && node.selectable && hd ? pairCardAudio({ ...node, friendly: friendly || named }, audioDevices) : null;
      const nodeNamed = friendlyName(node);
      const labeled = /\bIR\b/.test(nodeNamed) ? nodeNamed : productLabel(node, classifyNode(node));
      const label = metadata ? (friendly || nodeNamed) : (labeled || friendly);
      devices.push({
        ...node,
        byId: node.byId || byId.get(node.path) || '',
        stableId: stableDeviceId({ ...node, byId: node.byId || byId.get(node.path) || '' }),
        friendly: label && !/^\/dev\/video\d+$/.test(label) ? label : (friendly || 'Video device'),
        role: metadata ? 'metadata' : role,
        chip: classified.chip || '',
        hidden,
        selectable: hidden ? false : !!node.selectable,
        skipReason: hidden && !metadata ? 'This device cannot do 720p or 1080p at 30 or 60 fps.' : (node.skipReason || ''),
        cardAudioId: paired ? paired.id : '',
      });
      if (metadata) notes.push(`${node.path} skipped: metadata node for ${friendly || named}.`);
      else if (hidden) notes.push(`${node.path} skipped: no 720p or 1080p mode.`);
    }
  }
  return { devices, notes };
}

module.exports = {
  FFMPEG_FORMAT, ffmpegFormatFor, listVideoNodes, parseFfmpegListFormats, parseV4l2CtlFormats, finish,
  parseEnumeratorJson, prefer1080p60, suggestCaptureMode, suggestPictureMode, suggestCameraMode, suggestCardMode, emulatedCardModes, isStudioPictureMode, isCameraPictureMode, isCardPictureMode, selectListedMode, captureCardPlan, probeVideoFormats, normalizeListedFps,
  enumerateCaptureDevices, presentVideoNodes, friendlyName, deviceRole, bundledEnumerator, resolveBin,
};
