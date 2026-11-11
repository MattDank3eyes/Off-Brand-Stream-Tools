'use strict';
// Text Matt can paste back. Device names and listed modes only.
// Stream URLs, stream keys, and account tokens are never copied in.

function diagnosticReport(machine, { alpha = '' } = {}) {
  const m = machine || {};
  const lines = [];
  lines.push(`Off-Brand Stream Tools broadcaster alpha ${alpha || 'unknown'}`);
  lines.push('This report has no stream URL, stream key, or account token.');
  const ff = m.ffmpeg || {};
  lines.push(ff.version
    ? `ffmpeg ${ff.version} at ${ff.path || 'unknown path'}. PipeWire input ${ff.pipewire ? 'is' : 'is not'} in this ffmpeg.`
    : `ffmpeg was not found. ${ff.error || ''}`.trim());
  const way = m.wayland || {};
  lines.push(`Desktop capture: ${way.blocker || 'no Wayland note was recorded.'}`);
  lines.push('USB capture cards are not blocked by the Wayland desktop limitation.');
  const session = m.session || {};
  if (session.limitation) lines.push(`Session: ${session.limitation}`);
  lines.push(`Video listing: ${(m.videoNotes || []).join(' ') || 'no enumerator note.'}`);
  const devices = m.captureDevices || [];
  if (!devices.length) lines.push('No /dev/video node was found.');
  for (const d of devices) {
    const title = [d.product, d.name].filter(Boolean).join(' · ');
    lines.push(`${d.path}  ${title}  capture=${d.capture ? 'yes' : 'no'} selectable=${d.selectable ? 'yes' : 'no'} tool=${d.tool || 'none'}`);
    if (d.skipReason) lines.push(`  skipped: ${d.skipReason}`);
    if (d.probeError) lines.push(`  probe: ${d.probeError}`);
    if (!(d.modes || []).length) lines.push('  no modes listed');
    for (const mode of d.modes || []) lines.push(`  ${mode.selectable === false ? 'not selectable' : 'selectable'}: ${mode.label}`);
  }
  lines.push('Audio:');
  for (const note of m.audioNotes || []) lines.push(`  ${note}`);
  const audio = m.audioDevices || [];
  if (!audio.length) lines.push('  no audio source was listed');
  for (const a of audio) {
    lines.push(`  ${a.selectable ? 'selectable' : 'not selectable'} ${a.label}${a.reason ? ` — ${a.reason}` : ''}`);
  }
  const gpu = m.gpu;
  if (gpu) {
    const names = (gpu.gpus || []).map((g) => g.name).filter(Boolean);
    lines.push(`GPU: ${names.join(', ') || 'no name printed'}`);
    if (gpu.smiError) lines.push(gpu.smiError);
    if (gpu.note) lines.push(gpu.note);
  }
  return lines.join('\n');
}

module.exports = { diagnosticReport };
