'use strict';
// Ask ffmpeg to decode one generated MJPEG frame. A capture card is not opened.
// nvdec or VAAPI is used only when that command exits 0. Otherwise decode stays in software.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('./portal');

async function probeMjpegDecode({ run = exec, ffmpeg = 'ffmpeg', env = process.env, exists = fs.existsSync } = {}) {
  const file = path.join(os.tmpdir(), `ob-mjpeg-probe-${process.pid}.mjpeg`);
  try {
    const made = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=1', '-frames:v', '1', '-c:v', 'mjpeg', file], env, 8000);
    if (made.code !== 0 || !exists(file)) {
      return { id: 'software', detail: 'A tiny MJPEG sample could not be written. Decode stays in software.' };
    }
    try {
      const nv = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-hwaccel', 'cuda', '-c:v', 'mjpeg_cuvid', '-i', file, '-frames:v', '1', '-f', 'null', '-'], env, 8000);
      if (nv.code === 0) {
        return { id: 'nvdec', detail: 'mjpeg_cuvid decoded one generated MJPEG frame. This was not a MiraBox frame.' };
      }
    } catch { /* the decoder is absent */ }
    const dri = ['/dev/dri/renderD128', '/dev/dri/renderD129'].find((item) => exists(item));
    if (dri) {
      try {
        const va = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-hwaccel', 'vaapi', '-hwaccel_device', dri, '-i', file, '-frames:v', '1', '-f', 'null', '-'], env, 8000);
        if (va.code === 0) {
          return { id: 'vaapi', device: dri, detail: `VAAPI decoded one generated MJPEG frame on ${dri}. This was not a MiraBox frame.` };
        }
      } catch { /* no vaapi decoder */ }
    }
    return { id: 'software', detail: 'nvdec did not open, and VAAPI did not decode the sample. MJPEG is decoded in software. CPU is sampled from the encoder process.' };
  } catch (e) {
    return { id: 'software', detail: `MJPEG decode probe failed (${e.message}). Decode stays in software.` };
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
}

module.exports = { probeMjpegDecode };
