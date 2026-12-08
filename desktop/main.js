'use strict';
// Off-Brand Stream Tools desktop app (Electron): runs the local-mode server in the main process and shows the dashboard
// in an app window, with a tray icon. Same server as `npm run start:local`:
//   require('../src').startServer({ mode: 'local', ... })
// Data:   <OS app-data>/Off-Brand Stream Tools/data   (Windows %APPDATA%\Off-Brand Stream Tools\data,
//         Linux ~/.config/Off-Brand Stream Tools/data). Installs from before the rename keep using
//         <OS app-data>/Stream Alerts (see chooseProfileName in desktop/util.js).
// Secret: APP_SECRET in the OS keychain via safeStorage (desktop/secret.js).
// Port:   fixed (default 3000, <app-data>/desktop.json {"port": N} or PORT env) so OBS overlay URLs stay valid.
const path = require('path');
const http = require('http');
const { app, BrowserWindow, Tray, Menu, shell, dialog, clipboard, safeStorage, Notification, nativeImage, session, desktopCapturer, ipcMain, protocol } = require('electron');
const { registerScheme, openObstcut } = require('./obstcut');
// Privileged scheme only. The editor bundle is not read until OBSTcut is clicked.
registerScheme(protocol);
ipcMain.handle('bc-open-obstcut', () => { openObstcut(); return { ok: true }; });
const { spawn } = require('child_process');
const { openInBrowser } = require('./open-external');
const { loadOrCreateSecret, SecretUnreadableError } = require('./secret');
const { classifyNavigation, readPrefs, fileLogger, chooseProfileName } = require('./util');
const { accountOrigin, classifyAccountNavigation, classifyConnectNavigation, isLoginUrl, probeAccount } = require('./account-gate');
const { ALPHA_VERSION, checkForUpdate, PUBLIC_RELEASES_PAGE } = require('./updates');
const { CHECK_EVERY_MS } = require('./update-policy');
const { findCaptureHolders, captureHolderMessage } = require('./instance');
const { killDescendantFfmpeg, killOtherAlphas, readProcList } = require('./broadcast/ffmpeg-child');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-transparent-visuals');
app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
if (process.platform === 'linux') {
  process.env.CHROME_DESKTOP = 'off-brand-stream-tools.desktop';
  app.commandLine.appendSwitch('class', 'off-brand-stream-tools');
}
const APP_NAME = 'Off-Brand Stream Tools';             // display name (window, tray, dialogs, notifications)
const VERSION = require('../package.json').version;   // VERSION is wrong when run unpackaged (npm run desktop)
// Profile identity: the userData folder (data, secret, logs, desktop.json; on Windows also the safeStorage key) and the
// Electron app name (Linux keyring entry for safeStorage). Existing "Stream Alerts" installs keep the old identity so
// their data and stored API keys stay readable; new installs use the new name. Must run before anything uses userData.
const PROFILE_NAME = chooseProfileName(app.getPath('appData'), APP_NAME);
app.setName(PROFILE_NAME);
try { app.setDesktopName('off-brand-stream-tools.desktop'); } catch { /* the portal restore token is keyed by this desktop id on Linux */ }
app.setPath('userData', path.join(app.getPath('appData'), PROFILE_NAME));
const { readForceShm, nvidiaPresent, chromiumScreenSwitches } = require('./broadcast/screencast-health');
let forceShmScreen = false;
try {
  forceShmScreen = readForceShm(require('fs').readFileSync(path.join(app.getPath('userData'), 'broadcaster', 'screen-capture.json'), 'utf8'), nvidiaPresent());
} catch { /* a missing preference keeps DMA-BUF on; Advanced can still force shared memory */ }
const screenSwitches = chromiumScreenSwitches({ forceShm: forceShmScreen });
if (screenSwitches.disable.length) app.commandLine.appendSwitch('disable-features', screenSwitches.disable.join(','));
// unchanged on purpose: same appId as before the rename (Windows taskbar/notification identity, installer upgrade path)
if (process.platform === 'win32') app.setAppUserModelId('com.mattdank3eyes.streamalerts');

let server = null;      // { app, url, close }
let accountOriginValue = '';
let platformConnect = false;
let hostedWidgets = null;
require('./broadcaster').setDestinationsProvider(async () => {
  const { fetchDestinations } = require('./account-gate');
  if (!accountOriginValue) return { available: false, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'Custom RTMP is the direct path. Sign-in does not fill in a stream key.' };
  const ses = session.fromPartition('persist:offbrand-account');
  const cookies = await ses.cookies.get({ url: accountOriginValue });
  const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return fetchDestinations(accountOriginValue, header);
});
let accountWin = null;
let openedBroadcastForSession = false;
let win = null;
let tray = null;
let quitting = false;
let hintShown = false;
let log = console;

function warnIfCaptureHeld() {
  let rows = [];
  try { rows = require('./broadcast/ffmpeg-child').readProcList(); } catch { rows = []; }
  const holders = findCaptureHolders(rows, process.pid);
  if (!holders.length) return;
  const text = captureHolderMessage(holders, ALPHA_VERSION);
  try { log.info(text.detail); } catch { /* log is not ready during the lock failure */ }
  dialog.showMessageBoxSync({ type: 'warning', title: text.title, message: text.message, detail: text.detail, buttons: ['OK'] });
}

