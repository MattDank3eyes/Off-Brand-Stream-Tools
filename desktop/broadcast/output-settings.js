'use strict';
// One output size for the one encode. The scene picture stays 720p.
// 1080p is a scale inside that encode, never a second encoder.
const OUTPUTS = Object.freeze([
  { size: '1280x720', w: 1280, h: 720, fps: 30, label: '1280×720 · 30 fps' },
  { size: '1280x720', w: 1280, h: 720, fps: 60, label: '1280×720 · 60 fps' },
  { size: '1920x1080', w: 1920, h: 1080, fps: 30, label: '1920×1080 · 30 fps' },
  { size: '1920x1080', w: 1920, h: 1080, fps: 60, label: '1920×1080 · 60 fps' },
]);

function parseSize(value) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(value || '').trim());
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w < 256 || h < 144 || w > 3840 || h > 2160 || w % 2 || h % 2) return null;
  return { w, h };
}

function finish(w, h, fps) {
  const rate = Number(fps) >= 60 ? 60 : 30;
  const hd = Number(w) >= 1920 && Number(h) >= 1080;
  return Object.assign({}, OUTPUTS.find((row) => row.w === (hd ? 1920 : 1280) && row.fps === rate));
}

function defaultOutput() {
  return finish(1280, 720, 30);
}

function profileOf(choice) {
  if (!choice) return null;
  if (typeof choice === 'object') {
    if (choice.size) {
      const parsed = parseSize(choice.size);
      if (!parsed) return null;
      return finish(parsed.w, parsed.h, choice.fps);
    }
    if (choice.w && choice.h) return finish(choice.w, choice.h, choice.fps || 30);
  }
  const text = String(choice).trim();
  const at = /^(\d{3,4})x(\d{3,4})@(\d{2})$/.exec(text);
  if (at) return finish(Number(at[1]), Number(at[2]), Number(at[3]));
  if (text === '1920x1080') return finish(1920, 1080, 60);
  if (text === '1280x720') return finish(1280, 720, 30);
  return null;
}

function normalizeOutput(choice) {
  return profileOf(choice);
}

function highestOutput(choices) {
  let best = null;
  for (const choice of choices || []) {
    const row = profileOf(choice);
    if (!row) continue;
    const area = row.w * row.h;
    const bestArea = best ? best.w * best.h : -1;
    if (!best || area > bestArea || (area === bestArea && row.fps > best.fps)) best = row;
  }
  return best || defaultOutput();
}

function isEnabledMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).length > 0 && Object.values(value).every((item) => typeof item === 'boolean');
}

function readSavedOutput(saved) {
  const blank = defaultOutput();
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return { enabled: {}, output: blank, legacy: false };
  }
  if (saved.output) {
    return {
      enabled: saved.enabled && typeof saved.enabled === 'object' ? saved.enabled : {},
      output: normalizeOutput(saved.output) || blank,
      legacy: false,
    };
  }
  const enabled = saved.enabled && typeof saved.enabled === 'object'
    ? saved.enabled
    : (isEnabledMap(saved) ? saved : {});
  const choices = [];
  if (saved.size && typeof saved.size === 'object') {
    for (const value of Object.values(saved.size)) choices.push(value);
  }
  if (typeof saved.canvas === 'string' && saved.canvas) choices.push(saved.canvas);
  const legacy = !!(saved.size || typeof saved.canvas === 'string');
  return { enabled, output: highestOutput(choices), legacy };
}

function scaleFilter(kind, w, h) {
  if (kind === 'cuda') return `hwupload_cuda,scale_cuda=${w}:${h},hwdownload,format=yuv420p`;
  if (kind === 'npp') return `scale_npp=${w}:${h}:interp_algo=lanczos`;
  if (kind === 'vaapi') return `format=nv12,hwupload,scale_vaapi=w=${w}:h=${h},hwdownload,format=yuv420p`;
  return `scale=${w}:${h}:flags=lanczos`;
}

function chooseScaler(planId, filters) {
  const names = filters instanceof Set ? filters : new Set(filters || []);
  if (planId === 'h264_nvenc') {
    if (names.size && !names.has('scale_cuda') && names.has('scale_npp')) return 'npp';
    return 'cuda';
  }
  if (planId === 'h264_vaapi') return 'vaapi';
  return 'cpu';
}

function outputId(output) {
  const row = normalizeOutput(output) || defaultOutput();
  return `${row.size}@${row.fps}`;
}

module.exports = {
  OUTPUTS, parseSize, defaultOutput, normalizeOutput, highestOutput, readSavedOutput,
  scaleFilter, chooseScaler, outputId,
};
