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

function captureStatus(name, mode) {
  if (!mode) return 'Choose a picture size for the capture card.';
  const height = Number(mode.height) || 0;
  const fps = Math.round(Number(mode.fps) || 0);
  const size = height === 1080 ? '1080p' : height === 720 ? '720p' : `${height}p`;
  return `${name || 'Capture card'} connected - ${size}${fps}`;
}

const api = { applyPreviewFrame, captureStatus };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.OffBrandPreview = api;
