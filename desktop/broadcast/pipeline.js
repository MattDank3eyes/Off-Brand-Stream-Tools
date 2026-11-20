'use strict';
// One ffmpeg process, one MPEG-TS uplink into the local relay.
// The relay copies those bytes. This module never starts a second encoder for another destination.
// Background removal, when it exists, has to sit before this encode: one camera open, one shared
// segmentation mask, scenes only composite that mask, then this single encode. Decoding the uplink
// to matte and encode again would be a second video encoder. Do not add that path.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chooseEncoder } = require('./encoders');
const { prepareSource } = require('./capture');
const { redact } = require('./redact');
const { track } = require('./proc');
const { tuneOutput } = require('./bitrate');
const { audioEncodeArgs, buildVideoOutput } = require('./encode-profile');
const { previewScaleChain } = require('./gpu-composite');
const { startFaceCutout } = require('./facecam');
const { FIRST_FRAME_MS, own, killOne, killOwnedAndWait, frameArrived } = require('./ffmpeg-child');

let current = null;
let hold = null;
let holdGen = 0;

function tryHold(kind) {
  if (hold) {
    const err = new Error(hold === 'encode'
      ? 'Preview stays off while the encoder is running.'
      : 'The capture device is open for one preview frame. Wait for that frame to finish.');
    err.code = hold === 'encode' ? 'PREVIEW_WHILE_LIVE' : 'DEVICE_BUSY';
    throw err;
  }
  hold = kind;
  return ++holdGen;
}

function releaseHold(kind, gen) {
  if (hold === kind && (gen == null || gen === holdGen)) hold = null;
}

function clearPreviewHold() {
  if (hold !== 'preview') return;
  hold = null;
  holdGen += 1;
}

async function releaseStaleCapture() {
  if ((current && current.producedFrame && current.exitCode == null && !current.signalCode) || hold === 'encode') {
    const err = new Error('Preview stays off while the encoder is running.');
    err.code = 'PREVIEW_WHILE_LIVE';
    throw err;
  }
  await killOwnedAndWait();
  current = null;
  clearPreviewHold();
  if (hold === 'encode') hold = null;
}

function parseProgress(text) {
  const parts = String(text || '').split(/progress=/);
  if (parts.length < 2) return { bitrate: null, fps: null, dropped: null };
  const block = parts[parts.length - 2];
  const grab = (key) => {
    const m = new RegExp('(?:^|\\n)\\s*' + key + '=([^\\s]+)').exec(block);
    return m ? m[1] : null;
  };
  const fps = grab('fps');
  const bitrate = grab('bitrate');
  const dropped = grab('drop_frames');
  const lagged = grab('dup_frames');
  const fpsN = fps && fps !== 'N/A' ? Number(fps) : null;
  const droppedN = dropped != null && dropped !== 'N/A' ? Number(dropped) : null;
  const laggedN = lagged != null && lagged !== 'N/A' ? Number(lagged) : null;
  return {
    fps: Number.isFinite(fpsN) ? fpsN : null,
    bitrate: bitrate && bitrate !== 'N/A' ? bitrate : null,
    dropped: Number.isFinite(droppedN) ? droppedN : null,
    lagged: Number.isFinite(laggedN) ? laggedN : null,
  };
}

function outputChain(output) {
  if (!output || !output.w || !output.h) return '';
  const { scaleFilter } = require('./output-settings');
  const fps = Number(output.fps) || 0;
  let chain = scaleFilter(output.scaler || 'cpu', output.w, output.h);
  if (fps) chain += `,fps=${fps}`;
  return chain;
}

function spliceEncodeScale(graphs, chain) {
  if (!chain) return { graphs, label: '', vf: '' };
  const has = (pad) => graphs.some((row) => row.includes(pad));
  if (has('[enc]')) {
    let found = false;
    const next = graphs.map((row) => {
      if (found || !row.includes('[enc]')) return row;
      found = true;
      return row.replace('[enc]', '[vpre]');
    });
    if (found) {
      next.push(`[vpre]${chain}[enc]`);
      return { graphs: next, label: '[enc]', vf: '' };
    }
  }
  const pad = has('[vbase]') ? '[vbase]' : has('[vlayout]') ? '[vlayout]' : has('[vout]') ? '[vout]' : '';
  if (!pad) return { graphs, label: '', vf: chain };
  return { graphs: graphs.concat(`${pad}${chain}[enc]`), label: '[enc]', vf: '' };
}

