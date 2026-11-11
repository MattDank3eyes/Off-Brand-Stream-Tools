'use strict';
// Read the NVIDIA driver only if it is already on the machine. This does not install
// a driver, a package, or a kernel module, and it does not confirm a laptop model.
const fs = require('fs');
const { exec } = require('./portal');

const AV1_NOTE = 'AV1 encoding is not used. RTX 20-series NVENC cannot encode AV1. The Rumble send is one H.264 stream. h264_nvenc is used only when that encoder actually opens.';
const UNVERIFIED = 'A reported RTX 2080 Ti in a 2020 Razer laptop is not confirmed by this probe. The name below is whatever this machine printed, or nothing if the driver tool was absent.';

function parseNvidiaSmi(text) {
  const gpus = [];
  for (const line of String(text || '').split('\n')) {
    const parts = line.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    if (/name/i.test(parts[0]) && /driver/i.test(parts[1])) continue;
    gpus.push({ name: parts[0].slice(0, 120), driver: parts[1].slice(0, 40) });
  }
  return gpus;
}

async function describeGpu({ platform = process.platform, env = process.env, run = exec, exists = fs.existsSync, readFileSync = fs.readFileSync } = {}) {
  const out = { executed: false, gpus: [], driverFile: '', smiError: '', av1: AV1_NOTE, note: UNVERIFIED };
  if (platform !== 'linux' && platform !== 'win32') {
    out.smiError = 'NVIDIA detection was not run on this operating system.';
    return out;
  }
  if (exists('/proc/driver/nvidia/version')) {
    try {
      out.driverFile = String(readFileSync('/proc/driver/nvidia/version', 'utf8')).split('\n')[0].slice(0, 200);
      out.executed = true;
    } catch { /* unreadable */ }
  }
  try {
    const q = await run('nvidia-smi', ['--query-gpu=name,driver_version', '--format=csv,noheader'], env, 4000);
    out.executed = true;
    out.gpus = parseNvidiaSmi(q.out || '');
    if (!out.gpus.length) out.smiError = ((q.err || q.out || 'nvidia-smi printed no GPU name').trim()).slice(0, 200);
  } catch (e) {
    out.smiError = e.code === 'ENOENT'
      ? 'nvidia-smi is not on PATH. This app did not install a driver. h264_nvenc is still probed by opening it.'
      : `nvidia-smi failed (${e.message}). h264_nvenc is still probed by opening it.`;
  }
  return out;
}

module.exports = { AV1_NOTE, UNVERIFIED, parseNvidiaSmi, describeGpu };
