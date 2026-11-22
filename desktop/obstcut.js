'use strict';
// OBSTcut opens in its own BrowserWindow. Nothing here starts, stops, or shares a process with the encoder.
// The window is created on the first click and destroyed on close, so a closed editor costs no CPU.
const fs = require('fs');
const path = require('path');

const SCHEME = 'obstcut';
const START_URL = 'obstcut://editor/index.html';
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src blob: 'self'; " +
  "style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; " +
  "font-src 'self'; connect-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.map': 'application/json; charset=utf-8',
};

function bundledRoot(resourcesPath = process.resourcesPath) {
  const packaged = path.join(resourcesPath || '', 'obstcut');
  if (resourcesPath && fs.existsSync(path.join(packaged, 'index.html'))) return packaged;
  return path.resolve(__dirname, '..', 'vendor', 'obstcut', 'desktop');
}

function editorHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': CSP,
  };
}

function resolveEditorFile(root, pathname) {
  const base = path.resolve(root);
  let rel = String(pathname || '/').replace(/^\/+/, '');
  try { rel = decodeURIComponent(rel); } catch { return { status: 400 }; }
  if (rel.includes('\0')) return { status: 400 };
  const spa = rel === '' || !path.posix.extname(rel.replace(/\\/g, '/'));
  if (rel === '' || rel.endsWith('/')) rel = (rel ? rel.replace(/\/+$/, '') + '/' : '') + 'index.html';
  const file = path.resolve(base, rel);
  const inside = file === base || file.startsWith(base + path.sep);
  if (!inside) return { status: 404 };
  let exists = false;
  try { exists = fs.statSync(file).isFile(); } catch { exists = false; }
  if (!exists) {
    if (!spa) return { status: 404 };
    const index = path.join(base, 'index.html');
    try { if (!fs.statSync(index).isFile()) return { status: 404 }; } catch { return { status: 404 }; }
    return { status: 200, file: index, type: TYPES['.html'] };
  }
  const ext = path.extname(file).toLowerCase();
  return { status: 200, file, type: TYPES[ext] || (ext ? 'application/octet-stream' : 'text/plain; charset=utf-8') };
}

function handleRequest(root, requestUrl) {
  const url = new URL(requestUrl);
  if (url.protocol !== 'obstcut:' || url.hostname !== 'editor') return { status: 404, headers: editorHeaders('text/plain; charset=utf-8'), body: null };
  const hit = resolveEditorFile(root, url.pathname);
  const headers = editorHeaders(hit.type || 'text/plain; charset=utf-8');
  if (hit.status !== 200) return { status: hit.status, headers, body: null };
  return { status: 200, headers, body: fs.createReadStream(hit.file), file: hit.file };
}

function registerScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  }]);
}

// deps are injected so tests can open and close a window without Electron and without the encoder.
function createController(deps) {
  const root = deps.root || bundledRoot();
  let win = null;
  let installed = false;
  let downloads = 0;
  const stopped = [];
  function install() {
    if (installed) return;
    installed = true;
    const ses = deps.session.fromPartition('obstcut');
    const proto = ses.protocol || deps.protocol;
    proto.handle(SCHEME, (request) => {
      const hit = handleRequest(root, request.url);
      if (hit.status !== 200) return new Response('not found', { status: hit.status, headers: hit.headers });
      if (hit.body) hit.body.destroy();
      // One copy of each isolation header. A second copy from webRequest is joined
      // into "require-corp, require-corp", and that value is not cross-origin isolated.
      return new Response(fs.readFileSync(hit.file), { status: 200, headers: hit.headers });
    });
    ses.on('will-download', (_event, item) => {
      downloads += 1;
      const dir = deps.app.getPath('downloads');
      fs.mkdirSync(dir, { recursive: true });
      item.setSavePath(path.join(dir, item.getFilename() || 'OBSTcut.mp4'));
    });
  }
  function open() {
    install();
    if (win && !win.isDestroyed()) { win.show(); win.focus(); return win; }
    win = deps.BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 960,
      minHeight: 640,
      title: 'OBSTcut',
      show: true,
      backgroundColor: '#14110e',
      autoHideMenuBar: true,
      webPreferences: {
        session: deps.session.fromPartition('obstcut'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win.on('closed', () => { win = null; });
    win.loadURL(START_URL);
    return win;
  }
  return {
    open,
    root,
    isOpen: () => !!(win && !win.isDestroyed()),
    installed: () => installed,
    downloadCount: () => downloads,
    noteStop: (reason) => { stopped.push(reason); },
    stops: () => stopped.slice(),
  };
}

let controller = null;
function openObstcut(deps) {
  if (!controller) {
    const electron = deps || require('electron');
    controller = createController({
      BrowserWindow: (opts) => new electron.BrowserWindow(opts),
      session: electron.session,
      protocol: electron.protocol,
      app: electron.app,
      root: deps && deps.root,
    });
  }
  return controller.open();
}

module.exports = {
  SCHEME, START_URL, CSP, bundledRoot, editorHeaders, resolveEditorFile, handleRequest,
  registerScheme, createController, openObstcut,
};
