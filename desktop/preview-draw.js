'use strict';
// Draws one preview JPEG into the Broadcast image. Used by the page and by tests.
function applyPreviewFrame(frame, els, log) {
  const img = els && els.img;
  const source = frame && frame.source ? String(frame.source) : 'capture';
  if (!frame || frame.error) return { drawn: false, reason: frame && frame.error ? 'error' : 'empty' };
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
    if (!mode || mode.stepwise || mode.ffmpegFormat !== 'mjpeg') return false;
    const size = (mode.width === 1920 && mode.height === 1080) || (mode.width === 1280 && mode.height === 720);
    const fps = Number(mode.fps);
    const rate = Math.abs(fps - 60) < 0.011 || Math.abs(fps - 59.94) < 0.02 || (Math.abs(fps - 30) < 0.5 && Math.abs(fps - 60) >= 0.011);
    return size && rate;
  });
}

function pictureLabel(mode) {
  if (!mode) return '';
  const size = mode.height === 1080 ? '1080p' : mode.height === 720 ? '720p' : '';
  if (!size) return '';
  const fps = Number(mode.fps);
  const rate = Math.abs(fps - 60) < 0.011 ? '60' : (Math.abs(fps - 59.94) < 0.02 ? '59.94' : '30');
  return size + rate;
}

function captureStatus(name, mode) {
  if (!mode) return 'Choose a picture size for the capture card.';
  const height = Number(mode.height) || 0;
  const fps = Math.round(Number(mode.fps) || 0);
  const size = height === 1080 ? '1080p' : height === 720 ? '720p' : `${height}p`;
  return `${name || 'Capture card'} connected - ${size}${fps}`;
}

const api = { applyPreviewFrame, captureStatus, studioModes, pictureLabel };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.OffBrandPreview = api;
