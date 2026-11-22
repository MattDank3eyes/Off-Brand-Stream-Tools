(function (root) {
'use strict';
// Draws one preview JPEG into the Broadcast image. Used by the page and by tests.
function jpegBytes(frame) {
  if (!frame) return null;
  if (frame.jpegBase64 && typeof atob === 'function') {
    const raw = atob(frame.jpegBase64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }
  if (frame.jpeg) return frame.jpeg instanceof Uint8Array ? frame.jpeg : new Uint8Array(frame.jpeg);
  return null;
}

function sampleCanvas(canvas) {
  if (!canvas || !canvas.width || !canvas.height || typeof canvas.getContext !== 'function') {
    return { nonBlackPixelPercent: 0, averageLuma: 0 };
  }
  const w = 32;
  const h = 18;
  let data;
  try {
    const doc = canvas.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const probe = doc && doc.createElement ? doc.createElement('canvas') : null;
    if (!probe || !probe.getContext) return { nonBlackPixelPercent: 0, averageLuma: 0 };
    probe.width = w;
    probe.height = h;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    data = ctx.getImageData(0, 0, w, h).data;
  } catch { return { nonBlackPixelPercent: 0, averageLuma: 0 }; }
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 5000)));
  let n = 0;
  let nonBlack = 0;
  let luma = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const yv = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      luma += yv;
      if (yv > 12) nonBlack += 1;
      n += 1;
    }
  }
  return {
    nonBlackPixelPercent: n ? Math.round((nonBlack / n) * 1000) / 10 : 0,
    averageLuma: n ? Math.round((luma / n) * 10) / 10 : 0,
  };
}

function drawOverlay(ctx, canvas, frame) {
  if (!frame || !frame.overlayBase64 || !frame.overlayWidth || !frame.overlayHeight || typeof atob !== 'function') return;
  const paint = (off) => { ctx.drawImage(off, 0, 0, canvas.width, canvas.height); };
  const cached = canvas._obOverlay;
  if (cached && cached.key === frame.overlayBase64) {
    paint(cached.off);
    return;
  }
  const raw = atob(frame.overlayBase64);
  const w = frame.overlayWidth;
  const h = frame.overlayHeight;
  if (raw.length < w * h * 4) return;
  const off = document.createElement('canvas');
  off.width = w;
  off.height = h;
  const octx = off.getContext('2d');
  const image = octx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const s = i * 4;
    image.data[s] = raw.charCodeAt(s + 2);
    image.data[s + 1] = raw.charCodeAt(s + 1);
    image.data[s + 2] = raw.charCodeAt(s);
    image.data[s + 3] = raw.charCodeAt(s + 3);
  }
  octx.putImageData(image, 0, 0);
  canvas._obOverlay = { key: frame.overlayBase64, off };
  paint(off);
}

function stampOpaque(image) {
  const data = image && image.data ? image.data : image;
  if (!data) return image;
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return image;
}

function faceIsFull(face) {
  return !!(face && (face.x | 0) === 0 && (face.y | 0) === 0 && face.w >= 1920 && face.h >= 1080);
}

function placeCameraPreview({ hasProgram, face, camera }) {
  const full = faceIsFull(face);
  if (hasProgram) return { blank: false, background: 'program', pip: !!(camera && face && !full) };
  if (camera && face && !full) return { blank: true, background: null, pip: true };
  if (camera) return { blank: false, background: 'camera', pip: false };
  return { blank: true, background: null, pip: false };
}

function rasterScene({ width, height, face, color }) {
  const px = new Uint8Array(width * height * 4);
  if (!face) return px;
  const x0 = Math.max(0, face.x | 0);
  const y0 = Math.max(0, face.y | 0);
  const x1 = Math.min(width, x0 + (face.w | 0));
  const y1 = Math.min(height, y0 + (face.h | 0));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      px[i] = color[0];
      px[i + 1] = color[1];
      px[i + 2] = color[2];
      px[i + 3] = 255;
    }
  }
  return px;
}

function presentFrame(canvas, width, height, draw) {
  const w = Math.max(2, width | 0);
  const h = Math.max(2, height | 0);
  const resize = canvas.width !== w || canvas.height !== h;
  if (resize) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  draw(ctx, resize);
  return { resize };
}

