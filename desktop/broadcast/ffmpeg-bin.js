'use strict';
// Prefer a system ffmpeg that was built with libv4l2. Static builds often lack it,
// and -use_libv4l2 then fails before the MiraBox can open as BGR3.
const { execFileSync } = require('child_process');

function buildConf(bin) {
  try {
    const out = execFileSync(bin, ['-hide_banner', '-buildconf'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
    return String(out);
  } catch (e) {
    return `${e && e.stdout ? e.stdout : ''}\n${e && e.stderr ? e.stderr : ''}`;
  }
}

function hasLibv4l2(bin) {
  return /--enable-libv4l2\b/.test(buildConf(bin));
}

function chooseFfmpeg(bins = ['/usr/bin/ffmpeg', 'ffmpeg']) {
  let fallback = bins[bins.length - 1] || 'ffmpeg';
  for (const bin of bins) {
    const conf = buildConf(bin);
    if (!conf.trim()) continue;
    fallback = bin;
    if (/--enable-libv4l2\b/.test(conf)) return { bin, libv4l2: true };
  }
  return { bin: fallback, libv4l2: false };
}

module.exports = { buildConf, hasLibv4l2, chooseFfmpeg };