const selfTest = process.argv.includes('--self-test');
const previewIndex = process.argv.indexOf('--self-test-preview');
const previewDevice = previewIndex >= 0 ? String(process.argv[previewIndex + 1] || '') : '';
const overlaySelfTest = process.argv.includes('--self-test-overlays');
const stageCheck = process.argv.includes('--stage-check');
const soakAt = process.argv.indexOf('--soak-camera');
const soakCamera = soakAt >= 0 ? String(process.argv[soakAt + 1] || '') : '';
const soakMsAt = process.argv.indexOf('--soak-ms');
const soakMs = soakMsAt >= 0 ? Number(process.argv[soakMsAt + 1]) : 600000;
if (!selfTest && !previewDevice && !overlaySelfTest && !stageCheck && !soakCamera) {
  const stopped = killOtherAlphas(process.pid, ALPHA_VERSION, readProcList());
  if (stopped.length) console.log(`Stopped older alpha pid ${stopped.join(', ')} and its ffmpeg children.`);
}
const gotInstanceLock = selfTest || previewDevice || overlaySelfTest || stageCheck || !!soakCamera || app.requestSingleInstanceLock({ alpha: ALPHA_VERSION });
if (selfTest) {
  app.whenReady().then(async () => {
    const selfLog = fileLogger(path.join(app.getPath('userData'), 'logs', 'main.log'), { echo: false });
    const { runSelfTest } = require('./broadcast/self-test');
    const report = await runSelfTest({ alpha: ALPHA_VERSION, log: selfLog });
    const text = JSON.stringify(report, null, 2);
    process.stdout.write(text + '\n');
    selfLog.info('self-test\n' + text);
    app.exit(report.ok ? 0 : 1);
  }).catch((e) => {
    process.stderr.write(`${e && e.stack ? e.stack : e}\n`);
    app.exit(1);
  });
} else if (!gotInstanceLock) {
  console.log('Already running. Focused the existing window.');
  app.exit(0);
} else {
  app.on('second-instance', () => {
    console.log('second instance focused the existing window');
    focusRunningWindow();
  });
  app.whenReady().then(boot).catch((e) => fatal(`${APP_NAME} could not start`, e));
}

const asset = (n) => path.join(__dirname, 'assets', n);
const dataDir = () => path.join(app.getPath('userData'), 'data');

function probe(port) {     // is another local server of this app already on this port?
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    r.on('error', () => resolve(null)); r.on('timeout', () => { r.destroy(); resolve(null); });
  });
}

async function startOnFreePort(base, opts) {
  const { startServer } = require('../src');
  for (let port = base; port < base + 10; port++) {
    try {
      const s = await startServer({ ...opts, port });
      if (port !== base) notify(`Port ${base} is in use, so ${APP_NAME} is running on ${port}. Overlay URLs in OBS must use :${port}.`);
      return s;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      const other = await probe(port);
      if (other && other.mode === 'local' && port === base) {
        log.warn(`another local Off-Brand Stream Tools server is running on ${port} (start-local script?); using the next free port`);
      }
    }
  }
  throw new Error(`ports ${base}-${base + 9} are all in use`);
}