let paintGen = 0;
function paintCanvas(canvas, frame) {
  const gen = ++paintGen;
  if (frame && frame.blank) {
    const canvasW = 960;
    const canvasH = 540;
    const cameraBytes = frame.cameraJpeg ? (frame.cameraJpeg instanceof Uint8Array ? frame.cameraJpeg : new Uint8Array(frame.cameraJpeg)) : null;
    const face = frame.faceBox && frame.faceBox.w && frame.faceBox.h ? frame.faceBox : null;
    if (!cameraBytes || !face || typeof createImageBitmap !== 'function') {
      presentFrame(canvas, canvasW, canvasH, (ctx) => {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvasW, canvasH);
      });
      return Promise.resolve(paintRestSample(canvas.getContext('2d', { alpha: false }), canvas, Object.assign({}, frame, { sample: false }), false));
    }
    return createImageBitmap(new Blob([cameraBytes], { type: 'image/jpeg' })).then((cam) => {
      if (gen !== paintGen) { if (cam.close) cam.close(); return { drawn: false, reason: 'stale' }; }
      const placed = presentFrame(canvas, canvasW, canvasH, (ctx) => {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvasW, canvasH);
        const s = canvasW / 1920;
        ctx.globalAlpha = 1;
        ctx.drawImage(cam, Math.round(face.x * s), Math.round(face.y * s), Math.round(face.w * s), Math.round(face.h * s));
      });
      if (cam.close) cam.close();
      const ctx = canvas.getContext('2d', { alpha: false });
      void placed;
      return paintRestSample(ctx, canvas, Object.assign({}, frame, { sample: false }), true);
    }).catch(() => ({ drawn: false, reason: 'decode' }));
  }
  const bytes = jpegBytes(frame);
  if (!bytes || typeof createImageBitmap !== 'function') return Promise.resolve({ drawn: false, reason: 'no-bytes' });
  return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })).then((bitmap) => {
    if (gen !== paintGen) { if (bitmap.close) bitmap.close(); return { drawn: false, reason: 'stale' }; }
    const box = frame.programBox;
    const moved = box && (box.x || box.y || box.w !== 1920 || box.h !== 1080);
    const ctx = canvas.getContext('2d', { alpha: false });
    presentFrame(canvas, moved ? 960 : bitmap.width, moved ? 540 : bitmap.height, (drawCtx) => {
    if (moved) {
      drawCtx.fillStyle = '#000';
      drawCtx.fillRect(0, 0, canvas.width, canvas.height);
      const s = canvas.width / 1920;
      const c = box.crop || {};
      const sx = (c.l || 0) * bitmap.width / 1920;
      const sy = (c.t || 0) * bitmap.height / 1080;
      const sw = Math.max(1, bitmap.width - ((c.l || 0) + (c.r || 0)) * bitmap.width / 1920);
      const sh = Math.max(1, bitmap.height - ((c.t || 0) + (c.b || 0)) * bitmap.height / 1080);
      drawCtx.drawImage(bitmap, sx, sy, sw, sh, box.x * s, box.y * s, box.w * s, box.h * s);
    } else drawCtx.drawImage(bitmap, 0, 0);
    });
    if (bitmap.close) bitmap.close();
    const cameraBytes = frame.cameraJpeg ? (frame.cameraJpeg instanceof Uint8Array ? frame.cameraJpeg : new Uint8Array(frame.cameraJpeg)) : null;
    const face = frame.faceBox && frame.faceBox.w && frame.faceBox.h ? frame.faceBox : null;
    const glassy = face && ((face.chroma && face.chroma.on) || face.cutout === true || (face.opacity != null && face.opacity < 1));
    const paintRest = () => paintRestSample(ctx, canvas, frame, cameraBytes && face);
    if (!cameraBytes || !face || typeof createImageBitmap !== 'function') return paintRest();
    return createImageBitmap(new Blob([cameraBytes], { type: 'image/jpeg' })).then((cam) => {
      const s = canvas.width / 1920;
      const x = Math.max(0, Math.round(face.x * s));
      const y = Math.max(0, Math.round(face.y * s));
      const w = Math.max(1, Math.round(face.w * s));
      const h = Math.max(1, Math.round(face.h * s));
      ctx.save();
      ctx.globalAlpha = glassy ? Math.max(0, Math.min(1, face.opacity == null ? 1 : face.opacity)) : 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(cam, x, y, w, h);
      ctx.restore();
      if (cam.close) cam.close();
      return paintRest();
    }).catch(() => paintRest());
  }).catch(() => ({ drawn: false, reason: 'decode' }));
}

function paintRestSample(ctx, canvas, frame, cameraBytes) {
  drawOverlay(ctx, canvas, frame);
  if (!frame || frame.sample !== true) return { drawn: true, layers: cameraBytes ? 2 : 1 };
  const pixels = sampleCanvas(canvas);
  return { drawn: true, ...pixels, layers: cameraBytes ? 2 : 1 };
}

