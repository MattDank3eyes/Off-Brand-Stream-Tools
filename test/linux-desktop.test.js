'use strict';
const { stagePreviewKey } = require('../desktop/broadcast/preview-pump');
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  desktopEntry, installLinuxDesktop, stableAppImage, staleDesktopName, staleIconName, ensureDesktopClass,
} = require('../desktop/linux-desktop');

test('the menu entry points TryExec at the AppImage and puts arguments only on Exec', () => {
  const text = desktopEntry({ execPath: '/home/matt/.local/bin/Off-Brand-Stream-Tools.AppImage' });
  assert.match(text, /^TryExec=\/home\/matt\/\.local\/bin\/Off-Brand-Stream-Tools\.AppImage$/m);
  assert.match(text, /^Exec=\/home\/matt\/\.local\/bin\/Off-Brand-Stream-Tools\.AppImage --no-sandbox %U$/m);
  assert.match(text, /^Icon=off-brand-stream-tools$/m);
  assert.match(text, /^StartupWMClass=off-brand-stream-tools$/m);
  assert.strictEqual(text.includes('TryExec=') && text.split('\n').find((line) => line.startsWith('TryExec=')).includes('--no-sandbox'), false);
});

test('startup copies the running image to a stable name and drops versioned menu files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-desk-'));
  const download = path.join(home, 'Off-Brand-Stream-Tools-broadcaster-alpha-0.2.18-linux-x86_64.AppImage');
  fs.writeFileSync(download, 'not-a-real-image');
  fs.chmodSync(download, 0o755);
  const apps = path.join(home, '.local', 'share', 'applications');
  fs.mkdirSync(apps, { recursive: true });
  fs.writeFileSync(path.join(apps, 'off-brand-stream-tools-0.2.18.desktop'), 'Exec=/old/Off-Brand-Stream-Tools-0.2.18.AppImage\n');
  fs.writeFileSync(path.join(apps, 'notes.desktop'), 'Exec=gedit\n');
  const iconDir = path.join(home, '.local', 'share', 'icons', 'hicolor', '256x256', 'apps');
  fs.mkdirSync(iconDir, { recursive: true });
  fs.writeFileSync(path.join(iconDir, 'off-brand-stream-tools-0.2.18.png'), 'old');
  const icon = path.join(home, 'icon.png');
  fs.writeFileSync(icon, 'png');
  const calls = [];
  const report = installLinuxDesktop({
    appImage: download,
    home,
    iconSource: icon,
    run: (cmd, args) => { calls.push([cmd, args]); return { status: 0 }; },
  });
  const stable = stableAppImage(home);
  assert.strictEqual(report.stablePath, stable);
  assert.strictEqual(fs.readFileSync(stable, 'utf8'), 'not-a-real-image');
  assert.ok(fs.statSync(stable).mode & 0o111);
  const menu = fs.readFileSync(path.join(apps, 'off-brand-stream-tools.desktop'), 'utf8');
  assert.match(menu, new RegExp(`^TryExec=${stable}$`, 'm'));
  assert.match(menu, /^Exec=.* --no-sandbox %U$/m);
  assert.match(menu, /^StartupWMClass=off-brand-stream-tools$/m);
  assert.strictEqual(fs.readFileSync(path.join(iconDir, 'off-brand-stream-tools.png'), 'utf8'), 'png');
  assert.strictEqual(fs.existsSync(path.join(apps, 'off-brand-stream-tools-0.2.18.desktop')), false);
  assert.strictEqual(fs.existsSync(path.join(iconDir, 'off-brand-stream-tools-0.2.18.png')), false);
  assert.strictEqual(fs.existsSync(path.join(apps, 'notes.desktop')), true);
  assert.deepStrictEqual(calls[0][0], 'update-desktop-database');
  assert.strictEqual(staleDesktopName('off-brand-stream-tools.desktop'), false);
  assert.strictEqual(staleIconName('off-brand-stream-tools.png'), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an existing menu file gains StartupWMClass without a new AppImage copy', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-desk-class-'));
  const apps = path.join(home, '.local', 'share', 'applications');
  fs.mkdirSync(apps, { recursive: true });
  const file = path.join(apps, 'off-brand-stream-tools.desktop');
  fs.writeFileSync(file, '[Desktop Entry]\nType=Application\nStartupNotify=true\nExec=/home/matt/.local/bin/Off-Brand-Stream-Tools.AppImage --no-sandbox %U\n');
  const first = ensureDesktopClass(home);
  assert.strictEqual(first.updated, true);
  assert.match(fs.readFileSync(file, 'utf8'), /^StartupWMClass=off-brand-stream-tools$/m);
  assert.match(fs.readFileSync(file, 'utf8'), /Exec=\/home\/matt\/\.local\/bin\/Off-Brand-Stream-Tools\.AppImage --no-sandbox %U/);
  const second = ensureDesktopClass(home);
  assert.strictEqual(second.updated, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a camera preview key stays the same so the device is not reopened', () => {
  const key = stagePreviewKey({ source: 'camera', faceDevice: '/dev/video0', faceModeId: 'mjpg-1920x1080@30' });
  assert.strictEqual(stagePreviewKey({ source: 'camera', faceDevice: '/dev/video0', faceModeId: 'mjpg-1920x1080@30' }), key);
  assert.notStrictEqual(stagePreviewKey({ source: 'test' }), key);
  assert.strictEqual(stagePreviewKey({ source: 'screen', desktop: { id: 'screen:1' } }), 'desk|screen:1');
});