async function boot() {
  log = fileLogger(path.join(app.getPath('userData'), 'logs', 'main.log'), { echo: !app.isPackaged });
  require('./broadcaster').setLogger(log);
  const { reportAppError } = require('./broadcast/error-bus');
  process.on('uncaughtException', (error) => {
    reportAppError({ source: 'main', message: error && error.message, stack: error && error.stack });
    try { log.error(error && error.stack ? error.stack : String(error)); } catch { /* the log is best-effort */ }
  });
  process.on('unhandledRejection', (error) => {
    reportAppError({ source: 'main', message: error && error.message ? error.message : String(error), stack: error && error.stack });
  });
  log.info(`${APP_NAME} alpha ${ALPHA_VERSION} (package ${VERSION}) starting (electron ${process.versions.electron}, ${process.platform})`);
  if (process.platform === 'linux') {
    const linuxDesktop = require('./linux-desktop');
    const home = app.getPath('home');
    if (process.env.APPIMAGE) {
      try {
        const launcher = linuxDesktop.installLinuxDesktop({
          appImage: process.env.APPIMAGE,
          home,
          iconSource: path.join(__dirname, 'assets', 'icon.png'),
        });
        log.info(`linux menu ${launcher.desktopFile || 'skipped'} -> ${launcher.stablePath || launcher.reason || ''}`);
      } catch (e) {
        log.warn(`linux menu was not refreshed (${e && e.message ? e.message : e})`);
      }
    }
    try {
      const patched = linuxDesktop.ensureDesktopClass(home);
      if (patched.updated) log.info(`linux menu class ${patched.desktopFile}`);
    } catch (e) {
      log.warn(`linux menu class was not written (${e && e.message ? e.message : e})`);
    }
  }
  warnIfCaptureHeld();
  Menu.setApplicationMenu(null);
  lockDownSessions();

  let sec;
  try {
    sec = loadOrCreateSecret({ dataDir: dataDir(), safeStorage });
  } catch (e) {
    if (!(e instanceof SecretUnreadableError)) throw e;
    const choice = dialog.showMessageBoxSync({
      type: 'error', title: APP_NAME, buttons: ['Quit', 'Create a new secret'], defaultId: 0, cancelId: 0,
      message: `${APP_NAME} cannot read its secret key from the OS keychain.`,
      detail: `${e.message}\n\nCreating a new secret keeps your alerts, tips and settings, but saved API keys (Rumble, Stripe, PayPal, GIPHY) and the Kick connection must be entered again.`,
    });
    if (choice !== 1) { app.quit(); return; }
    sec = loadOrCreateSecret({ dataDir: dataDir(), safeStorage, reset: true });
  }
  log.info(`app secret: ${sec.storage === 'keychain' ? 'OS keychain (safeStorage)' : 'file (no OS keychain available)'}${sec.created ? ', newly created' : ''}`);

  const prefs = readPrefs(path.join(app.getPath('userData'), 'desktop.json'));
  const envPort = Number(process.env.PORT);
  server = await startOnFreePort(Number.isInteger(envPort) && envPort > 0 ? envPort : prefs.port, {
    mode: 'local', dataDir: dataDir(), appSecret: sec.secret, logger: log,
  });
  log.info(`server listening at ${server.url} (data ${dataDir()})`);
  scheduleUpdates();

  createTray(sec.storage);
  try { accountOriginValue = accountOrigin(); } catch (e) { log.error(e.message); accountOriginValue = ''; }
  require('./broadcaster').setHostedWidgetsProvider(() => hostedWidgets);
  require('./broadcaster').setHostedFetch(hostedAccountFetch);
  if (overlaySelfTest) {
    createWindow();
    win.show();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    process.stdout.write('overlay self-test starting\n');
    const user = server.app.ctx.store.getUser(server.app.ctx.localUserId);
    const { runOverlaySelfTest } = require('./broadcast/overlay-selftest');
    const report = await runOverlaySelfTest({
      origin: server.url,
      overlayUrl: user && user.overlay_token ? `${server.url}/overlay/${user.overlay_token}` : '',
      fireAlert: () => {
        const hub = server.app.ctx.hub;
        if (hub && user) hub.preview(user.id, { donor: 'Preview', amount: 5, currency: 'USD', message: 'TEST ALERT', platform: 'preview', source: 'desktop' });
      },
      showStack: (frame) => require('./broadcaster').showPreviewStack(frame),
    });
    await new Promise((r) => setTimeout(r, 800));
    const shot = await win.capturePage();
    const shotPath = '/tmp/obst-overlay-preview.png';
    require('fs').writeFileSync(shotPath, shot.toPNG());
    const size = shot.getSize();
    const bmp = shot.toBitmap();
    const previewRed = require('./broadcast/overlay-composite').countColor(bmp, size.width, size.height, 'red');
    let outside = null;
    try {
      const rect = await win.webContents.executeJavaScript(`(() => {
        const c = document.getElementById('frame');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      })()`);
      if (rect && rect.w > 20 && rect.h > 20) {
        let n = 0;
        let blueN = 0;
        let redN = 0;
        let whiteN = 0;
        const x0 = Math.max(0, Math.round(rect.x));
        const y0 = Math.max(0, Math.round(rect.y));
        const x1 = Math.min(size.width, Math.round(rect.x + rect.w));
        const y1 = Math.min(size.height, Math.round(rect.y + rect.h));
        for (let y = y0; y < y1; y += 6) {
          for (let x = x0; x < x1; x += 6) {
            const i = (y * size.width + x) * 4;
            const b = bmp[i];
            const g = bmp[i + 1];
            const rch = bmp[i + 2];
            n += 1;
            if (b > 140 && rch < 80 && g < 120) blueN += 1;
            if (rch > 180 && g < 80 && b < 80) redN += 1;
            if (rch > 220 && g > 220 && b > 220) whiteN += 1;
          }
        }
        outside = {
          blue: n ? Math.round((blueN / n) * 1000) / 10 : 0,
          red: n ? Math.round((redN / n) * 1000) / 10 : 0,
          white: n ? Math.round((whiteN / n) * 1000) / 10 : 0,
          blueSeen: blueN > 0 && whiteN * 5 < n,
        };
      }
    } catch (e) {
      outside = { error: e.message };
    }
    report.preview = { png: shotPath, redPercent: previewRed.percent, width: size.width, height: size.height, outside };
    if (previewRed.percent <= 0.2 || !outside || !outside.blueSeen) report.ok = false;
    delete report.previewPng;
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    log.info('self-test-overlays ' + JSON.stringify({ ok: report.ok, box: report.box, encoded: report.encoded, alert: report.alert }));
    app.exit(report.ok ? 0 : 1);
    return;
  }
  if (previewDevice) {
    require('./broadcaster').armPreviewProbe(previewDevice);
    createWindow();
    win.show();
    const report = await require('./broadcaster').waitPreviewProof(win, { dashboardUrl: server.url + '/dashboard' });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    log.info('self-test-preview\n' + JSON.stringify(report));
    app.exit(report.ok ? 0 : 1);
    return;
  }
  if (stageCheck || soakCamera) {
    createWindow();
    win.show();
    await win.loadURL(server.url + '/broadcast');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (stageCheck) {
      const fs = require('fs');
      fs.mkdirSync('/opt/cursor/artifacts', { recursive: true });
      const shot = async (file) => fs.writeFileSync(file, (await win.capturePage()).toPNG());
      const sceneA = '/opt/cursor/artifacts/scene-a.png';
      const sceneB = '/opt/cursor/artifacts/scene-b.png';
      const dragBefore = '/opt/cursor/artifacts/drag-before.png';
      const dragAfter = '/opt/cursor/artifacts/drag-after.png';
      for (let i = 0; i < 20; i++) {
        const ready = await win.webContents.executeJavaScript(`!!(document.getElementById('overlay-editor') && document.getElementById('overlay-editor')._sceneEdit)`);
        if (ready) break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await win.webContents.executeJavaScript(`(() => { const ed = document.getElementById('overlay-editor'); if (ed && ed._sceneEdit) ed._sceneEdit.refresh(); })()`);
      const overlayDbg = await win.webContents.executeJavaScript(`(async () => {
        let state = null;
        try { state = await window.bc.overlayState(); } catch (e) { return { thrown: String(e && e.message || e) }; }
        const res = await fetch('/broadcast/scene-edit.js?v=23');
        const text = await res.text();
        let ran = '';
        try { (0, eval)(text); ran = typeof window.OffBrandSceneEdit; }
        catch (e) { ran = 'throw ' + (e && e.message); }
        return { status: res.status, boot: window.__sceneBoot || '', api: typeof window.OffBrandSceneEdit };
      })()`);
      await shot(sceneA);
      const switched = await win.webContents.executeJavaScript(`(() => {
        const cards = [...document.querySelectorAll('#scenes .scene-card')];
        const name = () => (document.getElementById('stage-scene') || {}).textContent || '';
        const first = name();
        const t0 = performance.now();
        if (cards[1]) cards[1].click();
        const ed = document.getElementById('overlay-editor');
        return { first, second: name(), switchedMs: performance.now() - t0, cards: cards.length, handles: ed ? ed.querySelectorAll('.handle').length : 0, edit: !!(ed && ed._sceneEdit), boxes: ed ? ed.querySelectorAll('.layer-box').length : 0 };
      })()`);
      await shot(sceneB);
      await shot(dragBefore);
      const moved = await win.webContents.executeJavaScript(`(() => {
        const editor = document.getElementById('overlay-editor');
        const box = editor && editor.querySelector('.layer-box');
        if (!box || !editor || !window.OffBrandSceneEdit) return { ok: false };
        const rect = box.getBoundingClientRect();
        const x = rect.left + Math.min(40, rect.width / 3);
        const y = rect.top + Math.min(40, rect.height / 3);
        const fire = (type, cx, cy, target) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerId: 1, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
        const start = Object.assign({}, window.OffBrandSceneEdit.programBox() || {});
        fire('pointerdown', x, y, editor);
        fire('pointermove', x + 140, y + 90, window);
        fire('pointerup', x + 140, y + 90, window);
        const end = window.OffBrandSceneEdit.programBox() || {};
        return { start: { x: start.x, y: start.y, w: start.w, h: start.h }, end: { x: end.x, y: end.y, w: end.w, h: end.h }, handles: editor.querySelectorAll('.handle').length };
      })()`);
      await shot(dragAfter);
      const report = {
        ok: switched.switchedMs < 200 && switched.first !== switched.second && moved.handles >= 8 && (moved.end.x !== moved.start.x || moved.end.y !== moved.start.y),
        switched, moved, overlayDbg,
        shots: { sceneA, sceneB, dragBefore, dragAfter },
      };
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      app.exit(report.ok ? 0 : 1);
      return;
    }
    if (soakCamera) {
      const fs = require('fs');
      await win.webContents.executeJavaScript(`(() => {
        window.__longTasks = [];
        try {
          const obs = new PerformanceObserver((list) => { for (const entry of list.getEntries()) if (entry.duration > 100) window.__longTasks.push(Math.round(entry.duration)); });
          obs.observe({ type: 'longtask', buffered: true });
        } catch (e) { window.__longTasksError = e.message; }
      })()`);
      const started = await win.webContents.executeJavaScript(`(async () => {
        if (${JSON.stringify(soakCamera)} === 'test') {
          const result = await window.bc.watchPreview({ source: 'test' });
          return { ok: true, dev: 'test', result };
        }
        const info = await window.bc.load();
        const devices = (info.machine && info.machine.captureDevices) || [];
        const dev = devices.find((d) => d.path === ${JSON.stringify(soakCamera)}) || devices.find((d) => d.selectable && !d.hidden);
        if (!dev) return { ok: false, error: 'no device' };
        const mode = (dev.modes || []).find((m) => m.suggested) || (dev.modes || [])[0];
        if (!mode) return { ok: false, error: 'no mode', dev: dev.path };
        const body = { source: dev.role === 'capture-card' ? 'capture' : 'camera', videoDevice: dev.path, modeId: mode.id, faceDevice: dev.path, faceModeId: mode.id };
        const result = await window.bc.watchPreview(body);
        return { ok: true, dev: dev.path, mode: mode.id, result };
      })()`);
      const samples = [];
      const procs = [];
      const deadline = Date.now() + soakMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const hold = require('./broadcaster').previewHoldStats();
        let ffmpeg = 0;
        try {
          for (const pid of fs.readdirSync('/proc')) {
            if (!/^[0-9]+$/.test(pid)) continue;
            let cmd = '';
            try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
            if (cmd.includes('ffmpeg') && (cmd.includes(soakCamera) || (soakCamera === 'test' && cmd.includes('image2pipe')))) ffmpeg += 1;
          }
        } catch { /* proc is unreadable */ }
        samples.push(hold.fps);
        procs.push(ffmpeg || (hold.pid ? 1 : 0));
        log.info(`soak fps ${hold.fps} ffmpeg ${ffmpeg} pid ${hold.pid}`);
      }
      const longTasks = await win.webContents.executeJavaScript('window.__longTasks || []');
      const steady = samples.slice(1);
      const report = {
        ok: started.ok && steady.length && Math.min(...steady) >= 28 && Math.max(...procs) <= 1 && !longTasks.length,
        started, samples, procs, longTasks, minFps: steady.length ? Math.min(...steady) : 0,
      };
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      app.exit(report.ok ? 0 : 1);
      return;
    }
  }
  await openFromSession();
  if (sec.storage === 'file') log.warn('no OS keychain: the secret is stored as a 0600 file in the data folder');
}

