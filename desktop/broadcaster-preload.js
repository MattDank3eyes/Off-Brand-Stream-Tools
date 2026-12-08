'use strict';
const { contextBridge, ipcRenderer } = require('electron');

let previewHandler = null;
let pendingPreview = null;

function reportPreload(error) {
  try {
    ipcRenderer.send('bc-client-error', {
      source: 'preload',
      message: error && error.message ? String(error.message) : String(error || 'preload error'),
      stack: error && error.stack ? String(error.stack) : '',
    });
  } catch { /* a report failure must not take down the bridge */ }
}

function onPortMessage(ev) {
  try {
    const frame = (ev && ev.data) || {};
    ipcRenderer.send('bc-port-alive');
    if (previewHandler) previewHandler(frame);
    else pendingPreview = frame;
  } catch (error) { reportPreload(error); }
}

function listenOnPort(port, onMessage) {
  if (!port || typeof onMessage !== 'function') return;
  if (typeof port.addEventListener === 'function') port.addEventListener('message', onMessage);
  else if (typeof port.on === 'function') port.on('message', onMessage);
  else port.onmessage = onMessage;
  if (typeof port.start === 'function') port.start();
}


const api = {
  load: () => ipcRenderer.invoke('bc-load'),
  go: (opts) => ipcRenderer.invoke('bc-go', opts),
  stop: () => ipcRenderer.invoke('bc-stop'),
  outputSet: (id, enabled) => ipcRenderer.invoke('bc-output', { id, enabled: !!enabled }),
  outputSetting: (output) => ipcRenderer.invoke('bc-output-setting', { output: String(output || '') }),
  customAdd: (row) => ipcRenderer.invoke('bc-custom-add', row || {}),
  customUpdate: (row) => ipcRenderer.invoke('bc-custom-update', row || {}),
  customRemove: (id) => ipcRenderer.invoke('bc-custom-remove', { id }),
  record: (opts) => ipcRenderer.invoke('bc-record', opts),
  stopRecord: () => ipcRenderer.invoke('bc-record-stop'),
  preview: (opts) => ipcRenderer.invoke('bc-preview', opts),
  watchPreview: (opts) => ipcRenderer.invoke('bc-watch-preview', opts),
  stopPreview: () => ipcRenderer.invoke('bc-stop-preview'),
  stopFeed: (kind) => ipcRenderer.invoke('bc-stop-feed', kind),
  pageDesktop: true,
  selfTest: () => ipcRenderer.invoke('bc-self-test'),
  previewDrawn: (line) => ipcRenderer.send('bc-preview-drawn', line),
  previewReport: (sample) => ipcRenderer.send('bc-preview-report', sample),
  onScreenHealth: (fn) => { ipcRenderer.on('bc-screen-health', (_e, info) => fn(info)); },
  screenPref: () => ipcRenderer.invoke('bc-screen-pref'),
  setScreenPref: (forceShm) => ipcRenderer.invoke('bc-screen-pref-set', { forceShm: !!forceShm }),
  restartPortals: () => ipcRenderer.invoke('bc-restart-portals', { confirmed: true }),
  openPreviewPort: () => ipcRenderer.send('bc-open-preview-port'),
  onPreviewFrame: (fn) => {
    previewHandler = fn;
    ipcRenderer.on('bc-preview-frame', (_e, frame) => fn(frame));
    if (pendingPreview) { const frame = pendingPreview; pendingPreview = null; fn(frame); }
  },
  listDesktop: (kind) => ipcRenderer.invoke('bc-list-desktop', kind),
  cancelPick: () => ipcRenderer.invoke('bc-cancel-pick'),
  gameCapture: () => ipcRenderer.invoke('bc-game-capture'),
  openExternal: (url) => ipcRenderer.invoke('bc-open-external', String(url || '')),
  streamInfo: (req) => ipcRenderer.invoke('bc-stream-info', req || {}),
  openAccountLogin: () => ipcRenderer.invoke('bc-open-account-login'),
  openAccountConnect: (url) => ipcRenderer.invoke('bc-open-account-connect', String(url || '')),
  quit: () => ipcRenderer.invoke('bc-quit'),
  openObstcut: () => ipcRenderer.invoke('bc-open-obstcut'),
  clearAccountSession: () => ipcRenderer.invoke('bc-clear-account-session'),
  checkUpdates: () => ipcRenderer.invoke('bc-check-updates'),
  log: (line) => ipcRenderer.send('bc-log', String(line || '').slice(0, 500)),
  preflight: (body) => ipcRenderer.invoke('bc-preflight', body || {}),
  copyDiagnostics: (text) => ipcRenderer.invoke('bc-copy-diagnostics', text),
  applyUpdate: () => ipcRenderer.invoke('bc-apply-update'),
  onUpdate: (fn) => { ipcRenderer.on('bc-update', (_e, info) => fn(info)); },
  painted: () => ipcRenderer.send('bc-painted'),
  onOverlayFrame: (fn) => { ipcRenderer.on('bc-overlay-frame', (_e, frame) => fn(frame)); },
  overlayState: () => ipcRenderer.invoke('bc-overlay-state'),
  overlaySave: (body) => ipcRenderer.invoke('bc-overlay-save', body),
  overlayRefresh: (id) => ipcRenderer.invoke('bc-overlay-refresh', id),
  onStatus: (fn) => { ipcRenderer.on('bc-status', (_e, status) => fn(status)); },
  onDevices: (fn) => { ipcRenderer.on('bc-devices', (_e, payload) => fn(payload)); },
  rememberDevices: (patch) => ipcRenderer.invoke('bc-remember', patch),
  onDemo: (fn) => { ipcRenderer.on('bc-demo', (_e, payload) => fn(payload)); },
  reportError: (event) => ipcRenderer.send('bc-client-error', event || {}),
  sendLogs: () => ipcRenderer.invoke('bc-send-logs'),
};

// The bridge is exposed before any port listener, so a bad port cannot hide window.bc.
try { contextBridge.exposeInMainWorld('bc', api); }
catch (error) { reportPreload(error); }

try {
  ipcRenderer.on('bc-preview-port', (event) => {
    try { listenOnPort(event && event.ports && event.ports[0], onPortMessage); }
    catch (error) { reportPreload(error); }
    try { ipcRenderer.send('bc-port-alive'); } catch (error) { reportPreload(error); }
  });
} catch (error) { reportPreload(error); }
