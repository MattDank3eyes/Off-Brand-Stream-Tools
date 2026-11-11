'use strict';
// Application cap for the one video encoder. 2500 is the rate exercised at 720p30.
// It is not a measured 1080p60 recommendation and it is not a promise about upload capacity.
const BITRATE = Object.freeze({ minKbps: 400, maxKbps: 8000, defaultKbps: 2500 });

function parseVideoKbps(value) {
  if (value == null || value === '') return BITRATE.defaultKbps;
  const n = Number(value);
  if (!Number.isInteger(n)) {
    throw Object.assign(new Error('Video bitrate has to be a whole number of kbps.'), { code: 'BAD_BITRATE' });
  }
  if (n < BITRATE.minKbps || n > BITRATE.maxKbps) {
    throw Object.assign(new Error(`Video bitrate stays between ${BITRATE.minKbps} and ${BITRATE.maxKbps} kbps. ${BITRATE.defaultKbps} kbps is the tested 720p30 rate, not a measured 1080p60 setting.`), { code: 'BAD_BITRATE' });
  }
  return n;
}

function tuneOutput(output, { kbps, fps } = {}) {
  const next = output.slice();
  const set = (flag, value, insert) => {
    const i = next.indexOf(flag);
    if (i >= 0) next[i + 1] = value;
    else if (insert) next.push(flag, value);
  };
  if (kbps) {
    set('-b:v', `${kbps}k`, true);
    set('-maxrate', `${kbps}k`, true);
    if (next.includes('-bufsize')) set('-bufsize', `${kbps * 2}k`, false);
  }
  if (fps) set('-g', String(Math.max(1, Math.round(Number(fps) * 2))), true);
  return next;
}

module.exports = { BITRATE, parseVideoKbps, tuneOutput };