function lockDownSessions() {
  // Clipboard writes for Copy, plus the screen and window portal. Everything else stays denied.
  // The main window uses persist:broadcaster, not defaultSession. A header set only on the
  // default session never reaches /broadcast, and the local server then sends the window to Dashboard.
  const allow = new Set(['clipboard-sanitized-write', 'media', 'display-capture']);
  const { withDeadline } = require('./broadcast/deadline');
  const { pickKind } = require('./broadcast/pick-state');
  const harden = (ses) => {
    ses.setPermissionCheckHandler((_wc, permission) => allow.has(permission));
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allow.has(permission)));
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({ requestHeaders: Object.assign({}, details.requestHeaders, { 'X-Offbrand-Desktop': '1' }) });
    });
    try {
      const { desktopPicker } = require('./broadcast/portal-session');
      ses.setDisplayMediaRequestHandler((request, callback) => {
        const kind = pickKind() === 'screen' ? 'screen' : 'window';
        desktopPicker.request({
          kind,
          load: () => withDeadline(desktopCapturer.getSources({
            types: [kind],
            thumbnailSize: { width: 0, height: 0 },
            fetchWindowIcons: false,
          }), 60000, kind + ' picker').then((sources) => (sources || [])[0] || null),
        }).then((result) => {
          if (!result.source || !request.videoRequested) { callback({}); return; }
          callback({ video: result.source });
        }).catch(() => { try { callback({}); } catch { /* the page already moved on */ } });
      });
    } catch { /* this Electron build has no display-media handler */ }
  };
  harden(session.defaultSession);
  harden(session.fromPartition('persist:broadcaster'));
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (contents._obstOverlay) return { action: 'deny' };
      if (accountWin && !accountWin.isDestroyed() && contents.id === accountWin.webContents.id) {
        if (classifyConnectNavigation(url, accountOriginValue) !== 'block') accountWin.loadURL(url);
        return { action: 'deny' };
      }
      if (isLoginUrl(url)) { showAccount(url, true); return { action: 'deny' }; }
      openExternal(url); return { action: 'deny' };
    });
    contents.on('will-navigate', (ev, url) => {
      if (contents._obstOverlay) {
        try {
          const u = new URL(url);
          if (u.protocol === 'https:' || u.protocol === 'http:') return;
        } catch { /* block anything that is not an overlay page */ }
        ev.preventDefault();
        return;
      }
      if (accountWin && !accountWin.isDestroyed() && contents.id === accountWin.webContents.id) {
        if (classifyConnectNavigation(url, accountOriginValue) === 'block') ev.preventDefault();
        return;
      }
      const kind = classifyNavigation(url, server ? new URL(server.url).origin : '');
      if (kind === 'app') return;
      ev.preventDefault();
      if (kind === 'external' && isLoginUrl(url)) { showAccount(url, true); return; }
      if (kind === 'external') openExternal(url);
    });
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
  });
}

