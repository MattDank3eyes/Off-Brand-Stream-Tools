'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('grab', {
  send(token, bytes) { ipcRenderer.send('ob-grab-frame', token, bytes); },
  fail(token, message) { ipcRenderer.send('ob-grab-fail', token, String(message || 'grab failed')); },
  opened(token, info) { ipcRenderer.send('ob-grab-open', token, info || {}); },
  onCancel(fn) { ipcRenderer.on('ob-grab-cancel', () => fn()); },
});