function placeProgram(graphs, videoIndex, box) {
  const scene = require('../scene-edit');
  graphs.push(scene.programFilter(videoIndex, box));
  return '[vlayout]';
}

function buildFfmpegArgs({ plan, input, muted, seconds, port, progressFile }) {
  if (input.faceBox && input.overlayGraph) {
    input = Object.assign({}, input, { overlayGraph: require('../scene-edit').placeFace(input.overlayGraph, input.faceBox) });
  }
  const args = ['-hide_banner', '-loglevel', input.reportInput ? 'info' : 'error', '-nostdin', ...plan.preInput];
  let next = 0;
  let videoIndex = null;
  if (input.video) {
    videoIndex = next;
    next += 1;
    args.push(...input.video);
  }
  if (input.facePipe) {
    const f = input.facePipe;
    next += 1;
    args.push('-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${f.width}x${f.height}`, '-r', String(f.fps), '-i', 'pipe:3');
  } else if (input.faceVideo) {
    next += 1;
    args.push(...input.faceVideo);
  }
  const extraAudio = !muted && Array.isArray(input.audioInputs) ? input.audioInputs : [];
  const audioIndexes = [];
  for (const group of extraAudio) {
    audioIndexes.push(next);
    next += 1;
    args.push(...group);
  }
  let audioIndex = null;
  if (!muted && !extraAudio.length && input.audio) {
    audioIndex = next;
    next += 1;
    args.push(...input.audio);
  }
  let browserIndex = null;
  if (input.browserPipe && input.browserPipe.width && input.browserPipe.height) {
    const b = input.browserPipe;
    browserIndex = next;
    next += 1;
    args.push('-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${b.width}x${b.height}`, '-r', String(b.fps || 15), '-i', `pipe:${b.fd || 3}`);
  }
  let overlayAudioIndex = null;
  if (input.overlayAudio && !muted) {
    overlayAudioIndex = next;
    next += 1;
    args.push('-f', 's16le', '-ar', '48000', '-ac', '1', '-i', `pipe:${input.overlayAudio.fd}`);
  }
  if (seconds) args.push('-t', String(seconds));
  const shaped = input.encodeProfile ? buildVideoOutput(plan.id, Object.assign({}, input.encodeProfile, input.videoKbps ? { kbps: input.videoKbps } : {})) : plan.output;
  let output = tuneOutput(shaped, {
    kbps: input.videoKbps,
    fps: (input.output && input.output.fps) || (input.outputRate && input.outputRate.fps) || (input.encodeProfile && input.encodeProfile.fps),
    keyframeSec: input.encodeProfile && input.encodeProfile.keyframeSec,
  }).slice();
  const bgrCard = (input.video || []).includes('bgr24') && plan.id === 'h264_nvenc';
  if (bgrCard) {
    output = output.filter((arg, i, arr) => arg !== '-pix_fmt' && arr[i - 1] !== '-pix_fmt');
    if (!input.videoFilter) input.videoFilter = 'format=bgr0';
    else if (!String(input.videoFilter).includes('format=bgr0')) input.videoFilter += ',format=bgr0';
  }
  let graphs = [];
  const browserOn = browserIndex !== null && videoIndex !== null;
  const programOn = !!(input.programBox && videoIndex !== null);
  const previewSplit = input.previewMjpeg && videoIndex !== null && !input.overlayGraph && !browserOn;
  const encLabel = bgrCard ? 'format=bgr0[enc]' : '[enc]';
  const programLabel = programOn ? placeProgram(graphs, videoIndex, input.programBox) : '';
  if (browserOn) {
    let src = programLabel || `[${videoIndex}:v]`;
    if (input.overlayGraph) {
      let face = input.overlayGraph.replace(/\[vout\]$/, '[vface]');
      if (programOn) face = face.replace(`[${videoIndex}:v]`, '[vlayout]');
      graphs.push(face);
      src = '[vface]';
    }
    graphs.push(`${src}[${browserIndex}:v]overlay=0:0:format=auto:eof_action=pass[vbase]`);
    if (input.previewMjpeg) {
      const head = bgrCard ? `[vbase]split=2[raw][prev];[raw]${encLabel};` : `[vbase]split=2[enc][prev];`;
      graphs.push(`${head}[prev]${previewScaleChain(input.compositeKind)}[pout]`);
    }
  } else if (previewSplit || programOn) {
    let src = programLabel || `[${videoIndex}:v]`;
    const head = bgrCard ? `${src}split=2[raw][prev];[raw]${encLabel};` : `${src}split=2[enc][prev];`;
    graphs.push(`${head}[prev]${previewScaleChain(input.compositeKind)}[pout]`);
  }
  let overlayPreview = false;
  if (!browserOn && input.overlayGraph) {
    if (input.previewMjpeg && !programOn) {
      overlayPreview = true;
      graphs.push(input.overlayGraph.replace(/\[vout\]$/, '[vcomp]'));
      graphs.push(`[vcomp]split=2[enc][prev];[prev]${previewScaleChain(input.compositeKind)}[pout]`);
    } else graphs.push(programOn ? input.overlayGraph.replace(`[${videoIndex}:v]`, '[vlayout]') : input.overlayGraph);
  }
  const scaled = spliceEncodeScale(graphs, outputChain(input.output));
  graphs = scaled.graphs;
  if (input.audioFilter && extraAudio.length) graphs.push(input.audioFilter);
  let audioMap = null;
  if (overlayAudioIndex !== null && input.audioFilter && extraAudio.length) {
    graphs.push(`[aout][${overlayAudioIndex}:a]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout2]`);
    audioMap = '[aout2]';
  } else if (overlayAudioIndex !== null && audioIndex !== null) {
    graphs.push(`[${audioIndex}:a][${overlayAudioIndex}:a]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout2]`);
    audioMap = '[aout2]';
  } else if (overlayAudioIndex !== null) audioMap = `${overlayAudioIndex}:a`;
  if (graphs.length) args.push('-filter_complex', graphs.join(';'));
  const browserPreview = browserOn && input.previewMjpeg;
  const programPreview = programOn && input.previewMjpeg && !browserOn;
  const finalPreview = previewSplit || browserPreview || programPreview || overlayPreview;
  if (videoIndex !== null) {
    const rawFilter = [input.videoFilter, scaled.vf].filter(Boolean).join(',');
    if (!scaled.label && !previewSplit && !browserOn && !programOn && !input.overlayGraph && rawFilter) args.push('-vf', rawFilter);
    if (scaled.label || finalPreview) args.push('-map', scaled.label || '[enc]', ...output);
    else if (browserOn) args.push('-map', '[vbase]', ...output);
    else if (programOn) args.push('-map', '[vlayout]', ...output);
    else args.push('-map', input.overlayGraph ? '[vout]' : `${videoIndex}:v:0`, ...output);
  } else args.push('-vn');
  if (audioMap === '[aout2]' || (input.audioFilter && extraAudio.length)) {
    args.push('-map', audioMap || '[aout]', ...audioEncodeArgs(input.encodeProfile));
  } else if (audioMap) args.push('-map', audioMap, ...audioEncodeArgs(input.encodeProfile));
  else if (audioIndex !== null) args.push('-map', `${audioIndex}:a:0`, ...audioEncodeArgs(input.encodeProfile));
  else args.push('-an');
  if (graphs.join(';').includes('[ahear]')) args.push('-map', '[ahear]', '-f', 'pulse', 'default');
  if (progressFile) args.push('-progress', progressFile);
  args.push('-flush_packets', '1', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', `tcp://127.0.0.1:${port}`);
  if (finalPreview) args.push('-map', '[pout]', '-an', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1');
  return args;
}

function validateArgs(args, { video }) {
  const videoEncoders = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '-c:v') videoEncoders.push(args[i + 1]);
  const mainEncoders = videoEncoders.filter((id) => id !== 'mjpeg');
  if (video && mainEncoders.length !== 1) {
    throw new Error('the send must use one video encoder');
  }
  if (!video && videoEncoders.length !== 0) throw new Error('an audio-only send does not start a video encoder');
  const outputs = args.filter((a) => typeof a === 'string' && a.startsWith('tcp://'));
  if (outputs.length !== 1) throw new Error('the send must have one uplink');
  if (/token=|stream[_-]?key|Bearer /i.test(args.join(' '))) throw new Error('encoder arguments must not carry secrets');
  return { videoEncoders, output: outputs[0] };
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  child.kill('SIGINT');
  const kill = setTimeout(() => killOne(child), 2000);
  if (kill.unref) kill.unref();
}

function tell(log, event) {
  if (typeof log === 'function') {
    try { log(event); } catch { /* logging must not keep the device open */ }
  }
}

async function startBroadcast(opts) {
  if (current && current.producedFrame && current.exitCode == null && !current.signalCode) {
    const err = new Error('an encoder is already running');
    err.code = 'ENCODER_BUSY';
    throw err;
  }
  await killOwnedAndWait();
  current = null;
  clearPreviewHold();
  if (hold === 'encode') hold = null;
  const held = tryHold('encode');
  const report = opts.report || await require('./encoders').probeEncoders(opts);
  const plan = chooseEncoder(report, { allowSoftware: opts.allowSoftware === true });
  if (!plan) {
    releaseHold('encode', held);
    const err = new Error('No hardware H.264 encoder is usable. Turn on software H.264 to send on the CPU.');
    err.code = 'SOFTWARE_ENCODE_OFF';
    throw err;
  }
  const input = await prepareSource(opts.source, { platform: opts.platform || process.platform, env: opts.env || process.env, exists: opts.exists, discovery: opts.discovery, capture: opts.capture, desktop: opts.desktop, audioMix: opts.audioMix, face: opts.face, mjpegDecode: opts.mjpegDecode });
  if (opts.videoKbps) input.videoKbps = opts.videoKbps;
  if (opts.encodeProfile) input.encodeProfile = opts.encodeProfile;
  if (opts.captureEpochMs) input.captureEpochMs = opts.captureEpochMs;
  if (opts.programBox) input.programBox = opts.programBox;
  if (opts.faceBox) input.faceBox = opts.faceBox;
  const previewSource = opts.source === 'capture' || opts.source === 'camera';
  if (input.video && (previewSource || !!input.overlayGraph) && !(input.programBox && input.overlayGraph)) input.previewMjpeg = true;
  if (opts.output && opts.output.w && opts.output.h) {
    const { chooseScaler } = require('./output-settings');
    input.output = {
      w: Number(opts.output.w),
      h: Number(opts.output.h),
      fps: Number(opts.output.fps) === 60 ? 60 : 30,
      scaler: opts.output.scaler || chooseScaler(plan.id),
    };
  }
  if (opts.browserOverlay && opts.browserOverlay.width && opts.browserOverlay.height) {
    input.browserPipe = {
      width: opts.browserOverlay.width,
      height: opts.browserOverlay.height,
      fps: opts.browserOverlay.fps || 15,
      fd: input.facePipe ? 4 : 3,
    };
    if (opts.muted !== true) input.overlayAudio = { fd: input.browserPipe.fd + 1 };
    if (input.video) input.previewMjpeg = true;
  }
  if (!input.ok || !input.runnable) {
    releaseHold('encode', held);
    const err = new Error(input.blocker || input.note || 'This source is not runnable here.');
    err.code = 'SOURCE_UNAVAILABLE';
    throw err;
  }
  const hasAudio = opts.muted !== true && (!!input.audio || (input.audioInputs && input.audioInputs.length > 0));
  let session;
  try {
    session = await opts.relay.arm({ sinks: opts.sinks, audio: hasAudio });
  } catch (e) {
    releaseHold('encode', held);
    throw e;
  }
  const progressFile = opts.progressFile || path.join(os.tmpdir(), `ob-progress-${process.pid}.txt`);
  try { fs.rmSync(progressFile, { force: true }); } catch { /* a fresh file is written by ffmpeg */ }
  const ffmpegArgs = buildFfmpegArgs({
    plan, input, muted: opts.muted === true, seconds: opts.seconds, port: session.mediaPort, progressFile,
  });
  validateArgs(ffmpegArgs, { video: !!input.video });
  const ffmpeg = opts.ffmpegPath || 'ffmpeg';
  const stdio = [input.stdinFrames ? 'pipe' : 'ignore', (input.previewMjpeg || input.browserPipe) ? 'pipe' : 'ignore', 'pipe'];
  if (input.facePipe) stdio.push('pipe');
  if (input.browserPipe) stdio.push('pipe');
  if (input.overlayAudio) stdio.push('pipe');
  const child = own(spawn(ffmpeg, ffmpegArgs, { stdio }));
  // A paused publisher does not surface the encoder's TCP close. Releasing
  // backpressure here lets that close finish the session.
  child.on('exit', () => {
    try { if (opts.relay && typeof opts.relay.releasePublisher === 'function') opts.relay.releasePublisher(); } catch { /* relay already closed */ }
  });
  const browserStdin = input.browserPipe ? child.stdio[input.browserPipe.fd] : null;
  const overlayAudioStdin = input.overlayAudio ? child.stdio[input.overlayAudio.fd] : null;
  const endOverlayPipes = () => {
    try { if (browserStdin) browserStdin.end(); } catch { /* already closed */ }
    try { if (overlayAudioStdin) overlayAudioStdin.end(); } catch { /* already closed */ }
  };
  if (input.stdinFrames && typeof opts.feedStdin === 'function') {
    try { opts.feedStdin(child.stdin); } catch { /* the grabber reports its own failure */ }
  }
  const encodeStarted = Date.now();
  tell(opts.log, { type: 'start', args: ffmpegArgs, pid: child.pid, at: encodeStarted });
  current = child;
  const faceJob = input.faceCutout ? startFaceCutout({
    ffmpegPath: ffmpeg,
    videoArgs: input.faceCutout.video,
    sink: child.stdio[3],
    width: input.faceCutout.width,
    height: input.faceCutout.height,
  }) : null;
  const stopFace = () => { if (faceJob) faceJob.stop(); };
  const sampler = track(child.pid);
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
  if (input.previewMjpeg && child.stdout && typeof opts.onPreviewJpeg === 'function') {
    const { JpegSplitter } = require('./preview-pump');
    const splitter = new JpegSplitter();
    child.stdout.on('data', (chunk) => {
      for (const jpeg of splitter.push(chunk)) {
        if (jpeg.length >= 64) opts.onPreviewJpeg(jpeg);
      }
    });
  }
  child.on('error', () => {});
  let connected = false;
  const firstFrameMs = opts.firstFrameMs || FIRST_FRAME_MS;
  let sawFrame = false;
  let watchdogFired = false;
  const noteFrame = () => {
    if (sawFrame) return;
    sawFrame = true;
    child.producedFrame = true;
    tell(opts.log, { type: 'first-frame', ms: Date.now() - encodeStarted, pid: child.pid });
  };
  const progressPoll = setInterval(() => {
    try {
      if (frameArrived(fs.readFileSync(progressFile, 'utf8'))) noteFrame();
    } catch { /* ffmpeg has not written progress yet */ }
  }, 200);
  const watchdog = setTimeout(() => {
    if (sawFrame || child.exitCode != null || child.signalCode) return;
    watchdogFired = true;
    killOne(child);
  }, firstFrameMs);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('encoder did not reach the relay'), { code: 'ENCODER_TIMEOUT' })), opts.connectTimeoutMs || 15000);
      const finish = () => { clearTimeout(timer); clearTimeout(watchdog); clearInterval(progressPoll); };
      session.live.then(() => { connected = true; noteFrame(); finish(); resolve(); });
      child.once('exit', (code, signal) => {
        if (connected) return;
        finish();
        const why = watchdogFired
          ? `No frame within ${firstFrameMs} ms. ffmpeg was killed with SIGKILL so it cannot keep the device open. ${redact(stderr).trim()}`.trim()
          : (redact(stderr).trim() || `encoder exited ${code === null ? signal : code}`);
        reject(Object.assign(new Error(why), { code: watchdogFired ? 'FRAME_WATCHDOG' : 'ENCODER_EXIT', args: ffmpegArgs, stderr: redact(stderr), exitCode: code }));
      });
    });
  } catch (e) {
    clearTimeout(watchdog);
    clearInterval(progressPoll);
    stopFace();
    endOverlayPipes();
    killOne(child);
    current = null;
    sampler.stop();
    releaseHold('encode', held);
    await opts.relay.abort();
    tell(opts.log, { type: 'fail', ms: Date.now() - encodeStarted, message: e.message, stderr: redact(stderr), exitCode: e.exitCode, pid: child.pid });
    const hung = e.code === 'FRAME_WATCHDOG' || e.code === 'ENCODER_TIMEOUT' || jpegDecodeFailed(`${e && e.message}\n${stderr}`);
    if (!opts._mjpegSoftwareRetried && (input.video || []).includes('mjpeg_cuvid') && hung) {
      return startBroadcast({
        ...opts,
        _mjpegSoftwareRetried: true,
        mjpegDecode: { id: 'software', detail: 'mjpeg_cuvid hung or failed on this capture. Decode fell back to software.' },
      });
    }
    e.ffmpegArgs = ffmpegArgs;
    e.stderr = redact(stderr);
    throw e;
  }
  clearTimeout(watchdog);
  clearInterval(progressPoll);
  let durationCap = null;
  if (opts.seconds) {
    durationCap = setTimeout(() => killOne(child), (Number(opts.seconds) + 8) * 1000);
    child.once('exit', () => clearTimeout(durationCap));
  }
  const done = session.done.then((status) => {
    if (durationCap) clearTimeout(durationCap);
    stopFace();
    const sample = sampler.stop();
    if (current === child) current = null;
    releaseHold('encode', held);
    return {
      plan: { id: plan.id, kind: plan.kind, codec: plan.codec, label: plan.label },
      input: { note: input.note || '', executed: !!input.executed },
      status,
      sample,
      stderr: redact(stderr),
      pid: child.pid,
    };
  });
  return {
    pid: child.pid,
    plan,
    levels: input.levels || null,
    progressFile,
    requestedFps: input.outputRate ? input.outputRate.fps : null,
    args: ffmpegArgs,
    done,
    browserStdin,
    overlayAudioStdin,
    async stop() {
      stopFace();
      endOverlayPipes();
      stopChild(child);
      return done;
    },
  };
}

