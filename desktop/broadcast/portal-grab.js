'use strict';
// Holds one hidden window that reads a portal screen or window and emits JPEG frames.
// The window is destroyed on stop, on quit, and when the 5 second watchdog gives up.
const path = require('path');
const { FIRST_FRAME_MS } = require('./ffmpeg-child');
const { setPickKind } = require('./pick-state');
const { portalLogLine } = require('./portal-flight');
const { pipewireLog } = require('./screencast-health');

const grabs = new Set();
let ipcReady = false;
let portalLog = () => {};

function setPortalLog(fn) { portalLog = typeof fn === 'function' ? fn : () => {}; }

function ensureIpc() {
  if (ipcReady) return;
  const { ipcMain } = require('electron');
  ipcMain.on('ob-grab-frame', (event, token, bytes) => {
    for (const grab of grabs) {
      if (grab.token === token && grab.webContentsId === event.sender.id) grab.push(bytes);
    }
  });
  ipcMain.on('ob-grab-fail', (event, token, message) => {
    for (const grab of grabs) {
      if (grab.token === token && grab.webContentsId === event.sender.id) grab.fail(message);
    }
  });
  ipcMain.on('ob-grab-open', (event, token, info) => {
    const row = info && typeof info === 'object' ? info : {};
    portalLog(portalLogLine({
      kind: row.kind,
      code: row.code,
      pickerShown: !!row.pickerShown,
      buffer: row.buffer,
      modifier: row.modifier,
      state: row.state,
    }));
    if (row.state && row.state !== 'picker' && row.state !== 'streaming') {
      portalLog(pipewireLog({ from: row.from || 'streaming', to: row.state, buffer: row.buffer, modifier: row.modifier }));
    }
    for (const grab of grabs) {
      if (grab.token === token && grab.webContentsId === event.sender.id && grab.onOpen) grab.onOpen(row);
    }
  });
  ipcReady = true;
}

function startPortalGrab({ id, width = 1280, height = 720, picker = false, kind = '', replace = false, restore = false, buffer = '' } = {}) {
  const sourceKind = kind === 'screen' || String(id || '').startsWith('screen:') ? 'screen' : 'window';
  const existing = [...grabs].find((grab) => !grab.stopped && grab.kind === sourceKind);
  if (existing && !replace) return existing;
  if (existing) existing.cancel();
  if (!picker && !restore && !/^(screen|window):[A-Za-z0-9:_./-]+$/.test(String(id || ''))) {
    throw new Error('That desktop source id is not usable.');
  }
  setPickKind(sourceKind);
  const { BrowserWindow } = require('electron');
  ensureIpc();
  const token = `g${process.pid}-${Date.now()}-${grabs.size}`;
  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    focusable: false,
    width: 320,
    height: 180,
    webPreferences: {
      preload: path.join(__dirname, '..', 'frame-grab-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  const grab = {
    token,
    kind: sourceKind,
    webContentsId: win.webContents.id,
    stdin: null,
    stopped: false,
    onFrame: null,
    onFail: null,
    push(bytes) {
      const buf = Buffer.from(bytes);
      if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return;
      if (grab.onFrame) grab.onFrame(buf);
      const stdin = grab.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      if (stdin.writableLength > 1500000) return;
      stdin.write(buf);
    },
    fail(message) { if (grab.onFail) grab.onFail(message); },
    pipe(stdin) { grab.stdin = stdin; },
    oneFrame(ms = FIRST_FRAME_MS) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          grab.stop();
          reject(Object.assign(new Error(`No ${sourceKind} frame within ${ms} ms. The portal grab was closed.`), { code: 'PREVIEW_WATCHDOG' }));
        }, ms);
        grab.onFail = (message) => { clearTimeout(timer); grab.stop(); reject(new Error(message)); };
        grab.onFrame = (buf) => { clearTimeout(timer); grab.stop(); resolve(buf); };
      });
    },
    cancel() {
      try { if (!win.isDestroyed()) win.webContents.send('ob-grab-cancel'); } catch { /* the page is already gone */ }
      grab.stop();
    },
    stop() {
      if (grab.stopped) return;
      grab.stopped = true;
      grabs.delete(grab);
      try { if (grab.stdin && !grab.stdin.destroyed) grab.stdin.end(); } catch { /* already closed */ }
      try { if (!win.isDestroyed()) win.destroy(); } catch { /* already closed */ }
    },
  };
  grabs.add(grab);
  const query = {
    token,
    kind: sourceKind,
    w: String(width),
    h: String(height),
    handshake: '8000',
    pickerMs: '60000',
    buffer: buffer === 'memfd' ? 'memfd' : 'dmabuf',
  };
  if (restore && id) {
    query.restore = '1';
    query.id = String(id);
  } else if (picker || !id) query.picker = '1';
  else query.id = String(id);
  try { win.webContents.setBackgroundThrottling(false); } catch { /* this Electron build has no per-window throttle switch */ }
  win.loadFile(path.join(__dirname, '..', 'frame-grab.html'), { query }).catch((e) => grab.fail(e.message));
  return grab;
}

function stopPortalGrabs() {
  for (const grab of [...grabs]) grab.stop();
}

module.exports = { startPortalGrab, stopPortalGrabs, setPortalLog };
