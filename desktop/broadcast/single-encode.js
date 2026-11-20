'use strict';
// A destination push remuxes the one encode. It must not start another.

function refuseSecondEncode() {
  const err = new Error('A stream uses one encoder.');
  err.code = 'SECOND_ENCODER';
  throw err;
}

function mainEncoders(args) {
  const ids = [];
  const list = args || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '-c:v' && list[i + 1] && list[i + 1] !== 'mjpeg' && list[i + 1] !== 'copy') ids.push(list[i + 1]);
  }
  return ids;
}

function argsEncodeVideo(args) {
  return (args || []).some((arg) => arg === 'libx264' || arg === 'h264_nvenc' || arg === 'h264_vaapi' || arg === 'libx265' || arg === 'hevc_nvenc');
}

module.exports = { refuseSecondEncode, mainEncoders, argsEncodeVideo };
