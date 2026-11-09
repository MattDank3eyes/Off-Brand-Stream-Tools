'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bc', {
  load: () => ipcRenderer.invoke('bc-load'),
  go: (opts) => ipcRenderer.invoke('bc-go', opts),
  stop: () => ipcRenderer.invoke('bc-stop'),
  preview: (opts) => ipcRenderer.invoke('bc-preview', opts),
  copyDiagnostics: (text) => ipcRenderer.invoke('bc-copy-diagnostics', text),
  painted: () => ipcRenderer.send('bc-painted'),
  onStatus: (fn) => { ipcRenderer.on('bc-status', (_e, status) => fn(status)); },
  onDemo: (fn) => { ipcRenderer.on('bc-demo', (_e, payload) => fn(payload)); },
});
