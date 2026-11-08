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
const { app, BrowserWindow, Tray, Menu, shell, dialog, clipboard, safeStorage, Notification, nativeImage, session } = require('electron');
const { loadOrCreateSecret, SecretUnreadableError } = require('./secret');
const { classifyNavigation, readPrefs, fileLogger, chooseProfileName } = require('./util');

const APP_NAME = 'Off-Brand Stream Tools';             // display name (window, tray, dialogs, notifications)
const VERSION = require('../package.json').version;   // VERSION is wrong when run unpackaged (npm run desktop)
// Profile identity: the userData folder (data, secret, logs, desktop.json; on Windows also the safeStorage key) and the
// Electron app name (Linux keyring entry for safeStorage). Existing "Stream Alerts" installs keep the old identity so
// their data and stored API keys stay readable; new installs use the new name. Must run before anything uses userData.
const PROFILE_NAME = chooseProfileName(app.getPath('appData'), APP_NAME);
app.setName(PROFILE_NAME);
app.setPath('userData', path.join(app.getPath('appData'), PROFILE_NAME));
// unchanged on purpose: same appId as before the rename (Windows taskbar/notification identity, installer upgrade path)
if (process.platform === 'win32') app.setAppUserModelId('com.mattdank3eyes.streamalerts');

let server = null;      // { app, url, close }
let win = null;
let tray = null;
let quitting = false;
let hintShown = false;
let log = console;

if (!app.requestSingleInstanceLock()) {
  app.quit();          // a second launch just focuses the running app (see 'second-instance')
} else {
  app.on('second-instance', () => showWindow());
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
  log.info(`${APP_NAME} ${VERSION} starting (electron ${process.versions.electron}, ${process.platform})`);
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

  createTray(sec.storage);
  createWindow();
  if (process.argv.includes('--broadcaster')) {
    require('./broadcaster').openBroadcaster().catch((e) => log.error('broadcaster', e));
  }
  if (sec.storage === 'file') log.warn('no OS keychain: the secret is stored as a 0600 file in the data folder');
}

function lockDownSessions() {
  // The dashboard needs no camera/mic/geo etc.; only clipboard writes for the "Copy" buttons.
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
    contents.on('will-navigate', (ev, url) => {
      const kind = classifyNavigation(url, new URL(server.url).origin);
      if (kind === 'app') return;
      ev.preventDefault();
      if (kind === 'external') openExternal(url);
    });
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
  });
}

function openExternal(url) {
  // window.open / target=_blank (overlay previews, tip page, docs) -> default browser; http(s) only
  if (classifyNavigation(url, '') !== 'block') shell.openExternal(url);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600, show: false, title: APP_NAME,
    icon: asset('icon.png'), backgroundColor: '#0f0f14', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', (ev) => {
    if (quitting) return;
    ev.preventDefault();             // closing the window keeps the server (and OBS overlays) running
    win.hide();
    if (!hintShown) { hintShown = true; notify(`${APP_NAME} keeps running in the tray so your OBS overlays keep working. Use the tray icon (or start the app again) to reopen it, or Quit to stop.`); }
  });
  win.loadURL(server.url + '/dashboard');
}

function showWindow() {
  if (!server) return;
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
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
    { label: 'Open dashboard', click: showWindow },
    { label: 'Open broadcaster', click: () => { require('./broadcaster').openBroadcaster().catch((e) => log.error('broadcaster', e)); } },
    { label: 'Open dashboard in browser', click: () => shell.openExternal(server.url + '/dashboard') },
    { type: 'separator' },
    copy('Copy alert overlay URL', 'overlay'),
    copy('Copy chat overlay URL', 'chat'),
    copy('Copy viewer widget URL', 'widget/viewers'),
    { type: 'separator' },
    { label: 'Open data folder', click: () => shell.openPath(dataDir()) },
    { label: 'Open log file', click: () => shell.openPath(path.join(app.getPath('userData'), 'logs', 'main.log')) },
    ...(process.platform === 'win32' ? [{ label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) }] : []),
    { label: `Secret: ${storage === 'keychain' ? 'OS keychain' : 'file (no keychain)'}`, enabled: false },
    { label: `Version ${VERSION}`, enabled: false },
    { type: 'separator' },
    { label: `Quit ${APP_NAME}`, click: () => app.quit() },
  ]));
  tray.on('click', showWindow);     // Windows: left click opens; Linux: depends on the desktop (menu always works)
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

app.on('before-quit', () => { quitting = true; });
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
