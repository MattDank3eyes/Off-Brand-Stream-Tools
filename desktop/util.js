'use strict';
// Pure helpers for the desktop main process (unit-tested without Electron).
const fs = require('fs');
const path = require('path');

// In-app navigation is limited to the local server and the Kick OAuth consent/login pages; everything else opens in the
// user's browser (http/https only), and anything else (file:, javascript:, custom schemes) is blocked.
const IN_APP_HOSTS = new Set(['id.kick.com', 'kick.com', 'www.kick.com']);   // OAuth consent may pass through the Kick login
function classifyNavigation(target, appOrigin) {
  let u;
  try { u = new URL(target); } catch { return 'block'; }
  if (u.origin === appOrigin) return 'app';
  if (u.protocol === 'obstcut:' && u.hostname === 'editor') return 'app';
  if (u.protocol === 'https:' && IN_APP_HOSTS.has(u.hostname)) return 'app';
  if (u.protocol === 'http:' || u.protocol === 'https:') return 'external';
  return 'block';
}

// Desktop preferences (<userData>/desktop.json): { port }. A fixed port keeps the OBS browser-source URLs stable.
const DEFAULT_PORT = 3000;
function readPrefs(file) {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    const port = Number(p.port);
    return { port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT };
  } catch { return { port: DEFAULT_PORT }; }
}
function writePrefs(file, prefs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(prefs, null, 2) + '\n');
}

// Minimal file logger with the shape the server expects (info/warn/error), rotated at ~1 MB.
function fileLogger(file, { maxBytes = 1024 * 1024, echo = true } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, line);
    } catch { /* logging must never crash the app */ }
    if (echo) (level === 'error' ? console.error : console.log)(line.trimEnd());
  };
  return { info: (...a) => write('info', a), warn: (...a) => write('warn', a), error: (...a) => write('error', a) };
}

// The app was renamed from "Stream Alerts" to "Off-Brand Stream Tools". Electron derives the profile folder
// (<appData>/<name>) and, on Linux, the safeStorage keyring entry from the app name, so an install that already has data
// under the old name keeps that name internally (data, secret, OBS port prefs, logs stay where they are); new installs
// use the new name. Display strings always use the new name.
const LEGACY_PROFILE_NAME = 'Stream Alerts';
function chooseProfileName(appDataDir, newName, exists = fs.existsSync) {
  return exists(path.join(appDataDir, LEGACY_PROFILE_NAME, 'data')) ? LEGACY_PROFILE_NAME : newName;
}

module.exports = { classifyNavigation, readPrefs, writePrefs, fileLogger, chooseProfileName, LEGACY_PROFILE_NAME, DEFAULT_PORT };
