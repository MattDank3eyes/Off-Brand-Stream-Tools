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

module.exports = { blockedLaunchMessage, differentAlphaMessage };
