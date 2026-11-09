'use strict';
// Messages for the single-instance lock. A newer AppImage must not silently focus an older window.

function blockedLaunchMessage({ alpha, packageVersion }) {
  return {
    title: 'Off-Brand Stream Tools is already open',
    message: `Alpha ${alpha} did not open a second window.`,
    detail: `Another Off-Brand Stream Tools window is already running, and starting this file only focuses that window. It may be an older alpha. Quit it from the tray, then open this AppImage again. A log line that says ${packageVersion} is the package version, not the alpha. This file is alpha ${alpha}.`,
  };
}

function differentAlphaMessage({ running, launched }) {
  return {
    title: 'A different alpha was launched',
    message: `This window is alpha ${running}.`,
    detail: `You started alpha ${launched}. Quit this window from the tray, then open that AppImage again. Leaving this one running keeps the older alpha in front.`,
  };
}

function findCaptureHolders(rows, selfPid) {
  const holders = [];
  for (const row of rows || []) {
    if (!row || row.pid === selfPid) continue;
    const device = (String(row.cmd || '').match(/\/dev\/video\d+/) || [])[0] || '';
    if (!device) continue;
    const ffmpeg = /(^|\/|\s)ffmpeg(\s|$)/.test(row.cmd);
    const app = /off-brand-stream-tools|Off-Brand Stream Tools|broadcaster-alpha/i.test(row.cmd);
    if (ffmpeg || app) holders.push({ pid: row.pid, device, kind: ffmpeg ? 'ffmpeg' : 'app' });
  }
  return holders;
}

function captureHolderMessage(holders, alpha) {
  const lines = (holders || []).map((h) => `pid ${h.pid} has ${h.device} open`);
  return {
    title: 'A capture device is already open',
    message: 'Another process still has the capture device.',
    detail: `Alpha ${alpha} found ${lines.join('; ') || 'a capture device still open'}. If that is an older Off-Brand Stream Tools window, Quit it from the tray so it releases the device. This alpha will not take the device from that process.`,
  };
}

module.exports = { blockedLaunchMessage, differentAlphaMessage, findCaptureHolders, captureHolderMessage };
