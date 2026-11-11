'use strict';
// One program picture. The capture card is copied through. The face camera, if selected,
// is overlaid. A person mask is applied only to the face picture.
const { MODEL_W, MODEL_H } = require('./selfie');

const OVERLAY_W = 480;
const OVERLAY_H = 270;

function compositeFace(base, face, alpha, box) {
  const { bw, bh, x, y, fw, fh } = box;
  const out = Buffer.from(base);
  for (let row = 0; row < fh; row++) {
    const dy = y + row;
    if (dy < 0 || dy >= bh) continue;
    for (let col = 0; col < fw; col++) {
      const dx = x + col;
      if (dx < 0 || dx >= bw) continue;
      const a = alpha[row * fw + col] || 0;
      if (!a) continue;
      const bi = (dy * bw + dx) * 4;
      const fi = (row * fw + col) * 4;
      const keep = 1 - a;
      out[bi] = face[fi] * a + base[bi] * keep;
      out[bi + 1] = face[fi + 1] * a + base[bi + 1] * keep;
      out[bi + 2] = face[fi + 2] * a + base[bi + 2] * keep;
      out[bi + 3] = 255;
    }
  }
  return out;
}

function paintCutoutFrame(rgb, person, width, height) {
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(MODEL_H - 1, Math.floor(y * MODEL_H / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(MODEL_W - 1, Math.floor(x * MODEL_W / width));
      const si = sy * MODEL_W + sx;
      const a = Math.round(Math.max(0, Math.min(1, person[si])) * 255);
      const ci = si * 3;
      const di = (y * width + x) * 4;
      out[di] = rgb[ci];
      out[di + 1] = rgb[ci + 1];
      out[di + 2] = rgb[ci + 2];
      out[di + 3] = a;
    }
  }
  return out;
}

function overlayFilter(faceIndex, videoIndex, scaled) {
  const face = scaled ? `[${faceIndex}:v]scale=${OVERLAY_W}:${OVERLAY_H}[face]` : null;
  const src = scaled ? '[face]' : `[${faceIndex}:v]`;
  const over = `[${videoIndex}:v]${src}overlay=W-w-24:H-h-24:eof_action=pass:format=auto[vout]`;
  return face ? `${face};${over}` : over;
}

module.exports = { OVERLAY_W, OVERLAY_H, compositeFace, paintCutoutFrame, overlayFilter };