function openExternal(url) {
  // window.open / target=_blank (overlay previews, tip page, docs) -> default browser; http(s) only.
  // Logins stay in the account window. xdg-open is never used for them.
  if (isLoginUrl(url)) {
    log.info('openExternal refused a login url');
    showAccount(url, true);
    return;
  }
  if (classifyNavigation(url, '') === 'block') {
    log.info(`openExternal blocked ${url}`);
    return;
  }
  try { if (new URL(url).protocol === 'obstcut:') return; } catch { /* not a URL */ }
  openInBrowser(url, { shellOpen: (href) => shell.openExternal(href), spawn, log }).catch((e) => {
    log.warn(`openExternal failed ${e && e.message ? e.message : e}`);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1024, minHeight: 640, show: false, title: `${APP_NAME} — alpha ${ALPHA_VERSION}`,
    icon: asset('icon.png'), backgroundColor: '#0f0f14', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'broadcaster-preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
      backgroundThrottling: false,
      partition: 'persist:broadcaster',
    },
  });
  app.on('child-process-gone', (_event, details) => {
    try { log.info(`child process gone ${details && details.type} ${details && details.reason}`); } catch { /* log may not be ready */ }
    try {
      require('./broadcast/error-bus').reportAppError({
        source: 'child',
        message: `child process gone ${details && details.type || ''} ${details && details.reason || ''}`.trim(),
        stack: details && details.exitCode != null ? `exit ${details.exitCode}` : '',
      });
    } catch { /* reporting must not take the window down */ }
  });
  require('./broadcaster').setLocalOrigin(server.url);
  require('./broadcaster').setOverlayTokenProvider(() => {
    try {
      const u = server.app.ctx.store.getUser(server.app.ctx.localUserId);
      return u && u.overlay_token || '';
    } catch { return ''; }
  });
  require('./broadcaster').setLayoutProvider(() => {
    try {
      const { layoutOf, goalOf, W, HGT } = require('../src/studio');
      const profile = server.app.ctx.store.getProfile(server.app.ctx.localUserId);
      const layout = layoutOf(profile.overlay_cfg);
      const goal = goalOf(profile.goal);
      return { boxes: layout.boxes, canvas: { w: W, h: HGT }, goalTitle: (goal && goal.title) || '' };
    } catch { return null; }
  });
  require('./broadcaster').setBroadcastWindow(win);
  require('./broadcaster').registerIpc();
  win.once('ready-to-show', () => win.show());
  win.on('close', (ev) => {
    if (quitting) return;
    ev.preventDefault();             // closing the window keeps the server (and OBS overlays) running
    win.hide();
    if (!hintShown) { hintShown = true; notify(`${APP_NAME} keeps running in the tray so your OBS overlays keep working. Use the tray icon (or start the app again) to reopen it, or Quit to stop.`); }
  });
  win.loadURL(server.url + '/broadcast');
}

