'use strict';
// Preview and output scales. CUDA or VAAPI is used when that encoder is active
// and ffmpeg actually lists the matching filters. Otherwise the scale stays on the CPU.
function compositeKind(encoderId, filters) {
  const names = filters instanceof Set ? filters : new Set(filters || []);
  if (encoderId === 'h264_nvenc' && names.has('scale_cuda') && names.has('hwupload_cuda')) return 'cuda';
  if (encoderId === 'h264_vaapi' && names.has('scale_vaapi')) return 'vaapi';
  return 'cpu';
}

function scaleChain(width, height, kind) {
  const w = Math.max(2, width | 0);
  const h = Math.max(2, height | 0);
  if (kind === 'cuda') return `hwupload_cuda,scale_cuda=${w}:${h},hwdownload,format=yuv420p`;
  if (kind === 'vaapi') return `format=nv12,hwupload,scale_vaapi=w=${w}:h=${h},hwdownload,format=yuv420p`;
  return `scale=${w}:${h}`;
}

function previewScaleChain(kind) {
  return `${scaleChain(960, 540, kind)},fps=30`;
}

module.exports = { compositeKind, scaleChain, previewScaleChain };
