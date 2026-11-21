'use strict';
// One offscreen browser per overlay layer. Frames come from paint events at the
// program rate (capped at 60). Hidden layers stop painting. There is no capturePage
// loop: that call blocks the main process on an offscreen window.
const path = require('path');
const { BrowserWindow, ipcMain } = require('electron');

const DEFAULT_CSS = 'html,body{background:transparent!important}';
const WIDGET_FILL_CSS = 'html,body{width:100%!important;height:100%!important;overflow:hidden!important}.zone{left:0!important;top:0!important;width:100%!important;height:100%!important}';
const windows = new Map();
const pcmRings = new Map();
const audioMeters = new Map();

function isOverlaySender(event) {
  try { return !!(event && event.sender && event.sender._obstOverlay); } catch { return false; }
}

let audioHooked = false;
function hookAudio() {
  if (audioHooked) return;
  audioHooked = true;
  ipcMain.on('bc-overlay-pcm', (event, msg) => {
    if (!isOverlaySender(event) || !msg) return;
    const id = event.sender._obstLayerId;
    if (!id) return;
    const bytes = Buffer.from(msg.pcm || []);
    if (bytes.length < 2) return;
    const prev = pcmRings.get(id) || Buffer.alloc(0);
    const next = Buffer.concat([prev, bytes]);
    pcmRings.set(id, next.length > 48000 * 2 ? next.subarray(next.length - 48000 * 2) : next);
    let sum = 0;
    const n = Math.floor(bytes.length / 2);
    for (let i = 0; i < n; i++) {
      const s = bytes.readInt16LE(i * 2);
      sum += s * s;
    }
    const rms = Math.sqrt(sum / Math.max(1, n)) / 32768;
    const meter = audioMeters.get(id) || { chunks: 0, rms: 0 };
    meter.chunks += 1;
    meter.rms = rms;
    meter.at = Date.now();
    audioMeters.set(id, meter);
  });
}

function startLayer(layer, { fps = 30 } = {}) {
  hookAudio();
  stopLayer(layer.id);
  if (!layer.visible && layer.shutdownWhenHidden) return null;
  const width = Math.max(16, Math.min(1920, Math.round(layer.pageW || layer.w || 1920)));
  const height = Math.max(16, Math.min(1080, Math.round(layer.pageH || layer.h || 1080)));
  const win = new BrowserWindow({
    width, height, show: false, frame: false, transparent: true, backgroundColor: '#00000000', skipTaskbar: true,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      sandbox: false,
      contextIsolation: false,
      nodeIntegration: false,
      preload: path.join(__dirname, '..', 'overlay-preload.js'),
      additionalArguments: [`--obst-layer=${String(layer.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`],
    },
  });
  win.webContents._obstOverlay = true;
  win.webContents._obstLayerId = layer.id;
  const rate = Math.max(1, Math.min(60, fps | 0 || 30));
  try { win.webContents.setFrameRate(layer.visible === false ? 1 : rate); } catch { /* ignore */ }
  const state = { id: layer.id, win, bgra: null, sw: width, sh: height, css: '', url: String(layer.url || ''), w: width, h: height, rate };
  win.webContents.on('paint', (_event, _dirty, image) => {
    if (!image || image.isEmpty()) return;
    const size = image.getSize();
    if (!size.width || !size.height) return;
    const bmp = image.toBitmap();
    if (!bmp || bmp.length < size.width * size.height * 4) return;
    state.sw = size.width;
    state.sh = size.height;
    state.bgra = Buffer.from(bmp);
    state.premultiplied = true;
  });
  const clearBacking = () => {
    try { win.setBackgroundColor('#00000000'); } catch { /* ignore */ }
    try {
      if (typeof win.webContents.setBackgroundColor === 'function') win.webContents.setBackgroundColor('#00000000');
    } catch { /* WebContents.setBackgroundColor is not on every Electron build */ }
  };
  win.webContents.on('did-finish-load', () => {
    process.stdout.write(`overlay loaded ${layer.id}\n`);
    clearBacking();
    applyCss(state, widgetCss(layer));
    applyAudio(state, layer);
    try { win.webContents.startPainting(); } catch { /* already painting */ }
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    process.stdout.write(`overlay fail ${layer.id} ${code} ${String(desc || '').slice(0, 80)}\n`);
  });
  windows.set(layer.id, state);
  clearBacking();
  if (/^https?:\/\//i.test(state.url)) win.loadURL(state.url).catch(() => {});
  try { win.webContents.startPainting(); } catch { /* already painting */ }
  if (layer.visible === false) {
    try { win.webContents.stopPainting(); } catch { /* ignore */ }
  }
  return state;
}