function finishPlatformConnect() {
  platformConnect = false;
  log.info('platform connect returned to the studio');
  if (accountWin && !accountWin.isDestroyed()) accountWin.close();
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) win.show();
    win.focus();
    try { win.webContents.reload(); } catch { /* the studio window is closing */ }
  }
}

function showAccount(url, connect) {
  if (!accountOriginValue) return;
  if (!accountWin || accountWin.isDestroyed()) {
    accountWin = new BrowserWindow({
      width: 1100, height: 800, show: false, title: `Log in — ${APP_NAME}`,
      backgroundColor: '#0f0f14', autoHideMenuBar: true, icon: asset('icon.png'),
      webPreferences: {
        partition: 'persist:offbrand-account',
        contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
      },
    });
    accountWin.once('ready-to-show', () => accountWin.show());
    accountWin.webContents.on('will-redirect', (ev, target) => {
      if (classifyConnectNavigation(target, accountOriginValue) === 'block') ev.preventDefault();
    });
    accountWin.webContents.on('did-navigate', (_e, target) => {
      log.info(`account window navigated ${target}`);
      if (platformConnect && classifyConnectNavigation(target, accountOriginValue) === 'callback') {
        finishPlatformConnect();
        return;
      }
      if (classifyAccountNavigation(target, accountOriginValue) !== 'account') return;
      syncAccountFromPartition().then((r) => {
        if (r.choice !== 'broadcast') { openedBroadcastForSession = false; return; }
        if (openedBroadcastForSession) return;
        openedBroadcastForSession = true;
        showBroadcast();
      }).catch((e) => log.warn(`account session failed: ${e && e.message ? e.message : e}`));
    });
    accountWin.on('closed', () => { accountWin = null; });
  }
  const allowed = connect
    ? classifyConnectNavigation(url, accountOriginValue) !== 'block'
    : classifyAccountNavigation(url, accountOriginValue) === 'account';
  if (!allowed) {
    log.warn(`account window blocked ${url}`);
    return;
  }
  if (connect) platformConnect = true;
  log.info(`account window load ${url}`);
  accountWin.loadURL(url);
  accountWin.show();
  accountWin.focus();
}

async function syncAccountFromPartition() {
  if (!accountOriginValue) return { status: 0, choice: 'login' };
  const ses = session.fromPartition('persist:offbrand-account');
  const cookies = await ses.cookies.get({ url: accountOriginValue });
  const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const choice = await probeAccount(accountOriginValue, header);
  log.info(`account probe status=${choice.status} choice=${choice.choice} cookies=${cookies.length}`);
  if (!server) return choice;
  if (choice.choice !== 'broadcast') {
    await fetch(server.url + '/auth/desktop/adopt', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: '' }),
    }).catch(() => {});
    return choice;
  }
  let name = '';
  try {
    const res = await fetch(accountOriginValue + '/dashboard', { redirect: 'manual', headers: header ? { cookie: header } : {} });
    const html = res.status === 200 ? await res.text() : '';
    const found = /class="who-name">([^<]+)</.exec(html);
    name = found ? found[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').trim().slice(0, 80) : '';
  } catch (e) {
    log.warn(`account name failed: ${e && e.message ? e.message : e}`);
  }
  if (!name) {
    log.warn('account probe was signed in but the page had no account name');
    return choice;
  }
  await fetch(server.url + '/auth/desktop/adopt', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: name }),
  });
  log.info(`account linked as ${name}`);
  await importLinkedPlatforms(header);
  refreshHostedWidgets().catch(() => {});
  if (win && !win.isDestroyed()) win.webContents.reload();
  return choice;
}

