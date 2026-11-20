'use strict';
// One owner for cameras, capture cards, and the desktop.
// Wayland screen and window go through the portal. A busy V4L2 node is not opened twice.
const { waylandSession } = require('./session');

const CAMERA_BUSY = 'Camera is in use by another app (e.g. OBS). Close it there, then click Retry.';

function explainCaptureFailure(source, text) {
  const raw = String(text || '');
  if ((source === 'camera' || source === 'capture') && /Device or resource busy|\bEBUSY\b/i.test(raw)) {
    return {
      code: 'EBUSY',
      message: source === 'camera'
        ? CAMERA_BUSY
        : 'That capture card is in use by another app. Close it there, then try again.',
    };
  }
  if (/No such device|Input\/output error|nodata/i.test(raw)) {
    return { code: 'DEVICE_LOST', message: 'The capture device stopped. The encode has ended and the device is not held open.' };
  }
  return { code: 'CAPTURE', message: raw.trim().slice(0, 400) || 'Capture failed.' };
}

function screenBackend(env = process.env) {
  return waylandSession(env) ? 'portal' : 'x11';
}

function createDeviceOwner() {
  const open = new Set();
  return {
    holds(devicePath) { return open.has(devicePath); },
    claim(devicePath) {
      if (!devicePath) return () => {};
      if (open.has(devicePath)) {
        const err = new Error(CAMERA_BUSY);
        err.code = 'EBUSY';
        throw err;
      }
      open.add(devicePath);
      return () => { open.delete(devicePath); };
    },
  };
}

module.exports = { CAMERA_BUSY, explainCaptureFailure, screenBackend, createDeviceOwner };
