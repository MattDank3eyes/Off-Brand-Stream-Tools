'use strict';
// Composite transparent BGRA layers onto one BGRA frame. Alpha 0 stays transparent
// so the program picture shows through. Opacity is applied here, not as a zero alpha.

function compositeLayers(width, height, layers) {
  const dst = Buffer.alloc(width * height * 4);
  for (const layer of layers || []) {
    if (!layer || layer.visible === false || !layer.bgra) continue;
    blit(dst, width, height, layer);
  }
  return dst;
}

function blit(dst, dw, dh, layer) {
  const src = layer.bgra;
  const sw = layer.sw | 0;
  const sh = layer.sh | 0;
  if (!sw || !sh || src.length < sw * sh * 4) return;
  const crop = layer.crop || {};
  const cl = Math.max(0, crop.l | 0);
  const ct = Math.max(0, crop.t | 0);
  const cr = Math.max(0, crop.r | 0);
  const cb = Math.max(0, crop.b | 0);
  const scale = Number(layer.scale) > 0 ? Number(layer.scale) : 1;
  const opacity = layer.opacity == null ? 1 : Math.max(0, Math.min(1, Number(layer.opacity)));
  const x0 = layer.x | 0;
  const y0 = layer.y | 0;
  const srcW = Math.max(0, sw - cl - cr);
  const srcH = Math.max(0, sh - ct - cb);
  const dwid = Math.max(1, Math.round(srcW * scale));
  const dhei = Math.max(1, Math.round(srcH * scale));
  for (let row = 0; row < dhei; row++) {
    const dy = y0 + row;
    if (dy < 0 || dy >= dh) continue;
    const sy = ct + Math.min(srcH - 1, Math.floor(row / scale));
    for (let col = 0; col < dwid; col++) {
      const dx = x0 + col;
      if (dx < 0 || dx >= dw) continue;
      const sx = cl + Math.min(srcW - 1, Math.floor(col / scale));
      const si = (sy * sw + sx) * 4;
      const sa = (src[si + 3] / 255) * opacity;
      if (sa < 0.004) continue;
      const di = (dy * dw + dx) * 4;
      const keep = 1 - sa;
      // Electron paint bitmaps are premultiplied BGRA. Premultiplied over is
      // src + dst * (1-a). Straight buffers pass premultiplied:false.
      const premul = layer.premultiplied !== false;
      const k = premul ? opacity : sa;
      dst[di] = src[si] * k + dst[di] * keep;
      dst[di + 1] = src[si + 1] * k + dst[di + 1] * keep;
      dst[di + 2] = src[si + 2] * k + dst[di + 2] * keep;
      dst[di + 3] = Math.max(dst[di + 3], Math.round(sa * 255));
    }
  }
}

function countColor(bgra, width, height, which) {
  let n = 0;
  let hit = 0;
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 8000)));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const b = bgra[i];
      const g = bgra[i + 1];
      const r = bgra[i + 2];
      n += 1;
      if (which === 'red' && r > 180 && g < 80 && b < 80) hit += 1;
      else if (which === 'green' && g > 140 && r < 80 && b < 80) hit += 1;
    }
  }
  return { sampled: n, hits: hit, percent: n ? Math.round((hit / n) * 1000) / 10 : 0 };
}

module.exports = { compositeLayers, countColor };
