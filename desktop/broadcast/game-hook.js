'use strict';
// Frames from the OpenGL/EGL hook. The header is 28 bytes, little-endian:
// magic "OBGC", width, height, stride, format (1 = BGRA), timestamp ms.
// Vulkan and a missing hook fall through to the window portal, then a screen crop.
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

function gameCapturePlan({ hookFrames = 0, portal = false } = {}) {
  if (hookFrames > 0) return { mode: 'hook', note: 'Game frames are coming from the OpenGL hook.' };
  if (portal) return { mode: 'portal', note: 'No hook frames. The desktop window picker is the fallback.' };
  return { mode: 'screen-crop', note: 'No hook frames and no window portal. Game capture crops the screen.' };
}

function listenForHook(file, onFrame) {
  try { fs.unlinkSync(file); } catch { /* the socket was not left behind */ }
  let pending = Buffer.alloc(0);
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const parsed = parseFrames(Buffer.concat([pending, chunk]));
      pending = parsed.rest;
      for (const frame of parsed.frames) onFrame(frame);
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

module.exports = { MAGIC, HEADER, parseFrames, gameCapturePlan, listenForHook };
