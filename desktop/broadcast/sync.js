'use strict';
// One monotonic clock for the encode. Audio delay is applied per source in the
// mixer. async resample keeps the audio going when a video frame is dropped.
const MIN_OFFSET = -2000;
const MAX_OFFSET = 2000;

function monotonicMs(now = process.hrtime.bigint()) {
  return Number(now / 1000000n);
}

function clampOffset(value) {
  const n = Math.round(Number(value) || 0);
  if (n < MIN_OFFSET) return MIN_OFFSET;
  if (n > MAX_OFFSET) return MAX_OFFSET;
  return n;
}

function audioOffsetFilter(offsetMs) {
  const n = clampOffset(offsetMs);
  if (!n) return '';
  if (n > 0) return `adelay=${n}:all=1`;
  return `atrim=start=${(-n / 1000).toFixed(3)},asetpts=PTS-STARTPTS`;
}

function audioClockFilter(offsetMs, sampleRate) {
  const offset = audioOffsetFilter(offsetMs);
  const rate = Number(sampleRate) === 44100 ? 44100 : 48000;
  const clock = `aresample=${rate}:async=1:first_pts=0:min_hard_comp=0.100`;
  return offset ? `${clock},${offset}` : clock;
}

module.exports = { MIN_OFFSET, MAX_OFFSET, monotonicMs, clampOffset, audioOffsetFilter, audioClockFilter };
