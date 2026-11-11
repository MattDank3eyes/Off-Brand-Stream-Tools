'use strict';
// Wayland screen capture goes through xdg-desktop-portal ScreenCast, which hands back a
// PipeWire node. This module asks the live session bus. A parsed node id is not a capture
// unless ffmpeg then opens that node.

const { spawn } = require('child_process');

function exec(cmd, args, env, timeoutMs = 5000) {
  // Keep the start of stdout. The V4L2 enumerator prints one JSON document that is
  // larger than a few thousand characters once a capture card lists its modes.
  const maxBytes = 2_000_000;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: env || process.env });
    let out = '';
    let err = '';
    let truncated = false;
    const take = (prev, chunk) => {
      if (prev.length >= maxBytes) { truncated = true; return prev; }
      const next = prev + chunk;
      if (next.length <= maxBytes) return next;
      truncated = true;
      return next.slice(0, maxBytes);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error(`${cmd} timed out`), { code: 'TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out = take(out, d.toString()); });
    child.stderr.on('data', (d) => { err = take(err, d.toString()); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, truncated }); });
  });
}

// Fixture shape from the portal spec, used only by the parser test. Not a capture from this machine.
function parsePipewireNodeId(text) {
  const body = String(text || '');
  const stream = /streams[^[]*\[\s*\(\s*(?:uint32\s+)?(\d+)\s*,/i.exec(body);
  if (stream) return Number(stream[1]);
  const node = /node_id['"]?\s*[:=]\s*<?(?:uint32\s+)?(\d+)/i.exec(body);
  return node ? Number(node[1]) : null;
}

function pipewireArgs(nodeId) {
  return ['-f', 'pipewire', '-i', String(nodeId)];
}

function sessionEnv(env) {
  const next = { ...env };
  // Electron sets this to "disabled", which hides the desktop session bus from child processes.
  if (!next.DBUS_SESSION_BUS_ADDRESS || /^disabled\b/i.test(next.DBUS_SESSION_BUS_ADDRESS)) delete next.DBUS_SESSION_BUS_ADDRESS;
  return next;
}

async function probeWayland({ env = process.env, exec: run = exec, ffmpegHasPipewire = false } = {}) {
  const childEnv = sessionEnv(env);
  let bus;
  try {
    bus = await run('gdbus', [
      'call', '--session',
      '--dest', 'org.freedesktop.DBus',
      '--object-path', '/org/freedesktop/DBus',
      '--method', 'org.freedesktop.DBus.NameHasOwner',
      'org.freedesktop.portal.Desktop',
    ], childEnv);
  } catch (e) {
    return {
      ok: false,
      executed: true,
      blocker: e.code === 'ENOENT'
        ? 'gdbus is not installed, so the Wayland portal could not be asked. Install the GLib tools and a desktop portal.'
        : `The session bus did not answer a portal lookup (${e.message}). Wayland screen capture needs a desktop session with xdg-desktop-portal and PipeWire.`,
      detail: e.message,
    };
  }
  const raw = `${bus.out || ''} ${bus.err || ''}`.trim();
  const owned = /\(\s*true\s*,?\s*\)/.test(bus.out || '');
  if (!owned) {
    const sawReply = bus.code === 0 && /\(\s*false\s*,?\s*\)/.test(bus.out || '');
    return {
      ok: false,
      executed: true,
      blocker: sawReply
        ? 'The session bus answered, and org.freedesktop.portal.Desktop is not running. Wayland capture needs xdg-desktop-portal with a desktop backend, then PipeWire. This ffmpeg has no pipewire input, so a portal node could not be encoded here anyway.'
        : `The portal lookup failed (${raw.slice(0, 240) || 'no reply'}). Wayland capture needs a session bus, xdg-desktop-portal, and PipeWire.`,
      detail: raw.slice(0, 500),
      ffmpegHasPipewire: !!ffmpegHasPipewire,
    };
  }
  if (!ffmpegHasPipewire) {
    return {
      ok: false,
      executed: true,
      blocker: 'org.freedesktop.portal.Desktop is running, and this ffmpeg has no pipewire input device. A ScreenCast node cannot be the one encode until ffmpeg is built with the pipewire demuxer.',
      detail: raw.slice(0, 500),
      ffmpegHasPipewire: false,
    };
  }
  return {
    ok: false,
    executed: true,
    blocker: 'The portal is running and ffmpeg has pipewire. Opening a ScreenCast session still needs the desktop permission dialog, which this call does not click. No Wayland frame was captured.',
    detail: raw.slice(0, 500),
    ffmpegHasPipewire: true,
  };
}

module.exports = { exec, parsePipewireNodeId, pipewireArgs, probeWayland, sessionEnv };
