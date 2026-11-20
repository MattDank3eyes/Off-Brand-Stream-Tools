'use strict';
// Names, roles, and stable ids for USB cameras and capture cards.
// A /dev/videoN path is not an identity: it changes when a device is replugged.
const fs = require('fs');
const path = require('path');

const CHIPS = [
  { usbId: '534d:2109', chip: 'MS2109', role: 'capture-card', product: 'MiraBox Video Capture' },
  { usbId: '534d:2130', chip: 'MS2130', role: 'capture-card', product: 'MiraBox Video Capture' },
  { vendor: '0fd9', chip: 'Elgato', role: 'capture-card', product: 'Elgato Cam Link 4K' },
  { vendor: '07ca', chip: 'AVerMedia', role: 'capture-card', product: 'AVerMedia capture' },
  { usbId: '046d:082d', chip: 'C920', role: 'camera', product: 'HD Pro Webcam C920' },
  { usbId: '046d:085e', chip: 'Brio', role: 'camera', product: 'Logitech Brio' },
];

function blobOf(node) {
  return `${node && node.name || ''} ${node && node.product || ''} ${node && node.idModel || ''} ${node && node.driver || ''}`.toLowerCase();
}

function classifyNode(node) {
  const usbId = String((node && node.usbId) || '').toLowerCase();
  const blob = blobOf(node);
  for (const rule of CHIPS) {
    if (rule.usbId && usbId === rule.usbId) return { ...rule, known: true };
    if (rule.vendor && usbId.startsWith(`${rule.vendor}:`)) return { ...rule, known: true };
  }
  if (/ms2109|\bmirabox\b|macrosilicon/.test(blob)) return { chip: 'MS2109', role: 'capture-card', product: 'MiraBox Video Capture', known: true };
  if (/ms2130/.test(blob)) return { chip: 'MS2130', role: 'capture-card', product: 'MiraBox Video Capture', known: true };
  if (/elgato|cam ?link|game capture/.test(blob)) return { chip: 'Elgato', role: 'capture-card', product: 'Elgato Cam Link 4K', known: true };
  if (/avermedia|live gamer/.test(blob)) return { chip: 'AVerMedia', role: 'capture-card', product: 'AVerMedia capture', known: true };
  if (/c920/.test(blob)) return { chip: 'C920', role: 'camera', product: 'HD Pro Webcam C920', known: true };
  if (/\bbrio\b/.test(blob)) return { chip: 'Brio', role: 'camera', product: 'Logitech Brio', known: true };
  return { chip: '', role: 'video', product: '', known: false };
}

function productLabel(node, classified) {
  const product = String((node && (node.idModel || node.product)) || '').trim();
  if (product && !/^usb video$/i.test(product)) {
    const head = product.split(':')[0].trim();
    if (head && !/^\/dev\/video\d+$/i.test(head)) return head;
  }
  if (classified && classified.product) return classified.product;
  const name = String((node && node.name) || '').split(':')[0].trim();
  if (name && !/^video\d+$/i.test(name) && !/^\/dev\/video\d+$/i.test(name)) return name;
  return 'Video device';
}

function isSixty(fps) {
  const n = Number(fps);
  return Math.abs(n - 60) < 0.011 || Math.abs(n - 59.94) < 0.02;
}

function isThirty(fps) {
  const n = Number(fps);
  return Math.abs(n - 30) < 0.5 && !isSixty(n);
}

function studioSize(mode) {
  if (!mode || mode.stepwise) return false;
  const hd = (mode.width === 1920 && mode.height === 1080) || (mode.width === 1280 && mode.height === 720);
  return hd && (isSixty(mode.fps) || isThirty(mode.fps));
}

function supportsStudio(modes) {
  return (modes || []).some((mode) => studioSize(mode) && (mode.ffmpegFormat === 'mjpeg' || mode.ffmpegFormat === 'yuyv422' || mode.ffmpegFormat === 'nv12' || mode.ffmpegFormat === 'bgr24' || mode.fourcc === 'MJPG' || mode.fourcc === 'YUYV' || mode.fourcc === 'NV12' || mode.fourcc === 'BGR3'));
}

function stableDeviceId(node) {
  if (!node) return '';
  if (node.byId) return `by-id:${node.byId}`;
  const usbId = String(node.usbId || '').toLowerCase();
  const serial = String(node.serial || '').trim();
  if (usbId && serial) return `usb:${usbId}:${serial}`;
  if (usbId) return `usb:${usbId}`;
  return '';
}