function stripHardwareDecode(video) {
  const out = [];
  for (let i = 0; i < (video || []).length; i++) {
    if (video[i] === '-hwaccel' && (video[i + 1] === 'cuda' || video[i + 1] === 'vaapi')) {
      i += 1;
      if (video[i + 1] === '-hwaccel_device') i += 2;
      continue;
    }
    if (video[i] === '-c:v' && video[i + 1] === 'mjpeg_cuvid') { i += 1; continue; }
    out.push(video[i]);
  }
  return out;
}

function jpegDecodeFailed(text) {
  return /cuvid|Invalid data|No JPEG|EOI before|mjpeg_cuvid/i.test(String(text || ''));
}

function encoderRunning() {
  return !!(current && current.exitCode === null && !current.signalCode);
}

async function previewFrame({ source = 'test', outFile, platform, env, exists, ffmpegPath = 'ffmpeg', capture, desktop, face, mjpegDecode, firstFrameMs = FIRST_FRAME_MS, log } = {}) {
  if (encoderRunning() && current && current.producedFrame) {
    const err = new Error('Preview stays off while the encoder is running.');
    err.code = 'PREVIEW_WHILE_LIVE';
    throw err;
  }
  await releaseStaleCapture();
  const held = tryHold('preview');
  try {
    const input = await prepareSource(source, { platform, env, exists, capture, desktop, face, preview: true, mjpegDecode });
    if (!input.ok || !input.runnable || !input.video) {
      const err = new Error(input.blocker || 'This source has no still frame here.');
      err.code = 'SOURCE_UNAVAILABLE';
      throw err;
    }
    const mjpeg = (input.video || []).includes('mjpeg') || (input.video || []).includes('mjpeg_cuvid');
    const frameCount = mjpeg ? '16' : '1';
    const attempts = [input.video];
    if ((input.video || []).includes('mjpeg_cuvid')) attempts.push(stripHardwareDecode(input.video));
    let lastErr = null;
    for (let n = 0; n < attempts.length; n++) {
      const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...attempts[n], '-frames:v', frameCount, '-an', '-f', 'image2', '-update', '1', outFile];
      try {
        const result = await runPreviewOnce(ffmpegPath, args, outFile, { firstFrameMs, log });
        return { outFile, args, stderr: result.stderr, code: 0, firstFrameMs: result.firstFrameMs, fallback: n > 0 ? 'software-mjpeg' : '' };
      } catch (e) {
        lastErr = e;
        if (n + 1 < attempts.length) continue;
      }
    }
    const failed = lastErr || new Error('preview failed');
    failed.code = failed.code || 'PREVIEW_FAILED';
    throw failed;
  } finally {
    releaseHold('preview', held);
  }
}

