'use strict';
// Screen frames can keep arriving after KWin hands Chromium a DMA-BUF it cannot
// import. The picture goes nearly black while the fps counter stays up.
const fs = require('fs');

const HEALTHY_ABOVE = 20;
const EMPTY_BELOW = 5;
const DARK_MS = 3000;
const LOST_BADGE = 'Screen capture lost, reconnecting…';

function createBlackDetector({ healthyAbove = HEALTHY_ABOVE, emptyBelow = EMPTY_BELOW, darkMs = DARK_MS } = {}) {
  let healthy = false;
  let darkSince = null;
  return {
    reset() { healthy = false; darkSince = null; },
    sample({ at = 0, nonBlackPercent = 0, pipewireState = '', pipewireError = false } = {}) {
      const bad = pipewireError || pipewireState === 'error' || pipewireState === 'unconnected' || pipewireState === 'paused';
      if (bad) return { lost: true, reason: 'pipewire', state: pipewireState || 'error' };
      const percent = Number(nonBlackPercent);
      if (percent > healthyAbove) {
        healthy = true;
        darkSince = null;
        return { lost: false, healthy: true };
      }
      if (healthy && percent < emptyBelow) {
        if (darkSince == null) darkSince = at;
        const held = at - darkSince;
        if (held >= darkMs) return { lost: true, reason: 'empty', nonBlackPercent: percent, darkMs: held };
        return { lost: false, healthy: true, pending: true, darkMs: held };
      }
      darkSince = null;
      return { lost: false, healthy };
    },
  };
}

function createRecovery({ forceShm = false } = {}) {
  const initialForce = forceShm === true;
  let state = 'live';
  let buffer = initialForce ? 'memfd' : 'dmabuf';
  let attempts = 0;
  return {
    get state() { return state; },
    get buffer() { return buffer; },
    get attempts() { return attempts; },
    reset() {
      state = 'live';
      attempts = 0;
      buffer = initialForce ? 'memfd' : 'dmabuf';
    },
    observe(verdict) {
      if (!verdict || !verdict.lost) {
        if (state === 'reconnecting' || state === 'lost' || state === 'failed') {
          state = 'restored';
          return { state, action: 'live', badge: '', buffer };
        }
        if (state === 'restored') state = 'live';
        return { state, action: 'none', badge: '', buffer };
      }
      if (state === 'reconnecting' || state === 'failed' || attempts >= 1) {
        return { state, action: 'wait', badge: LOST_BADGE, buffer };
      }
      if (buffer === 'dmabuf') buffer = 'memfd';
      state = 'reconnecting';
      attempts += 1;
      return { state, action: 'reconnect', badge: LOST_BADGE, buffer, restore: true, reason: verdict.reason };
    },
    failed() {
      state = 'failed';
      return { state, action: 'show-error', badge: LOST_BADGE, buffer };
    },
  };
}

function pipewireLog({ from, to, buffer, modifier } = {}) {
  return `pipewire state ${from || 'unknown'} -> ${to || 'unknown'} buffer=${buffer || 'unknown'} modifier=${modifier || 'unknown'}`;
}

function forceShmDefault({ nvidia = false, saved } = {}) {
  if (saved === true || saved === false) return saved;
  void nvidia;
  return false;
}

function nvidiaPresent(exists = fs.existsSync) {
  try { return !!exists('/proc/driver/nvidia/version'); } catch { return false; }
}

function chromiumScreenSwitches({ forceShm = false } = {}) {
  return {
    enable: ['WebRTCPipeWireCapturer'],
    disable: forceShm ? ['WebRTCPipeWireCapturerDmaBuf'] : [],
  };
}

function readForceShm(text, nvidia) {
  let saved;
  try {
    const data = JSON.parse(text || '');
    if (data && typeof data.forceShm === 'boolean') saved = data.forceShm;
  } catch { /* a missing file uses the NVIDIA default */ }
  return forceShmDefault({ nvidia, saved });
}

module.exports = {
  HEALTHY_ABOVE, EMPTY_BELOW, DARK_MS, LOST_BADGE,
  createBlackDetector, createRecovery, pipewireLog, forceShmDefault, nvidiaPresent,
  chromiumScreenSwitches, readForceShm,
};