const SIZE_ORDER = [
  { width: 1920, height: 1080, fps: 60 },
  { width: 1920, height: 1080, fps: 30 },
  { width: 1280, height: 720, fps: 60 },
  { width: 1280, height: 720, fps: 30 },
];

function findListed(modes, format, size) {
  return (modes || []).find((mode) => mode && !mode.stepwise && mode.ffmpegFormat === format && mode.width === size.width && mode.height === size.height && (size.fps === 60 ? isSixty(mode.fps) : isThirty(mode.fps)));
}

function bgrFrom(mode) {
  const { finish } = require('./v4l2');
  return finish({
    fourcc: 'BGR3', ffmpegFormat: 'bgr24', emulated: true, stepwise: false,
    width: mode.width, height: mode.height, fps: mode.fps,
  });
}

function pickBestMode(node) {
  const modes = (node && node.modes) || [];
  const role = node && node.role;
  if (role === 'capture-card') {
    for (const size of SIZE_ORDER) {
      const src = findListed(modes, 'mjpeg', size);
      if (src) return { mode: bgrFrom(src), reason: `The capture card opens as BGR3 through libv4l2 at ${size.height === 1080 ? '1080p' : '720p'}${size.fps}.` };
    }
    for (const format of ['yuyv422', 'nv12']) {
      for (const size of SIZE_ORDER) {
        const src = findListed(modes, format, size);
        if (src) return { mode: src, reason: `No MJPEG mode at 720p or 1080p was listed. ${format === 'nv12' ? 'NV12' : 'YUYV'} is the fallback.` };
      }
    }
    return { mode: null, reason: 'This capture card has no 720p or 1080p mode at 30 or 60 fps.' };
  }
  for (const format of ['mjpeg', 'yuyv422', 'nv12']) {
    for (const size of SIZE_ORDER) {
      const src = findListed(modes, format, size);
      if (!src) continue;
      const fallback = format === 'mjpeg' ? '' : ` No MJPEG mode at 720p or 1080p was listed. ${format === 'nv12' ? 'NV12' : 'YUYV'} is the fallback.`;
      return { mode: src, reason: `${size.height === 1080 ? '1080p' : '720p'}${size.fps} ${format === 'mjpeg' ? 'MJPEG' : format} is the camera default.${fallback}` };
    }
  }
  return { mode: null, reason: 'This camera has no 720p or 1080p mode at 30 or 60 fps.' };
}

function pickerModes(node) {
  const modes = (node && node.modes) || [];
  if (node && node.role === 'capture-card') {
    const emu = [];
    for (const size of SIZE_ORDER) {
      const src = findListed(modes, 'mjpeg', size);
      if (src) emu.push(bgrFrom(src));
    }
    if (emu.length) return emu;
  }
  const preferred = (node && node.role === 'capture-card') ? ['yuyv422', 'nv12'] : ['mjpeg', 'yuyv422', 'nv12'];
  const out = [];
  for (const format of preferred) {
    if (format !== 'mjpeg' && out.some((mode) => mode.ffmpegFormat === 'mjpeg' || mode.ffmpegFormat === 'bgr24')) break;
    for (const size of SIZE_ORDER) {
      const src = findListed(modes, format, size);
      if (src) out.push(src);
    }
    if (format === 'mjpeg' && out.length) break;
  }
  return out;
}

function indexById({ readdirSync = fs.readdirSync, readlinkSync = fs.readlinkSync } = {}) {
  const dir = '/dev/v4l/by-id';
  const map = new Map();
  let names = [];
  try { names = readdirSync(dir); } catch { return map; }
  for (const name of names) {
    let target = '';
    try { target = readlinkSync(path.join(dir, name)); } catch { continue; }
    const abs = path.resolve(dir, target);
    if (!map.has(abs)) map.set(abs, path.join(dir, name));
  }
  return map;
}

function emptyMemory() {
  return {
    cardId: '', cameraId: '', micId: '', desktopId: '', sampleRate: 48000, channels: 2, roles: {}, done: false, tip: false,
    cardVolume: 100, micVolume: 100, desktopVolume: 100,
    cardMuted: false, micMuted: false, desktopMuted: false,
    cardOffsetMs: 0, micOffsetMs: 0, desktopOffsetMs: 0,
    micFilters: { rnnoise: false, gate: false, compressor: false, monitor: 'off' },
  };
}

