'use strict';
// Packaged AppImage updates come from the public releases repo. This file never
// puts a GitHub token into the request. It does not replace the app during a send.
const { PUBLIC_FEED, PUBLIC_RELEASES_PAGE, ALPHA_VERSION } = require('./updates');

let autoUpdater = null;
let downloaded = null;

function loadUpdater() {
  if (autoUpdater) return autoUpdater;
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ELECTRON_BUILDER_GH_TOKEN']) {
    if (process.env[key]) delete process.env[key];
  }
  autoUpdater = require('electron-updater').autoUpdater;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = true;
  autoUpdater.setFeedURL(PUBLIC_FEED);
  autoUpdater.on('update-downloaded', (info) => { downloaded = info; });
  autoUpdater.on('error', () => { /* the check() promise reports this */ });
  return autoUpdater;
}

function cancelInstall() {
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
}

function check({ live = false, current = ALPHA_VERSION } = {}) {
  if (live) {
    return Promise.resolve({
      action: 'wait',
      current,
      page: PUBLIC_RELEASES_PAGE,
      message: 'Stop the send before checking for updates. This app will not replace or restart itself during a send.',
    });
  }
  const updater = loadUpdater();
  updater.autoInstallOnAppQuit = false;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    const onAvailable = (info) => {
      updater.removeListener('update-not-available', onNone);
      updater.removeListener('error', onError);
      updater.downloadUpdate().then(() => {
        updater.autoInstallOnAppQuit = true;
        finish({
          action: 'downloaded',
          current,
          next: info && info.version,
          page: PUBLIC_RELEASES_PAGE,
          message: `Alpha ${info && info.version ? info.version : 'a newer build'} is downloaded. Quit Off-Brand Stream Tools when you are not live. The new AppImage replaces this file on quit. Settings stay in the profile folder. This app will not restart a send.`,
        });
      }).catch((e) => finish({
        action: 'manual',
        current,
        page: PUBLIC_RELEASES_PAGE,
        message: `An update was listed and the download failed (${e && e.message ? e.message : 'unknown'}). Open the public releases page and download the AppImage. No GitHub token is sent.`,
      }));
    };
    const onNone = () => {
      updater.removeListener('update-available', onAvailable);
      updater.removeListener('error', onError);
      finish({
        action: 'current',
        current,
        page: PUBLIC_RELEASES_PAGE,
        message: `No newer alpha was listed on the public releases repo. This build is ${current}.`,
      });
    };
    const onError = (e) => {
      updater.removeListener('update-available', onAvailable);
      updater.removeListener('update-not-available', onNone);
      finish({
        action: 'manual',
        current,
        page: PUBLIC_RELEASES_PAGE,
        message: `The public releases repo could not be checked (${e && e.message ? e.message : 'no answer'}). Open ${PUBLIC_RELEASES_PAGE}. No GitHub token is sent.`,
      });
    };
    updater.once('update-available', onAvailable);
    updater.once('update-not-available', onNone);
    updater.once('error', onError);
    updater.checkForUpdates().catch(onError);
  });
}

module.exports = { check, cancelInstall, downloaded: () => downloaded };
