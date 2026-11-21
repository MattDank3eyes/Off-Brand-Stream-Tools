'use strict';
// Keep one ffmpeg open and emit a few JPEG frames per second for the capture preview.
const { spawn } = require('child_process');
const os = require('os');
const { own, killOne, FIRST_FRAME_MS } = require('./ffmpeg-child');

function stagePreviewKey(body) {
  const source = body && body.source ? body.source : 'capture';
  if (source === 'test' || source === 'bgr') return source;
  if (source === 'screen' || source === 'window') {
    const id = body.desktop && body.desktop.id;
    return id ? `desk|${id}` : '';
  }
  const dev = source === 'camera' ? body.faceDevice : body.videoDevice;
  const mode = source === 'camera' ? body.faceModeId : body.modeId;
  if (!dev || !mode) return '';
  return `${source}|${dev}|${mode}`;
}

function pickPreviewMode(modes, drawW, drawH) {
  const needW = Math.max(2, Number(drawW) || 640);
  const needH = Math.max(2, Number(drawH) || 360);
  const rows = (modes || []).filter((mode) => mode && mode.selectable !== false && mode.width && mode.height && mode.fps && (mode.ffmpegFormat === 'mjpeg' || mode.fourcc === 'MJPG'));
  const fit = rows.filter((mode) => mode.width >= needW && mode.height >= needH);
  const pool = (fit.length ? fit : rows).slice().sort((a, b) => (a.width * a.height) - (b.width * b.height) || (a.fps || 0) - (b.fps || 0));
  return pool[0] || null;
}

function mjpegInput(videoArgs, mode) {
  if (mode && mode.ffmpegFormat === 'mjpeg') return true;
  const args = videoArgs || [];
  const at = args.indexOf('-input_format');
  return at >= 0 && args[at + 1] === 'mjpeg';
}

function capturePreviewArgs(videoArgs, mode) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(videoArgs || []),
    '-an',
  ];
  if (mjpegInput(videoArgs, mode)) {
    args.push('-c:v', 'copy', '-f', 'mjpeg', 'pipe:1');
    return args;
  }
  args.push('-vf', 'scale=960:540', '-r', '30', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1');
  return args;
}

function previewFrameCost(args) {
  const list = args || [];
  const at = list.indexOf('-c:v');
  const codec = at >= 0 ? list[at + 1] : '';
  const jpegReencode = codec === 'mjpeg' || list.includes('image2pipe');
  return { jpegReencode, copies: jpegReencode ? 3 : 1, codec: codec || 'none' };
}

function jpegHasImage(jpeg) {
  if (!jpeg || jpeg.length < 64) return false;
  for (let i = 0; i < jpeg.length - 1; i++) {
    if (jpeg[i] !== 0xff) continue;
    const marker = jpeg[i + 1];
    if (marker >= 0xc0 && marker <= 0xc3) return true;
  }
  return false;
}

function JpegSplitter() {
  this.buf = Buffer.alloc(0);
}

JpegSplitter.prototype.push = function push(chunk) {
  this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
  const frames = [];
  const startMark = Buffer.from([0xff, 0xd8]);
  const endMark = Buffer.from([0xff, 0xd9]);
  while (this.buf.length >= 4) {
    const start = this.buf.indexOf(startMark);
    if (start < 0) { this.buf = Buffer.alloc(0); break; }
    if (start > 0) this.buf = this.buf.subarray(start);
    const end = this.buf.indexOf(endMark, 2);
    if (end < 0) break;
    frames.push(this.buf.subarray(0, end + 2));
    this.buf = this.buf.subarray(end + 2);
  }
  if (this.buf.length > 6_000_000) this.buf = this.buf.subarray(-1_000_000);
  return frames;
};

function startJpegPreview({ ffmpegPath = 'ffmpeg', args, onFrame, onFail, firstFrameMs = FIRST_FRAME_MS } = {}) {
  const started = Date.now();
  const child = own(spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  try { if (child.pid) os.setPriority(child.pid, 10); } catch { /* the live encode is not niced */ }
  const splitter = new JpegSplitter();
  let stderr = '';
  let saw = false;
  let stopped = false;
  const fail = (error) => { if (onFail && !stopped) onFail(error); };
  const dog = setTimeout(() => {
    if (saw || stopped) return;
    killOne(child);
    const error = new Error(`No preview frame within ${firstFrameMs} ms. ffmpeg was killed with SIGKILL.`);
    error.code = 'PREVIEW_WATCHDOG';
    error.stderr = stderr;
    fail(error);
  }, firstFrameMs);
  child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  child.stdout.on('data', (d) => {
    for (const jpeg of splitter.push(d)) {
      if (!saw) saw = true;
      if (!jpegHasImage(jpeg)) continue;
      if (onFrame) onFrame(jpeg, Date.now() - started);
    }
  });
  child.on('error', (e) => fail(e));
  child.on('close', (code) => {
    clearTimeout(dog);
    if (!stopped && !saw) {
      const error = new Error(stderr.trim() || `preview exited ${code}`);
      error.code = 'PREVIEW_FAILED';
      error.stderr = stderr;
      fail(error);
    }
  });
  return {
    pid: child.pid,
    stop() {
      stopped = true;
      clearTimeout(dog);
      killOne(child);
    },
  };
}

module.exports = { capturePreviewArgs, pickPreviewMode, previewFrameCost, JpegSplitter, startJpegPreview, jpegHasImage, stagePreviewKey };