async function importLinkedPlatforms(cookie) {
  if (!cookie || !accountOriginValue || !server) return;
  let res;
  try {
    res = await fetch(accountOriginValue + '/auth/desktop/bundle', {
      method: 'POST',
      headers: { cookie, accept: 'application/json', 'content-type': 'application/json', 'x-offbrand-desktop': '1' },
      body: '{}',
      redirect: 'manual',
    });
  } catch (e) {
    log.warn(`account bundle failed: ${e && e.message ? e.message : e}`);
    return;
  }
  if (res.status === 404) {
    log.warn('account bundle: the website does not export platform connections yet');
    return;
  }
  if (res.status !== 200) {
    log.warn(`account bundle status=${res.status}`);
    return;
  }
  const body = await res.json().catch(() => null);
  const names = body && body.platforms ? Object.keys(body.platforms) : [];
  log.info(`account bundle platforms=${names.join(',') || 'none'}`);
  const saved = await fetch(server.url + '/auth/desktop/import', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then((r) => r.json()).catch(() => null);
  log.info(`account import saved ${(saved && saved.saved || []).join(',') || 'none'}`);
}

async function accountCookieHeader() {
  if (!accountOriginValue) return '';
  const ses = session.fromPartition('persist:offbrand-account');
  const cookies = await ses.cookies.get({ url: accountOriginValue });
  return cookies.map((c) => c.name + '=' + c.value).join('; ');
}

async function refreshHostedWidgets() {
  const cookie = await accountCookieHeader();
  if (!cookie || !accountOriginValue) return;
  const res = await fetch(accountOriginValue + '/alerts', { headers: { cookie, accept: 'text/html' }, redirect: 'manual' });
  if (res.status !== 200) return;
  const { parseHostedWidgets } = require('./broadcast/hosted-widgets');
  const { builtinCatalog } = require('./broadcast/overlay-store');
  const parsed = parseHostedWidgets(await res.text());
  if (!parsed.token) return;
  hostedWidgets = {
    catalog: builtinCatalog(accountOriginValue, parsed.token),
    layout: parsed.boxes ? { boxes: parsed.boxes, canvas: { w: 1920, h: 1080 } } : null,
  };
  log.info('widget settings loaded from the linked account');
}

async function hostedAccountFetch(path, opts) {
  const cookie = await accountCookieHeader();
  if (!cookie || !accountOriginValue) return { status: 0 };
  const headers = { cookie, accept: 'application/json' };
  if (opts && opts.method === 'POST') {
    const page = await fetch(accountOriginValue + '/dashboard', { headers: { cookie, accept: 'text/html' }, redirect: 'manual' });
    const html = page.status === 200 ? await page.text() : '';
    const csrf = (html.match(/name="csrf" content="([^"]+)"/) || [])[1] || '';
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = csrf;
  }
  const res = await fetch(accountOriginValue + path, {
    method: opts && opts.method === 'POST' ? 'POST' : 'GET',
    headers,
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
    redirect: 'manual',
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

async function sessionChoice() {
  const ses = session.fromPartition('persist:offbrand-account');
  const cookies = await ses.cookies.get({ url: accountOriginValue });
  const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return probeAccount(accountOriginValue, header);
}

function focusRunningWindow() {
  const target = (win && !win.isDestroyed()) ? win : (accountWin && !accountWin.isDestroyed() ? accountWin : null);
  if (!target) return false;
  if (target.isMinimized()) target.restore();
  if (!target.isVisible()) target.show();
  if (!target.isFocused()) target.focus();
  return true;
}

function showLocalPath(pathname) {
  if (!win || win.isDestroyed()) createWindow();
  win.show();
  win.focus();
  const url = new URL(pathname, server.url).href;
  let here = '';
  try { here = win.webContents.getURL(); } catch { here = ''; }
  if (here !== url) win.loadURL(url);
}

function showBroadcast() {
  openedBroadcastForSession = true;
  if (!win || win.isDestroyed()) createWindow();
  else { win.show(); win.focus(); }
  if (accountWin && !accountWin.isDestroyed()) {
    accountWin.close();
    accountWin = null;
  }
}

function openFromSession() {
  const next = accountOriginValue ? syncAccountFromPartition() : Promise.resolve({ choice: 'login' });
  return next.then((r) => {
    if (r.choice === 'broadcast') showBroadcast();
    else if (accountOriginValue) showAccount(accountOriginValue + '/login');
    else createWindow();
  }).catch(() => { if (accountOriginValue) showAccount(accountOriginValue + '/login'); });
}

function overlayUrl(kind) {
  const u = server.app.ctx.store.getUser(server.app.ctx.localUserId);
  return `${server.url}/${kind}/${u.overlay_token}`;
}

function createTray(storage) {
  const icon = nativeImage.createFromPath(asset('tray.png'));
  tray = new Tray(icon);
  tray.setToolTip(`${APP_NAME} - ${server.url}`);
  const copy = (label, kind) => ({ label, click: () => { clipboard.writeText(overlayUrl(kind)); notify(`${label.replace('Copy ', '')} copied. Paste it into an OBS Browser source.`); } });
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open dashboard', click: () => { showLocalPath('/dashboard'); } },
    { label: 'Open broadcaster', click: () => { openFromSession(); } },
    { label: 'Open dashboard in browser', click: () => { if (accountOriginValue) openExternal(accountOriginValue + '/dashboard'); } },
    { type: 'separator' },
    copy('Copy alert overlay URL', 'overlay'),
    copy('Copy chat overlay URL', 'chat'),
    copy('Copy viewer widget URL', 'widget/viewers'),
    { type: 'separator' },
    { label: 'Open data folder', click: () => shell.openPath(dataDir()) },
    { label: 'Open log file', click: () => shell.openPath(path.join(app.getPath('userData'), 'logs', 'main.log')) },
    ...(process.platform === 'win32' ? [{ label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) }] : []),
    { label: 'Check for updates', click: () => { checkUpdates(); } },
    { label: `Secret: ${storage === 'keychain' ? 'OS keychain' : 'file (no keychain)'}`, enabled: false },
    { label: `Alpha ${ALPHA_VERSION} (app ${VERSION})`, enabled: false },
    { type: 'separator' },
    { label: `Quit ${APP_NAME}`, click: () => app.quit() },
  ]));
  tray.on('click', () => { openFromSession(); });     // Windows: left click opens; Linux: depends on the desktop (menu always works)
}

