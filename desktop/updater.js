'use strict';
// Linux AppImage updates. The feed is the public releases repo, or a loopback
// fixture during a local test. This file never adds a GitHub token.
const { app } = require('electron');
const { PUBLIC_FEED, PUBLIC_RELEASES_PAGE, ALPHA_VERSION } = require('./updates');
const { mayCheck, mayApply, loopbackFeed } = require('./update-policy');

let autoUpdater = null;
let downloaded = null;
let liveNow = () => false;
let onReady = () => {};

function feedURL() {
  const fixture = !app.isPackaged ? loopbackFeed(process.env.OFFBRAND_UPDATE_FEED) : null;
  if (fixture) return { provider: 'generic', url: fixture };
  return PUBLIC_FEED;
}

function loadUpdater() {
  if (autoUpdater) return autoUpdater;
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ELECTRON_BUILDER_GH_TOKEN']) {
    if (process.env[key]) delete process.env[key];
  }
  autoUpdater = require('electron-updater').autoUpdater;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.allowPrerelease = true;
  if (!app.isPackaged) autoUpdater.forceDevUpdateConfig = true;
  autoUpdater.setFeedURL(feedURL());
  autoUpdater.on('update-downloaded', (info) => {
    downloaded = { version: info && info.version };
    autoUpdater.autoInstallOnAppQuit = !liveNow();
    onReady(status());
  });
  return autoUpdater;
}

function setLiveCheck(fn) { liveNow = typeof fn === 'function' ? fn : () => false; }
function setReadyHandler(fn) { onReady = typeof fn === 'function' ? fn : () => {}; }
function status() { return { ready: !!downloaded, version: downloaded ? downloaded.version : '' }; }
function cancelInstall() { if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false; }

function check({ live = false, current = ALPHA_VERSION } = {}) {
  if (!mayCheck({ live })) {
    cancelInstall();
    return Promise.resolve({
      action: 'wait',
      current,
      page: PUBLIC_RELEASES_PAGE,
      message: 'A send is live. The update check waits. This app will not restart itself during a send.',
    });
  }
  let updater;
  try { updater = loadUpdater(); } catch (e) {
    return Promise.resolve({
      action: 'manual',
      current,
      page: PUBLIC_RELEASES_PAGE,
      message: `The updater did not start (${e && e.message ? e.message : 'unknown'}). No GitHub token is sent.`,
    });
  }
  updater.autoInstallOnAppQuit = false;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    const onAvailable = (info) => {
      updater.removeListener('update-not-available', onNone);
      updater.removeListener('error', onError);
      updater.downloadUpdate().then(() => finish({
        action: 'downloaded',
        current,
        next: info && info.version,
        page: PUBLIC_RELEASES_PAGE,
        message: 'Update ready — restart',
      })).catch((e) => finish({
        action: e && e.code === 'ERR_CHECKSUM_MISMATCH' ? 'rejected' : 'manual',
        current,
        page: PUBLIC_RELEASES_PAGE,
        message: e && e.code === 'ERR_CHECKSUM_MISMATCH'
          ? 'The download was rejected because its sha512 did not match the update feed.'
          : `The update download failed (${e && e.message ? e.message : 'unknown'}). No GitHub token is sent.`,
      }));
    };
    const onNone = () => {
      updater.removeListener('update-available', onAvailable);
      updater.removeListener('error', onError);
      finish({ action: 'current', current, page: PUBLIC_RELEASES_PAGE, message: `No newer alpha was listed. This build is ${current}.` });
    };
    const onError = (e) => {
      updater.removeListener('update-available', onAvailable);
      updater.removeListener('update-not-available', onNone);
      finish({
        action: 'manual',
        current,
        page: PUBLIC_RELEASES_PAGE,
        message: `The update feed could not be checked (${e && e.message ? e.message : 'no answer'}). No GitHub token is sent.`,
      });
    };
    updater.once('update-available', onAvailable);
    updater.once('update-not-available', onNone);
    updater.once('error', onError);
    updater.checkForUpdates().catch(onError);
  });
}

function apply({ live = false, install } = {}) {
  const decision = mayApply({ live, downloaded: !!downloaded || typeof install === 'function', explicit: true });
  if (!decision.ok) {
    cancelInstall();
    return decision;
  }
  if (typeof install === 'function') {
    install();
    return decision;
  }
  const updater = loadUpdater();
  updater.autoInstallOnAppQuit = false;
  updater.quitAndInstall(false, true);
  return decision;
}

module.exports = { check, apply, cancelInstall, status, setLiveCheck, setReadyHandler, feedURL };
