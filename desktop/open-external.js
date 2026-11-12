'use strict';
// Open http(s) links in the system browser.
// An AppImage sets LD_LIBRARY_PATH (and a few other variables) for its own
// libraries. Electron's shell.openExternal inherits that environment, so on KDE
// Wayland the host browser (Brave, via xdg-open) dies before it shows a window
// and the call still looks successful. Spawn xdg-open with those variables removed.

const APPIMAGE_KEYS = [
  'LD_LIBRARY_PATH', 'LD_PRELOAD', 'LIBPATH',
  'APPDIR', 'APPIMAGE', 'ARGV0', 'OWD',
  'PYTHONHOME', 'PYTHONPATH',
  'QT_PLUGIN_PATH', 'QT_QPA_PLATFORM_PLUGIN_PATH',
  'GIO_MODULE_DIR', 'GDK_PIXBUF_MODULE_FILE', 'GDK_PIXBUF_MODULEDIR',
  'GTK_PATH', 'GTK_EXE_PREFIX', 'GTK_DATA_PREFIX',
  'PERLLIB', 'PERL5LIB', 'GSETTINGS_SCHEMA_DIR',
];

function browserEnv(env) {
  const out = { ...env };
  const appdir = String(env.APPDIR || '');
  for (const key of APPIMAGE_KEYS) delete out[key];
  if (appdir && out.XDG_DATA_DIRS && out.XDG_DATA_DIRS.includes(appdir)) {
    const kept = out.XDG_DATA_DIRS.split(':').filter((part) => part && !part.startsWith(appdir));
    out.XDG_DATA_DIRS = kept.join(':') || '/usr/local/share:/usr/share';
  }
  return out;
}

function spawnAndWait(spawn, cmd, args, env) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { env, detached: true, stdio: 'ignore' });
    } catch (e) {
      resolve({ ok: false, error: e.message || String(e) });
      return;
    }
    const finish = (ok, error) => resolve({ ok, error: error || '', via: cmd });
    child.once('error', (e) => finish(false, e.message || String(e)));
    child.once('spawn', () => {
      child.unref();
      finish(true, '');
    });
  });
}

async function openInBrowser(url, { platform = process.platform, env = process.env, shellOpen, spawn, log } = {}) {
  const note = (line) => { if (log && log.info) log.info(line); };
  const warn = (line) => { if (log && log.warn) log.warn(line); else note(line); };
  note(`openExternal start ${url}`);
  if (platform === 'linux' && spawn) {
    const opened = await spawnAndWait(spawn, 'xdg-open', [url], browserEnv(env));
    if (opened.ok) {
      note('openExternal xdg-open spawned');
      return { ok: true, via: 'xdg-open' };
    }
    warn(`openExternal xdg-open failed: ${opened.error || 'unknown'}`);
  }
  if (!shellOpen) {
    warn('openExternal no browser launcher');
    return { ok: false, error: 'no browser launcher' };
  }
  try {
    await shellOpen(url);
    note('openExternal shell ok');
    return { ok: true, via: 'shell' };
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    warn(`openExternal shell failed: ${message}`);
    return { ok: false, error: message };
  }
}

module.exports = { APPIMAGE_KEYS, browserEnv, openInBrowser };
