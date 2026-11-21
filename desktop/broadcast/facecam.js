'use strict';
// Opens the face camera once and writes a masked BGRA overlay. It does not encode H.264.
const { spawn } = require('child_process');
const os = require('os');
const { MODEL_W, MODEL_H, segmentPerson } = require('./selfie');
const { paintCutoutFrame } = require('./composite');
const { own, killOne, FIRST_FRAME_MS } = require('./ffmpeg-child');

function startFaceCutout({ ffmpegPath = 'ffmpeg', videoArgs, sink, width, height }) {
  const grab = own(spawn(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...videoArgs,
    '-vf', `scale=${MODEL_W}:${MODEL_H}`,
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] }));
  try { if (grab.pid) os.setPriority(grab.pid, 10); } catch { /* the live encode is not niced */ }
  let bytes = 0;
  const dog = setTimeout(() => {
    if (bytes > 0 || grab.exitCode != null || grab.signalCode) return;
    killOne(grab);
  }, FIRST_FRAME_MS);
  if (dog.unref) dog.unref();
  grab.once('close', () => clearTimeout(dog));
  const frameBytes = MODEL_W * MODEL_H * 3;
  let buf = Buffer.alloc(0);
  let stopped = false;
  let busy = false;
  let pending = null;
  async function step(frame) {
    if (stopped) return;
    if (busy) { pending = frame; return; }
    busy = true;
    try {
      const person = await segmentPerson(frame);
      const bgra = paintCutoutFrame(frame, person, width, height);
      if (!stopped && sink.writable) sink.write(bgra);
    } catch { /* a bad frame does not open the capture card */ }
    busy = false;
    if (pending) { const next = pending; pending = null; step(next); }
  }
  grab.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    buf = Buffer.concat([buf, chunk]);
    const cap = frameBytes * 2;
    if (buf.length > cap) buf = buf.subarray(buf.length - cap);
    while (buf.length >= frameBytes) {
      const frame = buf.subarray(0, frameBytes);
      buf = buf.subarray(frameBytes);
      step(Buffer.from(frame));
    }
  });
  grab.stderr.on('data', () => {});
  grab.on('close', () => { try { sink.end(); } catch { /* already closed */ } });
  grab.on('error', () => {});
  return {
    stop() {
      stopped = true;
      clearTimeout(dog);
      killOne(grab);
      try { sink.end(); } catch { /* already closed */ }
    },
  };
}

module.exports = { startFaceCutout };
