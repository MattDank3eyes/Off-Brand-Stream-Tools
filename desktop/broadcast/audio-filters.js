'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const MODEL = path.join(__dirname, 'models', 'rnnoise-sh.rnnn');

function rnnoiseModelPath() {
  if (!MODEL.includes(`${path.sep}app.asar${path.sep}`) && !MODEL.includes('.asar')) {
    try { fs.accessSync(MODEL); return MODEL; } catch { /* copy below */ }
  }
  const dest = path.join(os.tmpdir(), 'ob-rnnoise-sh.rnnn');
  try {
    if (!fs.existsSync(dest)) fs.copyFileSync(MODEL, dest);
  } catch { return MODEL; }
  return dest;
}

function voiceChain(opts) {
  const row = opts || {};
  const parts = [];
  if (row.rnnoise) parts.push(`arnndn=m=${rnnoiseModelPath()}`);
  if (row.gate) parts.push('agate=threshold=-40dB:attack=20:release=250');
  if (row.compressor) parts.push('acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2');
  return parts.join(',');
}

function monitorMode(value) {
  if (value === 'monitor' || value === 'both') return value;
  return 'off';
}

module.exports = { rnnoiseModelPath, voiceChain, monitorMode };
