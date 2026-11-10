'use strict';
// The ceiling depends on the platform. Twitch stops at 6000 and Kick at 8000.
// YouTube's 4K60 recommendation is 50000, so a single 8000 cap would reject it.
const { APP_MAX_KBPS, platformById, DEFAULT_PROFILE } = require('./platforms');

const BITRATE = Object.freeze({ minKbps: 400, maxKbps: APP_MAX_KBPS, defaultKbps: 2500 });

function parseVideoKbps(value, platform) {
  const row = typeof platform === 'string' ? platformById(platform) : platform;
  const max = row && row.maxKbps ? row.maxKbps : BITRATE.maxKbps;
  const fallback = row && row.kbps ? row.kbps : BITRATE.defaultKbps;
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) {
    throw Object.assign(new Error('Video bitrate has to be a whole number of kbps.'), { code: 'BAD_BITRATE' });
  }
  if (n < BITRATE.minKbps || n > max) {
    const name = row && row.label ? row.label : 'This encode';
    throw Object.assign(new Error(`${name} keeps video between ${BITRATE.minKbps} and ${max} kbps.`), { code: 'BAD_BITRATE' });
  }
  return n;
}

function tuneOutput(output, { kbps, fps, keyframeSec } = {}) {
  const next = output.slice();
  const set = (flag, value, insert) => {
    const i = next.indexOf(flag);
    if (i >= 0) next[i + 1] = value;
    else if (insert) next.push(flag, value);
  };
  if (kbps) {
    const rate = `${kbps}k`;
    set('-b:v', rate, true);
    set('-maxrate', rate, true);
    set('-bufsize', rate, true);
    const params = next.indexOf('-x264-params');
    if (params >= 0 && fps && keyframeSec) {
      const g = Math.max(1, Math.round(Number(fps) * Number(keyframeSec)));
      const bfAt = next.indexOf('-bf');
      const bf = bfAt >= 0 ? next[bfAt + 1] : '2';
      next[params + 1] = `nal-hrd=cbr:scenecut=0:keyint=${g}:min-keyint=${g}:bframes=${bf}`;
    }
  }
  if (fps) {
    const seconds = Number(keyframeSec) || 2;
    const g = String(Math.max(1, Math.round(Number(fps) * seconds)));
    set('-g', g, true);
    if (next.includes('-keyint_min')) set('-keyint_min', g, false);
  }
  return next;
}

module.exports = { BITRATE, parseVideoKbps, tuneOutput, DEFAULT_PROFILE };
