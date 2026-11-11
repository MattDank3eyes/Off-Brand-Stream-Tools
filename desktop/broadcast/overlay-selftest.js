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
  try { fs.unlinkSync(pngPath); } catch { /* drop a stale grab */ }
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', ts, '-frames:v', '1', '-update', '1', pngPath], { timeoutMs: 8000 });
  if (!fs.existsSync(pngPath) || fs.statSync(pngPath).size < 100) throw new Error('frame grab wrote nothing');
  return runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', pngPath, '-f', 'rawvideo', '-pix_fmt', 'bgra', 'pipe:1'], { timeoutMs: 8000 });
}

function waitColored(id, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    let best = null;
    const tick = () => {
      const hit = snapshots().find((row) => row.id === id && row.bgra && row.sw && row.sh);
      if (hit) {
        best = hit;
        const red = countColor(hit.bgra, hit.sw, hit.sh, 'red');
        const green = countColor(hit.bgra, hit.sw, hit.sh, 'green');
        const clear = hit.bgra[3] < 24 && !(hit.bgra[2] > 220 && hit.bgra[1] > 220 && hit.bgra[0] > 220);
        if ((red.percent > 1 || green.percent > 0.5) && clear) { resolve(hit); return; }
      }
      if (Date.now() >= deadline) resolve(best);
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

function patternBuffer(w, h) {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = 200;
    buf[i * 4 + 1] = 40;
    buf[i * 4 + 2] = 20;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

function outsidePattern(bgra, w) {
  let n = 0;
  let blue = 0;
  let white = 0;
  for (let y = 2; y < 24; y += 2) {
    for (let x = 2; x < 40; x += 2) {
      const i = (y * w + x) * 4;
      const b = bgra[i];
      const g = bgra[i + 1];
      const r = bgra[i + 2];
      n += 1;
      if (b > 140 && r < 80 && g < 120) blue += 1;
      if (r > 220 && g > 220 && b > 220) white += 1;
    }
  }
  return {
    blue: n ? Math.round((blue / n) * 1000) / 10 : 0,
    white: n ? Math.round((white / n) * 1000) / 10 : 0,
  };
}

async function encodeOverPattern(overlay, width, height, pngPath) {
  const ts = '/tmp/obst-overlay-encoded.ts';
  const frames = [];
  for (let i = 0; i < 8; i++) frames.push(overlay);
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=blue:s=${width}x${height}:r=30:d=1`,
    '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${width}x${height}`, '-r', '30', '-i', 'pipe:0',
    '-filter_complex', '[0:v][1:v]overlay=0:0:format=auto:shortest=1,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-t', '0.3',
    '-f', 'mpegts', ts,
  ], { stdinFrames: frames, timeoutMs: 8000 });
  try { fs.unlinkSync(pngPath); } catch { /* drop a stale grab */ }
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', ts, '-frames:v', '1', '-update', '1', pngPath], { timeoutMs: 8000 });
  if (!fs.existsSync(pngPath) || fs.statSync(pngPath).size < 100) throw new Error('frame grab wrote nothing');
  return runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', pngPath, '-f', 'rawvideo', '-pix_fmt', 'bgra', 'pipe:1'], { timeoutMs: 8000 });
}

async function runOverlaySelfTest({ origin, overlayUrl, fireAlert, showPreview, showStack } = {}) {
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
  const corner = painted && painted.bgra ? {
    b: painted.bgra[0], g: painted.bgra[1], r: painted.bgra[2], a: painted.bgra[3],
  } : { b: 255, g: 255, r: 255, a: 255 };
  const cornerClear = corner.a < 24 && !(corner.r > 220 && corner.g > 220 && corner.b > 220);
  const pattern = patternBuffer(width, height);
  const stacked = painted && boxRed > 1
    ? compositeLayers(width, height, [
      { bgra: pattern, sw: width, sh: height, x: 0, y: 0, scale: 1, opacity: 1, visible: true, premultiplied: false },
      { ...painted, x: 0, y: 0, scale: 1, opacity: 1, visible: true },
    ])
    : null;
  const boxFrame = stacked;
  const through = stacked ? outsidePattern(stacked, width) : { blue: 0, white: 100 };
  const boxPng = '/tmp/obst-overlay-box.png';
  let encoded = null;
  let encodedRed = 0;
  let encodedGreen = 0;
  let encodedThrough = { blue: 0, white: 100 };
  if (painted && boxRed > 1) {
    const image = nativeImage.createFromBitmap(stacked, { width, height, scaleFactor: 1 });
    fs.writeFileSync(boxPng, image.toPNG());
    if (typeof showStack === 'function') {
      try {
        const jpeg = await runFfmpeg([
          '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=960x540',
          '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1',
        ], { timeoutMs: 8000 });
        const png = nativeImage.createFromBitmap(painted.bgra, { width: painted.sw, height: painted.sh, scaleFactor: 1 }).toPNG();
        showStack({ jpeg, png });
      } catch (e) {
        process.stdout.write(`overlay preview stack ${e.message}\n`);
      }
    } else if (typeof showPreview === 'function') showPreview(image.toPNG());
    try {
      encoded = await encodeOverPattern(Buffer.from(painted.bgra), painted.sw, painted.sh, '/tmp/obst-overlay-encoded.png');
      if (encoded && encoded.length >= width * height * 4) {
        encodedRed = countColor(encoded, width, height, 'red').percent;
        encodedGreen = looseGreen(encoded, width, height);
        encodedThrough = outsidePattern(encoded, width);
      }
    } catch (e) {
      process.stdout.write(`overlay encode ${e.message}\n`);
    }
  }
  startLayer({
    id: 'tone', kind: 'browser', name: 'Tone', url: `${origin}/broadcast/overlay-tone.html`,
    x: 0, y: 0, w: 320, h: 180, scale: 1, opacity: 1, visible: true, volume: 100, muted: false,
  }, { fps: 5 });
  let audio = audioLevel('tone');
  const audioDeadline = Date.now() + 4000;
  while (Date.now() < audioDeadline && !(audio.chunks > 0 && audio.rms > 0.01)) {
    await new Promise((r) => setTimeout(r, 200));
    audio = audioLevel('tone');
  }
  process.stdout.write(`overlay tone chunks ${audio.chunks} rms ${audio.rms}\n`);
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
    ok: cornerClear && through.blue > 80 && through.white < 5 && encodedThrough.blue > 50 && encodedThrough.white < 10
      && red.percent > 1 && encodedRed > 1 && audio.chunks > 0 && audio.rms > 0.01,
    box: { redPercent: red.percent, greenPercent: green.percent, png: boxPng, corner, through },
    encoded: { redPercent: encodedRed, greenPercent: encodedGreen, png: '/tmp/obst-overlay-encoded.png', through: encodedThrough },
    alert,
    audio: { chunks: audio.chunks, rms: Math.round((audio.rms || 0) * 1000) / 1000 },
  };
}

module.exports = { runOverlaySelfTest };
