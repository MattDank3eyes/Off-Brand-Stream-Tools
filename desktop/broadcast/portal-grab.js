'use strict';
// Holds one hidden window that reads a portal screen or window and emits JPEG frames.
// The window is destroyed on stop, on quit, and when the 5 second watchdog gives up.
const path = require('path');
const { FIRST_FRAME_MS } = require('./ffmpeg-child');
const { setPickKind } = require('./pick-state');

const grabs = new Set();
let ipcReady = false;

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
  ipcReady = true;
}

function startPortalGrab({ id, width = 1280, height = 720, picker = false, kind = '' } = {}) {
  const sourceKind = kind === 'screen' || String(id || '').startsWith('screen:') ? 'screen' : 'window';
  if (!picker && !/^(screen|window):[A-Za-z0-9:_./-]+$/.test(String(id || ''))) {
    throw new Error('That desktop source id is not usable.');
  }
  setPickKind(sourceKind);
  const { BrowserWindow } = require('electron');
  ensureIpc();
  const token = `g${process.pid}-${Date.now()}-${grabs.size}`;
  const win = new BrowserWindow({
    show: false,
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
  const query = picker
    ? { token, picker: '1', kind: sourceKind, w: String(width), h: String(height), timeout: '20000' }
    : { token, id: String(id || ''), kind: sourceKind, w: String(width), h: String(height), timeout: '8000' };
  win.loadFile(path.join(__dirname, '..', 'frame-grab.html'), { query }).catch((e) => grab.fail(e.message));
  return grab;
}

function stopPortalGrabs() {
  for (const grab of [...grabs]) grab.stop();
}

module.exports = { startPortalGrab, stopPortalGrabs };
