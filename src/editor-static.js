'use strict';
// Serves the vendored OBSTcut build at /editor and /editor/* with a SPA fallback.
// The bundle is produced by scripts/vendor-obstcut.sh from the commit in vendor/obstcut/PINNED_SHA.
// Railway's image copies that directory; it does not run pnpm or rebuild OBSTcut.
const fs = require('fs');
const path = require('path');
const H = require('./http');

const ROOT = path.resolve(__dirname, '..', 'vendor', 'obstcut', 'web');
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

function insideRoot(file) {
  const root = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  return file === ROOT || file.startsWith(root);
}

// Returns { file, spa } for a URL pathname, or { status } when the path must not be read.
function resolve(pathname) {
  if (pathname !== '/editor' && !pathname.startsWith('/editor/')) return null;
  let rel = pathname.slice('/editor'.length).replace(/^\/+/, '');
  try { rel = decodeURIComponent(rel); } catch { return { status: 400 }; }
  if (rel.includes('\0')) return { status: 400 };
  const spa = rel === '' || !path.posix.extname(rel.replace(/\\/g, '/'));
  if (rel === '') rel = 'index.html';
  const file = path.resolve(ROOT, rel);
  if (!insideRoot(file)) return { status: 404 };
  return { file, spa, rel };
}

function sendFile(res, code, file, headers) {
  const h = { ...H.SECURITY_HEADERS, 'Cache-Control': 'no-store', ...H.EDITOR_HEADERS, ...headers };
  if (res._hsts) h['Strict-Transport-Security'] = 'max-age=31536000';
  res.writeHead(code, h);
  if (!file) { res.end(code === 200 ? '' : 'not found'); return; }
  fs.createReadStream(file).on('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); }).pipe(res);
}

function serve(req, res, pathname) {
  const hit = resolve(pathname);
  if (!hit) return false;
  if (hit.status) { sendFile(res, hit.status, null, { 'Content-Type': 'text/plain; charset=utf-8' }); return true; }
  let file = hit.file;
  let rel = hit.rel;
  let exists = false;
  try { exists = fs.statSync(file).isFile(); } catch { exists = false; }
  if (!exists) {
    if (!hit.spa) { sendFile(res, 404, null, { 'Content-Type': 'text/plain; charset=utf-8' }); return true; }
    file = path.join(ROOT, 'index.html');
    rel = 'index.html';
    try { if (!fs.statSync(file).isFile()) throw new Error('missing'); } catch { sendFile(res, 404, null, { 'Content-Type': 'text/plain; charset=utf-8' }); return true; }
  }
  const ext = path.extname(rel).toLowerCase();
  const type = TYPES[ext] || (ext ? 'application/octet-stream' : 'text/plain; charset=utf-8');
  const cache = rel === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable';
  sendFile(res, 200, file, { 'Content-Type': type, 'Cache-Control': cache });
  return true;
}

module.exports = { ROOT, resolve, serve };