function scheduleUpdates() {
  if (!app.isPackaged) return;
  const updater = require('./updater');
  updater.setLiveCheck(() => require('./broadcaster').isSending());
  updater.setReadyHandler((info) => {
    log.info(`update ready ${info && info.version ? info.version : ''}. It will not restart a live send.`);
    try { require('./broadcaster').notifyUpdate(info); } catch { /* the broadcast window may be closed */ }
  });
  const tick = () => {
    if (require('./broadcaster').isSending()) return;
    updater.check({ live: false, current: ALPHA_VERSION }).then((result) => {
      log.info(`update check: ${result.action}. ${result.message}`);
    }).catch((e) => log.warn(`update check failed: ${e && e.message ? e.message : e}`));
  };
  setTimeout(tick, 20000);
  setInterval(tick, CHECK_EVERY_MS);
}

function checkUpdates() {
  const live = require('./broadcaster').isSending();
  const run = app.isPackaged
    ? require('./updater').check({ live, current: ALPHA_VERSION })
    : checkForUpdate({ live });
  Promise.resolve(run).then((result) => {
    const buttons = result.action === 'wait' || result.action === 'current' || result.action === 'downloaded' ? ['Close'] : ['Open releases page', 'Close'];
    dialog.showMessageBox({
      type: 'info',
      title: 'Updates',
      message: `Broadcaster alpha ${ALPHA_VERSION}`,
      detail: result.message,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    }).then((choice) => {
      if (buttons.length > 1 && choice.response === 0) openExternal(result.page || PUBLIC_RELEASES_PAGE);
    }).catch(() => {});
  }).catch(() => {});
}

function notify(body) {
  log.info('notice: ' + body);
  try { if (Notification.isSupported()) new Notification({ title: APP_NAME, body, icon: asset('icon.png') }).show(); } catch { /* ignore */ }
}

function fatal(title, e) {
  try { log.error(title, e); } catch { /* ignore */ }
  dialog.showErrorBox(title, `${e && e.message ? e.message : e}\n\nLog: ${path.join(app.getPath('userData'), 'logs', 'main.log')}`);
  app.exit(1);
}

ipcMain.handle('bc-quit', () => {
  log.info('studio exit');
  app.quit();
  return { ok: true };
});
ipcMain.handle('bc-open-account-connect', async (_event, url) => {
  log.info('platform connect opening in the account window');
  showAccount(String(url || ''), true);
  return { ok: true };
});
ipcMain.handle('bc-open-account-login', async () => {
  log.info('account login clicked');
  if (!accountOriginValue) {
    log.warn('account login: no website origin');
    return { ok: false };
  }
  const url = accountOriginValue + '/login';
  log.info(`account login: opening ${url} in partition persist:offbrand-account`);
  showAccount(url);
  return { ok: true };
});
ipcMain.handle('bc-clear-account-session', async () => {
  log.info('account logout: clearing persist:offbrand-account');
  const ses = session.fromPartition('persist:offbrand-account');
  await ses.clearStorageData();
  return { ok: true };
});
ipcMain.handle('bc-check-updates', () => {
  log.info('check for updates clicked');
  return checkUpdates();
});
ipcMain.on('bc-log', (_e, line) => {
  log.info('ui ' + String(line || '').slice(0, 500));
});

app.on('before-quit', () => {
  quitting = true;
  try { killDescendantFfmpeg(); } catch { /* /proc may be unreadable */ }
  if (require('./broadcaster').isSending()) {
    try { require('./updater').cancelInstall(); } catch { /* updater is unused until the AppImage is packaged */ }
  }
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => app.quit());   // close the DB cleanly
app.on('window-all-closed', () => { /* stay in the tray */ });
let closed = false;
app.on('will-quit', (ev) => {
  if (!server || closed) return;
  ev.preventDefault();
  closed = true;
  Promise.race([server.close(), new Promise((r) => setTimeout(r, 5000))])
    .catch((e) => log.error('shutdown', e))
    .finally(() => require('./broadcaster').shutdownBroadcaster())
    .catch((e) => log.error('broadcaster shutdown', e))
    .finally(() => { if (tray) tray.destroy(); app.exit(0); });
});
