'use strict';
// Per-destination rescale. The shared encode stays at the canvas size.
// A destination gets its own encode only when its size or frame rate differs.
const SIZES = Object.freeze([
  { id: '', w: 0, h: 0, label: 'Canvas' },
  { id: '1280x720', w: 1280, h: 720, fps: 30, label: '1280×720' },
  { id: '1920x1080', w: 1920, h: 1080, fps: 60, label: '1920×1080' },
]);

function parseSize(value) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(value || '').trim());
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w < 256 || h < 144 || w > 3840 || h > 2160 || w % 2 || h % 2) return null;
  return { w, h };
}

function sizeChoice(value) {
  const id = String(value || '');
  return SIZES.find((row) => row.id === id) || SIZES[0];
}

function canvasOf(pref, source) {
  const picked = parseSize(pref);
  if (picked) return picked;
  const w = Number(source && source.w) || 0;
  const h = Number(source && source.h) || 0;
  if (w && h) return { w, h };
  return { w: 1920, h: 1080 };
}

function destinationProfile(choice, canvasFps) {
  const row = sizeChoice(choice);
  if (!row.id) return null;
  return { w: row.w, h: row.h, fps: row.fps || canvasFps || 30 };
}

function needsOwnEncodeForSize(canvas, choice, canvasFps) {
  const dest = destinationProfile(choice, canvasFps);
  if (!dest || !canvas) return false;
  return dest.w !== canvas.w || dest.h !== canvas.h || dest.fps !== Number(canvasFps || dest.fps);
}

function resolutionLabel(choice, canvas) {
  const row = sizeChoice(choice);
  if (!row.id) {
    if (canvas && canvas.w && canvas.h) return `${canvas.w}×${canvas.h}`;
    return 'Canvas';
  }
  return row.label;
}

function scaleFilter(kind, w, h) {
  if (kind === 'cuda') return `hwupload_cuda,scale_cuda=${w}:${h},hwdownload,format=yuv420p`;
  if (kind === 'npp') return `scale_npp=${w}:${h}:interp_algo=lanczos`;
  if (kind === 'vaapi') return `format=nv12,hwupload,scale_vaapi=w=${w}:h=${h},hwdownload,format=yuv420p`;
  return `scale=${w}:${h}:flags=lanczos`;
}

function chooseScaler(planId) {
  if (planId === 'h264_nvenc') return 'cuda';
  if (planId === 'h264_vaapi') return 'vaapi';
  return 'cpu';
}

function rescaleArgs({ width, height, fps, kbps, scaler }) {
  const w = Number(width);
  const h = Number(height);
  const rate = Number(fps) || 30;
  const n = Math.max(400, Math.min(50000, Math.round(Number(kbps) || 2500)));
  const kind = scaler === 'cuda' || scaler === 'npp' || scaler === 'vaapi' ? scaler : 'cpu';
  const codec = kind === 'cuda' || kind === 'npp' ? 'h264_nvenc' : kind === 'vaapi' ? 'h264_vaapi' : 'libx264';
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0',
    '-vf', `${scaleFilter(kind, w, h)},fps=${rate}`,
    '-c:v', codec,
  ];
  if (codec === 'libx264') args.push('-preset', 'veryfast');
  args.push('-b:v', `${n}k`, '-maxrate', `${n}k`, '-bufsize', `${n * 2}k`, '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-f', 'flv', 'pipe:1');
  return args;
}

module.exports = {
  SIZES, parseSize, sizeChoice, canvasOf, destinationProfile, needsOwnEncodeForSize, resolutionLabel, scaleFilter, chooseScaler, rescaleArgs,
};
