'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const { nativeImage } = require('electron');
const { startLayer, stopAll, snapshots, audioLevel } = require('./browser-layer');
const { compositeLayers, countColor } = require('./overlay-composite');

function runFfmpeg(args, { stdinFrames, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: [stdinFrames ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const kill = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(kill); reject(e); });
    child.on('close', (code) => {
      clearTimeout(kill);
      if (code !== 0) reject(new Error((err || `ffmpeg exited ${code}`).trim().slice(0, 500)));
      else resolve(Buffer.concat(out));
    });
    if (stdinFrames) {
      const write = (i) => {
        if (i >= stdinFrames.length) { child.stdin.end(); return; }
        if (child.stdin.write(stdinFrames[i])) write(i + 1);
        else child.stdin.once('drain', () => write(i + 1));
      };
      write(0);
    }
  });
}

async function encodeOverlay(bgra, width, height, pngPath) {
  const ts = '/tmp/obst-overlay-encoded.ts';
  const frame = Buffer.from(bgra);
  const frames = [];
  for (let i = 0; i < 8; i++) frames.push(frame);
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=30:d=1`,
    '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${width}x${height}`, '-r', '30', '-i', 'pipe:0',
    '-filter_complex', '[0:v][1:v]overlay=0:0:format=auto:shortest=1,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-t', '0.3',
    '-f', 'mpegts', ts,
  ], { stdinFrames: frames, timeoutMs: 8000 });
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.05', '-i', ts, '-frames:v', '1', '-update', '1', pngPath], { timeoutMs: 8000 });
  return runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', pngPath, '-f', 'rawvideo', '-pix_fmt', 'bgra', 'pipe:1'], { timeoutMs: 8000 });
}

function waitColored(id, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      const hit = snapshots().find((row) => row.id === id && row.bgra && row.sw && row.sh);
      if (hit) {
        const red = countColor(hit.bgra, hit.sw, hit.sh, 'red');
        const green = countColor(hit.bgra, hit.sw, hit.sh, 'green');
        if (red.percent > 1 || green.percent > 0.5) { resolve(hit); return; }
      }
      if (Date.now() >= deadline) resolve(hit || null);
      else setTimeout(tick, 100);
    };
    tick();
  });
}

function looseGreen(bgra, width, height) {
  let n = 0;
  let hit = 0;
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 8000)));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const b = bgra[i];
      const g = bgra[i + 1];
      const r = bgra[i + 2];
      n += 1;
      if (g > 90 && g > r + 30 && g > b) hit += 1;
    }
  }
  return n ? Math.round((hit / n) * 1000) / 10 : 0;
}

async function runOverlaySelfTest({ origin, overlayUrl, fireAlert, showPreview } = {}) {
  const width = 640;
  const height = 360;
  const fixture = `${origin}/broadcast/overlay-fixture.html`;
  const box = {
    id: 'fixture', kind: 'browser', name: 'Color box', url: fixture,
    x: 0, y: 0, w: width, h: height, scale: 1, opacity: 1, visible: true, volume: 100, muted: false,
  };
  process.stdout.write('overlay fixture loading\n');
  startLayer(box, { fps: 15 });
  const painted = await waitColored('fixture', 6000);
  const boxRed = painted ? countColor(painted.bgra, painted.sw, painted.sh, 'red').percent : 0;
  const boxGreen = painted ? countColor(painted.bgra, painted.sw, painted.sh, 'green').percent : 0;
  if (painted && painted.bgra) {
    const sample = painted.bgra.subarray(0, 16).toString('hex');
    process.stdout.write(`overlay fixture ${painted.sw}x${painted.sh} ${sample}\n`);
  }
  process.stdout.write(`overlay fixture red ${boxRed} green ${boxGreen}\n`);
  const boxFrame = painted && boxRed > 1
    ? compositeLayers(width, height, [{ ...painted, x: 0, y: 0, opacity: 1, visible: true, scale: 1 }])
    : null;
  const boxPng = '/tmp/obst-overlay-box.png';
  let encoded = null;
  let encodedRed = 0;
  let encodedGreen = 0;
  if (boxFrame) {
    const image = nativeImage.createFromBitmap(boxFrame, { width, height, scaleFactor: 1 });
    fs.writeFileSync(boxPng, image.toPNG());
    if (typeof showPreview === 'function') showPreview(image.toPNG());
    try {
      encoded = await encodeOverlay(boxFrame, width, height, '/tmp/obst-overlay-encoded.png');
      if (encoded && encoded.length >= width * height * 4) {
        encodedRed = countColor(encoded, width, height, 'red').percent;
        encodedGreen = looseGreen(encoded, width, height);
      }
    } catch (e) {
      process.stdout.write(`overlay encode ${e.message}\n`);
    }
  }
  const audio = audioLevel('fixture');
  let alert = { painted: false, nonTransparentPercent: 0, png: '/tmp/obst-overlay-alert.png' };
  if (overlayUrl) {
    const layer = {
      id: 'alert', kind: 'builtin', name: 'Alerts', url: overlayUrl,
      x: 0, y: 0, w: width, h: height, scale: 1, opacity: 1, visible: true, volume: 0, muted: true,
    };
    startLayer(layer, { fps: 10 });
    await new Promise((r) => setTimeout(r, 2500));
    if (typeof fireAlert === 'function') {
      try { fireAlert(); } catch { /* the fixture box is still the pixel proof */ }
    }
    const deadline = Date.now() + 5000;
    let best = null;
    while (Date.now() < deadline) {
      const hit = snapshots().find((row) => row.id === 'alert');
      if (hit && hit.bgra) {
        let purple = 0;
        let sampled = 0;
        const step = Math.max(1, Math.floor(Math.sqrt((hit.sw * hit.sh) / 4000)));
        for (let y = 0; y < hit.sh; y += step) {
          for (let x = 0; x < hit.sw; x += step) {
            const i = (y * hit.sw + x) * 4;
            const b = hit.bgra[i];
            const g = hit.bgra[i + 1];
            const r = hit.bgra[i + 2];
            const a = hit.bgra[i + 3];
            sampled += 1;
            if (a > 40 && b > 160 && r > 70 && b > g + 40 && b > r) purple += 1;
          }
        }
        if (!best || purple > best.purple) best = { ...hit, purple, sampled };
        if (purple > 4) break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (best) {
      const frame = compositeLayers(width, height, [{ ...best, x: 0, y: 0, opacity: 1, visible: true, scale: 1 }]);
      fs.writeFileSync(alert.png, nativeImage.createFromBitmap(frame, { width, height, scaleFactor: 1 }).toPNG());
      alert = {
        painted: best.purple > 4,
        nonTransparentPercent: best.sampled ? Math.round((best.purple / best.sampled) * 1000) / 10 : 0,
        png: alert.png,
      };
    }
  }
  const red = boxFrame ? countColor(boxFrame, width, height, 'red') : { percent: 0 };
  const green = boxFrame ? countColor(boxFrame, width, height, 'green') : { percent: 0 };
  stopAll();
  return {
    ok: red.percent > 1 && green.percent > 0.5 && encodedRed > 1 && encodedGreen > 0.5,
    box: { redPercent: red.percent, greenPercent: green.percent, png: boxPng },
    encoded: { redPercent: encodedRed, greenPercent: encodedGreen, png: '/tmp/obst-overlay-encoded.png' },
    alert,
    audio: { chunks: audio.chunks, rms: Math.round((audio.rms || 0) * 1000) / 1000 },
  };
}

module.exports = { runOverlaySelfTest };
