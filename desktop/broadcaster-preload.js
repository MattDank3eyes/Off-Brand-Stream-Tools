'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bc', {
  load: () => ipcRenderer.invoke('bc-load'),
  go: (opts) => ipcRenderer.invoke('bc-go', opts),
  stop: () => ipcRenderer.invoke('bc-stop'),
  preview: (opts) => ipcRenderer.invoke('bc-preview', opts),
  watchPreview: (opts) => ipcRenderer.invoke('bc-watch-preview', opts),
  stopPreview: () => ipcRenderer.invoke('bc-stop-preview'),
  selfTest: () => ipcRenderer.invoke('bc-self-test'),
  previewDrawn: (line) => ipcRenderer.send('bc-preview-drawn', line),
  previewReport: (sample) => ipcRenderer.send('bc-preview-report', sample),
  onPreviewFrame: (fn) => { ipcRenderer.on('bc-preview-frame', (_e, frame) => fn(frame)); },
  listDesktop: (kind) => ipcRenderer.invoke('bc-list-desktop', kind),
  copyDiagnostics: (text) => ipcRenderer.invoke('bc-copy-diagnostics', text),
  applyUpdate: () => ipcRenderer.invoke('bc-apply-update'),
  onUpdate: (fn) => { ipcRenderer.on('bc-update', (_e, info) => fn(info)); },
  painted: () => ipcRenderer.send('bc-painted'),
  onStatus: (fn) => { ipcRenderer.on('bc-status', (_e, status) => fn(status)); },
  onDemo: (fn) => { ipcRenderer.on('bc-demo', (_e, payload) => fn(payload)); },
});