function volumeOf(value, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, n));
}

function rememberChoice(memory, patch) {
  const next = { ...emptyMemory(), ...(memory || {}), roles: { ...((memory && memory.roles) || {}) } };
  if (patch && patch.cardId != null) next.cardId = String(patch.cardId || '');
  if (patch && patch.cameraId != null) next.cameraId = String(patch.cameraId || '');
  if (patch && patch.micId != null) next.micId = String(patch.micId || '');
  if (patch && patch.desktopId != null) next.desktopId = String(patch.desktopId || '');
  if (patch && patch.sampleRate != null) next.sampleRate = Number(patch.sampleRate) === 44100 ? 44100 : 48000;
  if (patch && patch.channels != null) next.channels = Number(patch.channels) === 1 ? 1 : 2;
  if (patch && patch.cardVolume != null) next.cardVolume = volumeOf(patch.cardVolume, next.cardVolume);
  if (patch && patch.micVolume != null) next.micVolume = volumeOf(patch.micVolume, next.micVolume);
  if (patch && patch.desktopVolume != null) next.desktopVolume = volumeOf(patch.desktopVolume, next.desktopVolume);
  if (patch && patch.cardMuted != null) next.cardMuted = !!patch.cardMuted;
  if (patch && patch.micMuted != null) next.micMuted = !!patch.micMuted;
  if (patch && patch.desktopMuted != null) next.desktopMuted = !!patch.desktopMuted;
  if (patch && patch.cardOffsetMs != null) next.cardOffsetMs = Math.max(-2000, Math.min(2000, Math.round(Number(patch.cardOffsetMs) || 0)));
  if (patch && patch.micOffsetMs != null) next.micOffsetMs = Math.max(-2000, Math.min(2000, Math.round(Number(patch.micOffsetMs) || 0)));
  if (patch && patch.desktopOffsetMs != null) next.desktopOffsetMs = Math.max(-2000, Math.min(2000, Math.round(Number(patch.desktopOffsetMs) || 0)));
  if (patch && patch.micFilters && typeof patch.micFilters === 'object') {
    const filters = patch.micFilters;
    next.micFilters = {
      rnnoise: !!filters.rnnoise,
      gate: !!filters.gate,
      compressor: !!filters.compressor,
      monitor: filters.monitor === 'both' || filters.monitor === 'monitor' ? filters.monitor : 'off',
    };
  }
  if (patch && patch.done != null) next.done = !!patch.done;
  if (patch && patch.tip != null) next.tip = !!patch.tip;
  if (patch && patch.stableId && (patch.role === 'capture-card' || patch.role === 'camera')) next.roles[patch.stableId] = patch.role;
  return next;
}

function isWebcam(dev) {
  if (!dev) return false;
  if (dev.role === 'camera' || dev.chip === 'C920' || dev.chip === 'Brio') return true;
  return /webcam|\bc920\b|\bbrio\b|integrated camera/i.test(`${dev.friendly || ''} ${dev.product || ''} ${dev.name || ''}`);
}

function captureCardChoices(rows) {
  return (rows || []).filter((d) => d && d.role === 'capture-card' && !isWebcam(d) && d.selectable !== false && !d.hidden && !d.disconnected);
}

function mergeDisconnected(previous, next, memory) {
  const seen = new Set((next || []).map((d) => d.stableId).filter(Boolean));
  const keepIds = new Set([memory && memory.cardId, memory && memory.cameraId].filter(Boolean));
  const gone = [];
  for (const old of previous || []) {
    if (!old || !old.stableId || old.hidden || old.metadata) continue;
    if (seen.has(old.stableId) || !keepIds.has(old.stableId)) continue;
    gone.push({ ...old, disconnected: true, selectable: false, skipReason: 'Disconnected' });
  }
  return (next || []).map((d) => ({ ...d, disconnected: false })).concat(gone);
}

module.exports = {
  CHIPS, classifyNode, productLabel, supportsStudio, stableDeviceId, pickBestMode, pickerModes,
  indexById, emptyMemory, rememberChoice, mergeDisconnected, studioSize, isWebcam, captureCardChoices,
};