function runPreviewOnce(ffmpegPath, args, outFile, { firstFrameMs = FIRST_FRAME_MS, log } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = own(spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] }));
    tell(log, { type: 'start', args, pid: child.pid, at: started });
    let err = '';
    let firstAt = null;
    let timedOut = false;
    let settled = false;
    const stopTimers = () => { clearInterval(poll); clearTimeout(watchdog); };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      stopTimers();
      fn(value);
    };
    const poll = setInterval(() => {
      try {
        if (!firstAt && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
          firstAt = Date.now();
          tell(log, { type: 'first-frame', ms: firstAt - started, pid: child.pid });
        }
      } catch { /* the file is not there yet */ }
    }, 50);
    const watchdog = setTimeout(() => {
      if (firstAt || child.exitCode != null || child.signalCode) return;
      timedOut = true;
      killOne(child);
    }, firstFrameMs);
    child.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    child.on('error', (e) => settle(reject, Object.assign(e, { args, stderr: redact(err), code: 'PREVIEW_FAILED' })));
    child.on('close', (code, signal) => {
      const stderr = redact(err);
      if (!firstAt && (timedOut || signal === 'SIGKILL')) {
        const message = timedOut
          ? `No preview frame within ${firstFrameMs} ms. ffmpeg was killed with SIGKILL so it cannot keep the device open. ${stderr}`.trim()
          : `The preview ffmpeg was killed with SIGKILL before it wrote a frame, so the device can be opened again. ${stderr}`.trim();
        const error = new Error(message);
        error.code = 'PREVIEW_WATCHDOG';
        error.args = args;
        error.stderr = stderr;
        error.exitCode = code;
        error.signal = signal || 'SIGKILL';
        error.pid = child.pid;
        tell(log, { type: 'fail', ms: Date.now() - started, message, stderr, exitCode: code, pid: child.pid });
        settle(reject, error);
        return;
      }
      if (code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
        if (!firstAt) {
          firstAt = Date.now();
          tell(log, { type: 'first-frame', ms: firstAt - started, pid: child.pid });
        }
        settle(resolve, { stderr, firstFrameMs: firstAt - started, pid: child.pid });
        return;
      }
      const error = new Error(stderr.trim() || `preview exited ${code === null ? signal : code}`);
      error.code = 'PREVIEW_FAILED';
      error.args = args;
      error.stderr = stderr;
      error.exitCode = code;
      error.signal = signal;
      tell(log, { type: 'fail', ms: Date.now() - started, message: error.message, stderr, exitCode: code, pid: child.pid });
      settle(reject, error);
    });
  });
}

async function remuxCopy({ inFile, outFile, ffmpegPath = 'ffmpeg' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', inFile, '-c', 'copy', outFile];
  if (args.includes('libx264') || args.filter((a) => a === '-c:v').length) {
    throw new Error('passthrough remux must not name a video encoder');
  }
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + d.toString()).slice(-1500); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(redact(err).trim() || `remux exited ${code}`))));
  });
  return args;
}

function parseNegotiated(stderr) {
  const m = /Stream #\d+:\d+[^\n]*Video:\s*([^,\n]+),\s*([^,\n]+),\s*(\d+)x(\d+)[^\n]*?([0-9.]+)\s*(?:fps|tbr)/i.exec(String(stderr || ''));
  if (!m) return null;
  return { codec: m[1].trim(), pixel: m[2].trim(), width: Number(m[3]), height: Number(m[4]), fps: Number(m[5]) };
}

module.exports = {
  buildFfmpegArgs, validateArgs, startBroadcast, encoderRunning, previewFrame, remuxCopy, tryHold, releaseHold, parseNegotiated, parseProgress, frameArrived,
};
