'use strict';
// KDE hides a menu entry when TryExec points at a file that is gone. Versioned
// AppImage names change every alpha, so the menu entry and the icon use stable
// names, and the running image is copied to ~/.local/bin.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const STABLE_NAME = 'Off-Brand-Stream-Tools.AppImage';
const DESKTOP_NAME = 'off-brand-stream-tools.desktop';
const ICON_NAME = 'off-brand-stream-tools';
const WM_CLASS = 'off-brand-stream-tools';

function stableAppImage(home) {
  return path.join(home, '.local', 'bin', STABLE_NAME);
}

function applicationsDir(home) {
  return path.join(home, '.local', 'share', 'applications');
}

function iconFile(home) {
  return path.join(home, '.local', 'share', 'icons', 'hicolor', '256x256', 'apps', `${ICON_NAME}.png`);
}

function quotePath(file) {
  if (!/[\s"]/.test(file)) return file;
  return `"${file.replace(/"/g, '\\"')}"`;
}

function desktopEntry({ execPath, appName = 'Off-Brand Stream Tools' }) {
  const bin = quotePath(execPath);
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${appName}`,
    'Comment=Broadcast and overlay tools',
    `Exec=${bin} --no-sandbox %U`,
    // TryExec must be the executable alone. Arguments make KDE treat it as missing and hide the entry.
    `TryExec=${bin}`,
    `Icon=${ICON_NAME}`,
    'Terminal=false',
    'Categories=AudioVideo;',
    'StartupNotify=true',
    `StartupWMClass=${WM_CLASS}`,
    '',
  ].join('\n');
}

function withStartupClass(text) {
  const line = `StartupWMClass=${WM_CLASS}`;
  const body = String(text || '');
  if (/^StartupWMClass=/m.test(body)) return body.replace(/^StartupWMClass=.*$/m, line);
  if (/^StartupNotify=true$/m.test(body)) return body.replace(/^StartupNotify=true$/m, `StartupNotify=true\n${line}`);
  return body.replace(/\s*$/, `\n${line}\n`);
}

function ensureDesktopClass(home, fsImpl = fs) {
  if (!home) return { updated: false };
  const desktop = path.join(applicationsDir(home), DESKTOP_NAME);
  if (!fsImpl.existsSync(desktop)) return { updated: false, desktopFile: desktop };
  const text = fsImpl.readFileSync(desktop, 'utf8');
  const next = withStartupClass(text);
  if (next === text) return { updated: false, desktopFile: desktop };
  fsImpl.writeFileSync(desktop, next);
  return { updated: true, desktopFile: desktop };
}

function referencesVersionedAppImage(text) {
  return /Off-Brand-Stream-Tools-(?:broadcaster-alpha-)?\d+\.\d+\.\d+[^\n]*\.AppImage/.test(String(text || ''));
}

function staleDesktopName(name) {
  if (name === DESKTOP_NAME) return false;
  return /^off-brand-stream-tools[-.].+\.desktop$/i.test(name)
    || /^Off-Brand Stream Tools.*\.desktop$/.test(name)
    || /^appimagekit_.*off-brand.*\.desktop$/i.test(name);
}

function staleIconName(name) {
  if (name === `${ICON_NAME}.png`) return false;
  return /^off-brand-stream-tools[-.].+\.png$/i.test(name)
    || /^Off-Brand-Stream-Tools[-.].+\.png$/.test(name);
}

function installLinuxDesktop({
  appImage,
  home,
  iconSource,
  fsImpl = fs,
  run = spawnSync,
} = {}) {
  if (!appImage || !home) return { skipped: true, reason: 'no AppImage' };
  const binDir = path.join(home, '.local', 'bin');
  const apps = applicationsDir(home);
  const icon = iconFile(home);
  const stable = stableAppImage(home);
  fsImpl.mkdirSync(binDir, { recursive: true });
  fsImpl.mkdirSync(apps, { recursive: true });
  fsImpl.mkdirSync(path.dirname(icon), { recursive: true });

  let copied = false;
  let source = appImage;
  try {
    if (fsImpl.realpathSync(appImage) !== fsImpl.realpathSync(stable)) source = appImage;
  } catch { /* the stable file may not exist yet */ }
  const same = (() => {
    try { return fsImpl.existsSync(stable) && fsImpl.realpathSync(appImage) === fsImpl.realpathSync(stable); }
    catch { return path.resolve(appImage) === path.resolve(stable); }
  })();
  if (!same) {
    const tmp = `${stable}.tmp`;
    fsImpl.copyFileSync(appImage, tmp);
    fsImpl.chmodSync(tmp, 0o755);
    fsImpl.renameSync(tmp, stable);
    copied = true;
    source = stable;
  } else {
    try { fsImpl.chmodSync(stable, 0o755); } catch { /* already executable */ }
    source = stable;
  }

  if (iconSource && fsImpl.existsSync(iconSource)) fsImpl.copyFileSync(iconSource, icon);
  const desktop = path.join(apps, DESKTOP_NAME);
  fsImpl.writeFileSync(desktop, desktopEntry({ execPath: source }));

  const removed = [];
  for (const name of fsImpl.readdirSync(apps)) {
    if (name === DESKTOP_NAME) continue;
    const full = path.join(apps, name);
    let text = '';
    try { text = fsImpl.readFileSync(full, 'utf8'); } catch { text = ''; }
    if (staleDesktopName(name) || referencesVersionedAppImage(text)) {
      fsImpl.unlinkSync(full);
      removed.push(full);
    }
  }
  const hicolor = path.join(home, '.local', 'share', 'icons', 'hicolor');
  if (fsImpl.existsSync(hicolor)) {
    for (const size of fsImpl.readdirSync(hicolor)) {
      const dir = path.join(hicolor, size, 'apps');
      if (!fsImpl.existsSync(dir)) continue;
      for (const name of fsImpl.readdirSync(dir)) {
        if (!staleIconName(name)) continue;
        const full = path.join(dir, name);
        fsImpl.unlinkSync(full);
        removed.push(full);
      }
    }
  }

  let database = false;
  try {
    const result = run('update-desktop-database', [apps], { timeout: 5000 });
    database = !result || result.status === 0 || result.error == null && result.status == null;
    if (result && result.error && result.error.code === 'ENOENT') database = false;
    else if (result && result.status === 0) database = true;
  } catch { database = false; }

  return { skipped: false, stablePath: source, desktopFile: desktop, iconFile: icon, copied, removed, database };
}

module.exports = {
  STABLE_NAME, DESKTOP_NAME, ICON_NAME, WM_CLASS, stableAppImage, desktopEntry,
  withStartupClass, ensureDesktopClass,
  referencesVersionedAppImage, staleDesktopName, staleIconName, installLinuxDesktop,
};
