'use strict';
// Frames from the game hooks. OpenGL/EGL uses "OBGC". The Vulkan layer uses
// "OBGH" (executable name), "OBGS" (shared-memory pixels) and "OBGD" (dma-buf
// header; the fd travels out of band). A missing frame falls through to the
// window portal, then a screen crop.
const net = require('net');
const fs = require('fs');

const MAGIC = Buffer.from('OBGC');
const HEADER = 28;

function parseFrames(buffer) {
  const frames = [];
  let rest = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  while (rest.length >= HEADER) {
    const magicAt = rest.indexOf(MAGIC);
    if (magicAt < 0) return { frames, rest: rest.slice(-3) };
    if (magicAt > 0) rest = rest.slice(magicAt);
    if (rest.length < HEADER) break;
    const width = rest.readUInt32LE(4);
    const height = rest.readUInt32LE(8);
    const stride = rest.readUInt32LE(12);
    const format = rest.readUInt32LE(16);
    const timestamp = Number(rest.readBigUInt64LE(20));
    if (width < 2 || height < 2 || width > 3840 || height > 2160 || stride < width * 4 || stride > width * 4 + 256) {
      rest = rest.slice(4);
      continue;
    }
    const need = HEADER + stride * height;
    if (rest.length < need) break;
    frames.push({
      width, height, stride, format, timestamp,
      pixels: rest.subarray(HEADER, need),
    });
    rest = rest.slice(need);
  }
  return { frames, rest };
}

function parseCaptureStream(buffer) {
  const messages = [];
  let rest = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const magics = ['OBGC', 'OBGS', 'OBGH', 'OBGD'];
  while (rest.length >= 4) {
    let at = -1;
    let which = '';
    for (const magic of magics) {
      const found = rest.indexOf(magic);
      if (found >= 0 && (at < 0 || found < at)) {
        at = found;
        which = magic;
      }
    }
    if (at < 0) return { messages, rest: rest.slice(-3) };
    if (at > 0) rest = rest.slice(at);
    if (which === 'OBGH') {
      if (rest.length < 8) break;
      const nameLen = rest.readUInt32LE(4);
      if (nameLen > 200) { rest = rest.slice(4); continue; }
      if (rest.length < 8 + nameLen) break;
      messages.push({ type: 'hello', exe: rest.subarray(8, 8 + nameLen).toString('utf8') });
      rest = rest.slice(8 + nameLen);
      continue;
    }
    if (which === 'OBGD') {
      if (rest.length < 24) break;
      const width = rest.readUInt32LE(4);
      const height = rest.readUInt32LE(8);
      const format = rest.readUInt32LE(12);
      const timestamp = Number(rest.readBigUInt64LE(16));
      if (width < 2 || height < 2 || width > 3840 || height > 2160) { rest = rest.slice(4); continue; }
      messages.push({ type: 'frame', transport: 'dmabuf', width, height, format, timestamp, pixels: Buffer.alloc(0) });
      rest = rest.slice(24);
      continue;
    }
    if (rest.length < HEADER) break;
    const width = rest.readUInt32LE(4);
    const height = rest.readUInt32LE(8);
    const stride = rest.readUInt32LE(12);
    const format = rest.readUInt32LE(16);
    const timestamp = Number(rest.readBigUInt64LE(20));
    if (width < 2 || height < 2 || width > 3840 || height > 2160 || stride < width * 4 || stride > width * 4 + 256) {
      rest = rest.slice(4);
      continue;
    }
    const need = HEADER + stride * height;
    if (rest.length < need) break;
    messages.push({
      type: 'frame',
      transport: which === 'OBGS' ? 'shm' : 'gl',
      width, height, stride, format, timestamp,
      pixels: rest.subarray(HEADER, need),
    });
    rest = rest.slice(need);
  }
  return { messages, rest };
}

function gameCapturePlan({ hookFrames = 0, vulkanFrames = 0, portal = false, games = [] } = {}) {
  const names = games.length ? ` Hooked: ${games.join(', ')}.` : '';
  if (vulkanFrames > 0) return { mode: 'vulkan', note: 'Vulkan frames are coming from the implicit layer.' + names, games };
  if (hookFrames > 0) return { mode: 'hook', note: 'Game frames are coming from the OpenGL hook.' + names, games };
  if (portal) return { mode: 'portal', note: (games.length ? `Hooked ${games.join(', ')}. No frame yet, so the window portal is the picture.` : 'No hook frames. The desktop window picker is the fallback.'), games };
  return { mode: 'screen-crop', note: 'No hook frames and no window portal. Game capture crops the screen.' + names, games };
}

function captureMayRetry(failures) {
  return Number(failures) < 1;
}

function listenForHook(file, onFrame) {
  try { fs.unlinkSync(file); } catch { /* the socket was not left behind */ }
  let pending = Buffer.alloc(0);
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const parsed = parseCaptureStream(Buffer.concat([pending, chunk]));
      pending = parsed.rest;
      for (const message of parsed.messages) onFrame(message);
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, () => resolve({
      file,
      close() {
        return new Promise((done) => {
          server.close(() => {
            try { fs.unlinkSync(file); } catch { /* already gone */ }
            done();
          });
        });
      },
    }));
  });
}

module.exports = { MAGIC, HEADER, parseFrames, parseCaptureStream, gameCapturePlan, captureMayRetry, listenForHook };