function applyPreviewFrame(frame, els, log) {
  const img = els && els.img;
  const canvas = els && els.canvas;
  const source = frame && frame.source ? String(frame.source) : 'capture';
  if (!frame || frame.error) return { drawn: false, reason: frame && frame.error ? 'error' : 'empty' };
  if (canvas) {
    return paintCanvas(canvas, frame).then((drawn) => {
      const line = drawn.drawn ? `preview ${source} frame drawn` : '';
      if (line && typeof log === 'function') log(line);
      return Object.assign({ line }, drawn);
    });
  }
  let href = '';
  if (frame.jpegBase64) href = `data:image/jpeg;base64,${frame.jpegBase64}`;
  else if (frame.jpeg && typeof URL !== 'undefined' && typeof Blob !== 'undefined') {
    const bytes = frame.jpeg instanceof Uint8Array ? frame.jpeg : new Uint8Array(frame.jpeg);
    if (els.revoke && img && img.dataset && img.dataset.previewUrl) {
      try { URL.revokeObjectURL(img.dataset.previewUrl); } catch { /* already revoked */ }
    }
    href = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    if (img && img.dataset) img.dataset.previewUrl = href;
  }
  if (!href || !img) return { drawn: false, reason: !img ? 'no-img' : 'no-bytes' };
  img.src = href;
  img.alt = source === 'capture' ? 'Capture card preview' : 'Preview';
  const line = `preview ${source} frame drawn`;
  if (typeof log === 'function') log(line);
  return { drawn: true, line };
}

function studioModes(modes) {
  return (modes || []).filter((mode) => {
    if (!mode || mode.stepwise) return false;
    const fps = Number(mode.fps);
    const sixty = Math.abs(fps - 60) < 0.011 || Math.abs(fps - 59.94) < 0.02;
    const thirty = Math.abs(fps - 30) < 0.5 && !sixty;
    if (!(sixty || thirty)) return false;
    const hd = (mode.width === 1920 && mode.height === 1080) || (mode.width === 1280 && mode.height === 720);
    if (!hd) return false;
    if (mode.ffmpegFormat === 'bgr24') return true;
    if (mode.ffmpegFormat === 'mjpeg' || mode.ffmpegFormat === 'yuyv422' || mode.ffmpegFormat === 'nv12') return true;
    return false;
  });
}

function pictureLabel(mode) {
  if (!mode) return '';
  const size = mode.height === 1080 ? '1080p' : mode.height === 720 ? '720p' : '';
  if (!size) return '';
  const fps = Number(mode.fps);
  const rate = Math.abs(fps - 60) < 0.011 ? '60' : (Math.abs(fps - 59.94) < 0.02 ? '59.94' : '30');
  const kind = mode.emulated || mode.ffmpegFormat === 'bgr24' ? ' BGR3 (emulated)' : mode.ffmpegFormat === 'yuyv422' ? ' YUYV' : mode.ffmpegFormat === 'nv12' ? ' NV12' : '';
  return `${size} ${rate}fps${kind}`;
}

function captureStatus(name, mode) {
  if (!mode) return 'Choose a picture size for the capture card.';
  const height = Number(mode.height) || 0;
  const fps = Math.round(Number(mode.fps) || 0);
  const size = height === 1080 ? '1080p' : height === 720 ? '720p' : `${height}p`;
  return `${name || 'Capture card'} connected - ${size}${fps}`;
}

function createPreviewClock({ intervalMs = 33, paint } = {}) {
  const latest = {};
  let timer = null;
  let painting = false;
  let painted = 0;
  const marks = [];
  function fps(now = Date.now()) {
    while (marks.length && marks[0] < now - 1000) marks.shift();
    return marks.length;
  }
  function merged() {
    if (latest.program && latest.program.jpeg) return Object.assign({}, latest.program);
    const baseName = latest.screen ? 'screen' : latest.window ? 'window' : latest.capture ? 'capture' : latest.camera ? 'camera' : '';
    const base = baseName ? latest[baseName] : null;
    if (!base) return null;
    const cam = baseName !== 'camera' ? latest.camera : null;
    return Object.assign({}, base, cam && cam.jpeg ? { cameraJpeg: cam.jpeg } : {});
  }
  function tick() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (painting) return;
    const frame = merged();
    if (!frame) return;
    painting = true;
    Promise.resolve(paint(frame)).then((drawn) => {
      if (!drawn || drawn.drawn !== false) {
        painted += 1;
        marks.push(Date.now());
      }
    }).finally(() => { painting = false; });
  }
  return {
    push(frame) {
      if (!frame || !frame.source) return;
      latest[frame.source] = frame;
      if (!timer) timer = setInterval(tick, intervalMs);
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    painted: () => painted,
    fps,
  };
}

const api = { applyPreviewFrame, captureStatus, studioModes, pictureLabel, sampleCanvas, stampOpaque, placeCameraPreview, rasterScene, presentFrame, createPreviewClock };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.OffBrandPreview = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
