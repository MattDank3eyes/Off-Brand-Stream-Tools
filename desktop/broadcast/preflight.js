'use strict';
// Checklist that runs before Go Live. It opens devices and handshakes each
// enabled ingest. It never sends a publish command and never starts the encode.

const fs = require('fs');
const { spawn } = require('child_process');

function runTimed(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, timeoutMs);
    const take = (chunk) => { text = (text + chunk.toString()).slice(-4000); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', () => { clearTimeout(timer); resolve({ code: 127, text }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, text }); });
  });
}

function framesSeen(text) {
  const marks = [...String(text || '').matchAll(/frame=\s*(\d+)/g)];
  return marks.length ? Number(marks[marks.length - 1][1]) : 0;
}

async function openListedDevice(device) {
  const name = (device && device.name) || 'Device';
  const id = device && device.id;
  if (!device || !device.path) return { opened: false, id, name };
  const args = ['-hide_banner', '-loglevel', 'info', '-progress', 'pipe:1', '-t', '1', '-f', 'v4l2', '-i', device.path, '-f', 'null', '-'];
  const result = await runTimed(args, 6000);
  const fps = framesSeen(result.text);
  return {
    opened: result.code === 0 && fps > 0,
    id,
    name,
    width: device.width || 0,
    height: device.height || 0,
    fps,
    wantedFps: device.wantedFps || device.fps || 0,
  };
}

async function openEncoderProbe() {
  const nv = await runTimed(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=256x144:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-'], 8000);
  if (nv.code === 0) return { opened: true, encoder: 'h264_nvenc', fallback: false };
  const software = await runTimed(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=256x144:d=0.2', '-c:v', 'libx264', '-preset', 'veryfast', '-f', 'null', '-'], 8000);
  if (software.code === 0) return { opened: true, encoder: 'libx264', fallback: true };
  return { opened: false };
}

function item(id, name, status, detail, fix) {
  return { id, name, status, detail, fix: fix || '' };
}

function judgeDevice(row) {
  const name = (row && row.name) || 'Device';
  const id = 'device:' + ((row && row.id) || 'missing');
  if (!row || !row.opened) return item(id, name, 'fail', 'Could not open this device.', 'Check the cable and pick another mode.');
  const fps = Number(row.fps) || 0;
  const want = Number(row.wantedFps) || fps;
  const detail = `${row.width}x${row.height} at ${fps} fps`;
  if (want && fps + 0.01 < want * 0.8) return item(id, name, 'warn', detail, 'The device is slower than the mode you picked.');
  return item(id, name, 'pass', detail, '');
}

function judgeMic(row) {
  const name = (row && row.name) || 'Microphone';
  const id = 'mic:' + ((row && row.id) || 'missing');
  if (!row || !row.opened) return item(id, name, 'fail', 'Could not open this microphone.', 'Pick another input in the mixer.');
  if (!row.signal) return item(id, name, 'warn', 'No signal.', 'Speak into the mic or raise the gain.');
  return item(id, name, 'pass', 'Signal present.', '');
}

function judgeEncoder(row) {
  if (!row || !row.opened) return item('encoder', 'Encoder', 'fail', 'NVENC and x264 both failed to open.', 'Install ffmpeg with libx264.');
  if (row.fallback) return item('encoder', 'Encoder', 'warn', `Opened ${row.encoder} after NVENC did not open.`, 'Software H.264 is in use.');
  return item('encoder', 'Encoder', 'pass', `Opened ${row.encoder}.`, '');
}

function judgeDisk(bytes) {
  const need = 1024 * 1024 * 1024;
  if (bytes == null) return item('disk', 'Recording disk', 'warn', 'Could not read free space.', 'Check the recordings folder.');
  if (bytes < need) return item('disk', 'Recording disk', 'fail', `${Math.round(bytes / 1e6)} MB free.`, 'Free some space before recording.');
  return item('disk', 'Recording disk', 'pass', `${(bytes / 1e9).toFixed(1)} GB free.`, '');
}

function judgeBandwidth(measuredBps, totalKbps) {
  const need = Math.round((Number(totalKbps) || 0) * 1000 * 1.2);
  if (measuredBps == null) return item('bandwidth', 'Upload', 'warn', 'Upload was not measured.', 'Compare your uplink with the total bitrate of the enabled outputs.');
  if (need && measuredBps < need) {
    return item('bandwidth', 'Upload', 'warn', `Measured ${Math.round(measuredBps / 1000)} kbps. Enabled outputs need about ${Math.round(need / 1000)} kbps.`, 'Lower the bitrate or disable an output.');
  }
  return item('bandwidth', 'Upload', 'pass', `Measured ${Math.round(measuredBps / 1000)} kbps for ${totalKbps} kbps of outputs.`, '');
}

function judgeOutput(out) {
  const name = out.label || out.id || 'Output';
  const id = 'output:' + (out.id || name);
  if (out.handshake) return item(id, name, 'pass', 'Handshake completed. Nothing was published.', '');
  return item(id, name, 'fail', out.detail || 'Handshake failed.', 'Check the URL and that the ingest is up. This check does not publish.');
}

async function runPreflight(input, probes) {
  const body = input || {};
  const p = probes || {};
  const items = [];
  const devices = body.devices || [];
  const mics = body.mics || [];
  if (!devices.length) items.push(item('devices', 'Cameras and capture cards', 'warn', 'None enabled.', 'Turn on a camera or capture card to check it.'));
  for (const device of devices) items.push(judgeDevice(await p.openDevice(device)));
  if (!mics.length) items.push(item('mics', 'Microphones', 'warn', 'None enabled.', 'Pick a microphone to check for signal.'));
  for (const mic of mics) items.push(judgeMic(await p.micSignal(mic)));
  items.push(judgeEncoder(await p.openEncoder(body.encoder || {})));
  const free = await p.diskFree(body.recordDir || '.');
  items.push(judgeDisk(free));
  const outputs = body.outputs || [];
  const totalKbps = outputs.reduce((sum, out) => sum + (Number(out.videoKbps) || 0) + (Number(out.audioKbps) || 160), 0);
  const measured = await p.bandwidth(totalKbps);
  items.push(judgeBandwidth(measured == null ? null : measured.measuredBps, totalKbps));
  if (!outputs.length) items.push(item('outputs', 'Outputs', 'warn', 'No destination is enabled.', 'Turn on each place you plan to send.'));
  for (const out of outputs) {
    let handshake = false;
    let detail = '';
    try {
      const result = await p.handshake(out.target || out);
      handshake = !!(result && result.ok);
      detail = (result && result.detail) || '';
    } catch (err) {
      detail = (err && err.message) || 'Handshake failed.';
    }
    items.push(judgeOutput({ ...out, handshake, detail }));
  }
  const log = items.map((row) => `preflight ${row.id} ${row.status} ${row.detail}`).join('\n');
  return { items, ok: items.every((row) => row.status !== 'fail'), log };
}

function diskFreeBytes(dir) {
  try {
    const stat = fs.statfsSync(dir || '.');
    return stat.bavail * stat.bsize;
  } catch {
    return null;
  }
}

module.exports = { runPreflight, judgeDevice, judgeBandwidth, diskFreeBytes, openListedDevice, openEncoderProbe };
