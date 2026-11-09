'use strict';
// Screen and window inputs. X11 uses x11grab. Wayland uses the desktop portal:
// Electron's PipeWire capturer writes JPEG frames, and the one ffmpeg reads them.
// 1280x720 at 15 fps keeps the desktop grab below the capture-card ladder.

const { waylandSession } = require('./session');

const DESKTOP_FPS = 15;
const DESKTOP_W = 1280;
const DESKTOP_H = 720;

function parseXwininfoTree(text) {
  const windows = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s+(0x[0-9a-f]+)\s+"([^"]+)"\s*:.*?\s(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/i.exec(line);
    if (!m) continue;
    const width = Number(m[3]);
    const height = Number(m[4]);
    if (width < 200 || height < 120) continue;
    const name = m[2].trim();
    if (!name) continue;
    windows.push({
      id: m[1],
      xid: Number.parseInt(m[1], 16),
      name,
      width,
      height,
      x: Number(m[5]),
      y: Number(m[6]),
      kind: 'window',
      backend: 'x11',
    });
  }
  return windows;
}

function fit(width, height) {
  const w = Math.max(2, Math.min(DESKTOP_W, Number(width) || DESKTOP_W));
  const h = Math.max(2, Math.min(DESKTOP_H, Number(height) || DESKTOP_H));
  return { width: w - (w % 2), height: h - (h % 2) };
}

function x11ScreenVideo(display, screen) {
  const size = fit(screen.width, screen.height);
  return [
    '-f', 'x11grab', '-draw_mouse', '1',
    '-video_size', `${size.width}x${size.height}`,
    '-framerate', String(DESKTOP_FPS),
    '-i', `${display}+${Number(screen.x) || 0},${Number(screen.y) || 0}`,
  ];
}

function x11WindowVideo(display, win) {
  const xid = Number(win.xid);
  if (!Number.isInteger(xid) || xid <= 0) throw new Error('That window id is not an X id.');
  const size = fit(win.width, win.height);
  return [
    '-f', 'x11grab', '-draw_mouse', '1',
    '-window_id', String(xid),
    '-video_size', `${size.width}x${size.height}`,
    '-framerate', String(DESKTOP_FPS),
    '-i', display,
  ];
}

function portalVideo() {
  return ['-f', 'image2pipe', '-framerate', String(DESKTOP_FPS), '-i', 'pipe:0'];
}

function classifyElectronSource(source) {
  const id = String(source && source.id || '');
  const kind = id.startsWith('screen:') ? 'screen' : id.startsWith('window:') ? 'window' : '';
  if (!kind || !/^(screen|window):[A-Za-z0-9:_./-]+$/.test(id)) return null;
  return { id, name: String(source.name || id).slice(0, 120), kind, backend: 'portal' };
}

function desktopBackend(session, env = process.env) {
  if (waylandSession(env)) return 'portal';
  const kind = session && session.kind;
  if (kind === 'wayland' || kind === 'wayland-with-xwayland') return 'portal';
  return 'x11';
}

module.exports = {
  DESKTOP_FPS, DESKTOP_W, DESKTOP_H,
  parseXwininfoTree, x11ScreenVideo, x11WindowVideo, portalVideo, classifyElectronSource, desktopBackend, fit,
};