function widgetCss(layer) {
  const url = String(layer && layer.url || '');
  const fill = !!(layer && (layer.builtinId || /[?&]only=/.test(url)));
  return (fill ? WIDGET_FILL_CSS : '') + String(layer && layer.css || '');
}

function applyCss(state, css) {
  const extra = String(css || '');
  const text = DEFAULT_CSS + (extra ? '\n' + extra : '');
  if (!state || state.css === text) return;
  state.css = text;
  if (!state.win || state.win.isDestroyed()) return;
  state.win.webContents.insertCSS(text).catch(() => {});
}

function applyAudio(state, layer) {
  if (!state || !state.win || state.win.isDestroyed()) return;
  const muted = !!(layer && (layer.muted || Number(layer.volume) === 0 || layer.visible === false));
  const volume = Math.max(0, Math.min(1, Number(layer && layer.volume != null ? layer.volume : 100) / 100));
  try { state.win.webContents.setAudioMuted(muted); } catch { /* ignore */ }
  try { state.win.webContents.send('bc-overlay-gain', { volume, muted }); } catch { /* preload not ready */ }
  const js = `document.querySelectorAll('audio,video').forEach((el)=>{ el.volume=${volume}; el.muted=${muted}; });`;
  state.win.webContents.executeJavaScript(js).catch(() => {});
}

function updateLayer(layer, opts) {
  const state = windows.get(layer.id);
  if (!state || state.win.isDestroyed()) return startLayer(layer, opts);
  const width = Math.max(16, Math.min(1920, Math.round(layer.pageW || layer.w || 1920)));
  const height = Math.max(16, Math.min(1080, Math.round(layer.pageH || layer.h || 1080)));
  if (state.url !== String(layer.url || '') || state.w !== width || state.h !== height) return startLayer(layer, opts);
  applyCss(state, widgetCss(layer));
  applyAudio(state, layer);
  const rate = Math.max(1, Math.min(60, (opts && opts.fps) || state.rate || 30));
  if (layer.visible === false) {
    try { state.win.webContents.setFrameRate(1); } catch { /* ignore */ }
    try { state.win.webContents.stopPainting(); } catch { /* ignore */ }
    if (layer.shutdownWhenHidden) stopLayer(layer.id);
  } else {
    try { state.win.webContents.setFrameRate(rate); } catch { /* ignore */ }
    try { state.win.webContents.startPainting(); } catch { /* ignore */ }
  }
  return state;
}

function refreshLayer(id) {
  const state = windows.get(id);
  if (state && !state.win.isDestroyed()) state.win.webContents.reload();
}

function stopLayer(id) {
  const state = windows.get(id);
  if (!state) return;
  windows.delete(id);
  pcmRings.delete(id);
  if (!state.win.isDestroyed()) state.win.destroy();
}

function stopAll() {
  for (const id of [...windows.keys()]) stopLayer(id);
}

function snapshots() {
  const out = [];
  for (const state of windows.values()) {
    if (!state.bgra) continue;
    out.push({ id: state.id, bgra: state.bgra, sw: state.sw, sh: state.sh, premultiplied: state.premultiplied !== false });
  }
  return out;
}

function audioLevel(id) {
  return audioMeters.get(id) || { chunks: 0, rms: 0 };
}

function takeMixedPcm(bytes, layers) {
  const out = Buffer.alloc(bytes);
  const samples = Math.floor(bytes / 2);
  for (const layer of layers || []) {
    if (!layer || layer.muted || layer.visible === false || Number(layer.volume) === 0) continue;
    const ring = pcmRings.get(layer.id);
    if (!ring || ring.length < bytes) continue;
    const gain = Math.max(0, Math.min(1, Number(layer.volume) / 100));
    for (let i = 0; i < samples; i++) {
      const s = ring.readInt16LE(i * 2);
      const mixed = out.readInt16LE(i * 2) + Math.round(s * gain);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, mixed)), i * 2);
    }
    pcmRings.set(layer.id, ring.subarray(bytes));
  }
  return out;
}

module.exports = {
  startLayer, updateLayer, refreshLayer, stopLayer, stopAll, snapshots, audioLevel, takeMixedPcm,
};
