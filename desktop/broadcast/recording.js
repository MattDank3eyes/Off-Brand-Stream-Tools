'use strict';
// A recording is a copy of the already-encoded MPEG-TS, written as Matroska.
// Matroska stays readable when the process is killed. MP4 is a later remux, not the live file.
const path = require('path');

function recordingPath(dir, at = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const name = `OffBrand-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}.mkv`;
  return path.join(dir, name);
}

function mkvCopyArgs(file) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0', '-c', 'copy', '-f', 'matroska', file];
}

function remuxToMp4Args(mkv, mp4) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', mkv, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', mp4];
}

module.exports = { recordingPath, mkvCopyArgs, remuxToMp4Args };
