'use strict';
// One ladder for every send: 720p30. Hardware and the explicit software fallback
// both open at this size, so a probe that only succeeds at 160x120 cannot be selected.
const LADDER = Object.freeze({
  width: 1280,
  height: 720,
  fps: 30,
  videoBitrate: '2500k',
  audioBitrate: '48k',
});

module.exports = { LADDER };
