'use strict';
// The one H.264 encode. CBR means the target, the max rate, and the buffer are the
// same number. Keyframes land on a fixed interval (2 seconds, or 3 for X). B-frames
// stay at 2, the profile is high, and the pixels are yuv420p. AAC is 48 kHz at 160 kbps.
const { DEFAULT_PROFILE } = require('./platforms');

const AUDIO = Object.freeze({ codec: 'aac', bitrate: '160k', rate: 48000, channels: 2 });

function resolved(profile) {
  const row = profile || DEFAULT_PROFILE;
  const fps = Number(row.fps) || DEFAULT_PROFILE.fps;
  const keyframeSec = Number(row.keyframeSec) || DEFAULT_PROFILE.keyframeSec;
  const kbps = Number(row.kbps) || DEFAULT_PROFILE.kbps;
  return {
    fps,
    keyframeSec,
    kbps,
    gop: Math.max(1, Math.round(fps * keyframeSec)),
    nvencPreset: row.nvencPreset === 'p6' ? 'p6' : 'p5',
    nvencTune: row.nvencTune === 'ull' ? 'ull' : (row.nvencTune === 'll' ? 'll' : 'hq'),
  };
}

function cbr(kbps) {
  const rate = `${kbps}k`;
  return ['-b:v', rate, '-maxrate', rate, '-bufsize', rate];
}

function buildVideoOutput(encoderId, profile) {
  const spec = resolved(profile);
  const g = String(spec.gop);
  const rate = cbr(spec.kbps);
  if (encoderId === 'libx264') {
    return [
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level', '4.2',
      '-bf', '2', '-pix_fmt', 'yuv420p',
      ...rate,
      '-g', g, '-keyint_min', g,
      '-x264-params', `nal-hrd=cbr:scenecut=0:keyint=${g}:min-keyint=${g}:bframes=2`,
    ];
  }
  if (encoderId === 'h264_nvenc') {
    return [
      '-c:v', 'h264_nvenc', '-preset', spec.nvencPreset, '-tune', spec.nvencTune,
      '-rc', 'cbr', '-profile:v', 'high', '-bf', '2', '-pix_fmt', 'yuv420p',
      ...rate,
      '-g', g, '-forced-idr', '1', '-no-scenecut', '1',
    ];
  }
  if (encoderId === 'h264_vaapi') {
    return ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-profile', 'high', '-bf', '2', ...rate, '-g', g];
  }
  return ['-c:v', encoderId, '-bf', '2', '-pix_fmt', 'yuv420p', ...rate, '-g', g];
}

function audioEncodeArgs() {
  return ['-c:a', AUDIO.codec, '-b:a', AUDIO.bitrate, '-ar', String(AUDIO.rate), '-ac', String(AUDIO.channels)];
}

module.exports = { AUDIO, resolved, buildVideoOutput, audioEncodeArgs };
