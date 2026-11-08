'use strict';
// One ffmpeg process, one MPEG-TS uplink into the local relay.
// The relay copies those bytes. This module never starts a second encoder for another destination.
// Background removal, when it exists, has to sit before this encode: one camera open, one shared
// segmentation mask, scenes only composite that mask, then this single encode. Decoding the uplink
// to matte and encode again would be a second video encoder. Do not add that path.
const { spawn } = require('child_process');
const fs = require('fs');
const { chooseEncoder } = require('./encoders');
const { prepareSource } = require('./capture');
const { redact } = require('./redact');
const { track } = require('./proc');

let current = null;

function buildFfmpegArgs({ plan, input, muted, seconds, port }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...plan.preInput];
  let next = 0;
  let videoIndex = null;
  let audioIndex = null;
  if (input.video) {
    videoIndex = next;
    next += 1;
    args.push(...input.video);
  }
  const wantAudio = !muted && input.audio;
  if (wantAudio) {
    audioIndex = next;
    args.push(...input.audio);
  }
  if (seconds) args.push('-t', String(seconds));
  if (videoIndex !== null) args.push('-map', `${videoIndex}:v:0`, ...plan.output);
  else args.push('-vn');
  if (audioIndex !== null) args.push('-map', `${audioIndex}:a:0`, '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2');
  else args.push('-an');
  args.push('-flush_packets', '1', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', `tcp://127.0.0.1:${port}`);
  return args;
}

function validateArgs(args, { video }) {
  const videoEncoders = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '-c:v') videoEncoders.push(args[i + 1]);
  if (video && videoEncoders.length !== 1) {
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
  const kill = setTimeout(() => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }, 2000);
  if (kill.unref) kill.unref();
}

async function startBroadcast(opts) {
  if (current && current.exitCode === null && !current.signalCode) {
    const err = new Error('an encoder is already running');
    err.code = 'ENCODER_BUSY';
    throw err;
  }
  const report = opts.report || await require('./encoders').probeEncoders(opts);
  const plan = chooseEncoder(report, { allowSoftware: opts.allowSoftware === true });
  if (!plan) {
    const err = new Error('No hardware H.264 encoder is usable. Turn on software H.264 to send on the CPU.');
    err.code = 'SOFTWARE_ENCODE_OFF';
    throw err;
  }
  const input = await prepareSource(opts.source, { platform: opts.platform || process.platform, env: opts.env || process.env, exists: opts.exists, discovery: opts.discovery });
  if (!input.ok || !input.runnable) {
    const err = new Error(input.blocker || input.note || 'This source is not runnable here.');
    err.code = 'SOURCE_UNAVAILABLE';
    throw err;
  }
  const session = await opts.relay.arm({ sinks: opts.sinks, audio: opts.muted !== true && !!input.audio });
  const ffmpegArgs = buildFfmpegArgs({
    plan, input, muted: opts.muted === true, seconds: opts.seconds, port: session.mediaPort,
  });
  validateArgs(ffmpegArgs, { video: !!input.video });
  const ffmpeg = opts.ffmpegPath || 'ffmpeg';
  const child = spawn(ffmpeg, ffmpegArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  current = child;
  const sampler = track(child.pid);
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
  child.on('error', () => {});
  let connected = false;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('encoder did not reach the relay'), { code: 'ENCODER_TIMEOUT' })), opts.connectTimeoutMs || 15000);
      session.live.then(() => { connected = true; clearTimeout(timer); resolve(); });
      child.once('exit', (code, signal) => {
        if (connected) return;
        clearTimeout(timer);
        reject(Object.assign(new Error(redact(stderr).trim() || `encoder exited ${code === null ? signal : code}`), { code: 'ENCODER_EXIT' }));
      });
    });
  } catch (e) {
    stopChild(child);
    current = null;
    sampler.stop();
    await opts.relay.abort();
    throw e;
  }
  const done = session.done.then((status) => {
    const sample = sampler.stop();
    if (current === child) current = null;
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
    args: ffmpegArgs,
    done,
    async stop() {
      stopChild(child);
      return done;
    },
  };
}

function encoderRunning() {
  return !!(current && current.exitCode === null && !current.signalCode);
}

async function previewFrame({ source = 'test', outFile, platform, env, exists, ffmpegPath = 'ffmpeg' } = {}) {
  if (encoderRunning()) {
    const err = new Error('Preview stays off while the encoder is running.');
    err.code = 'PREVIEW_WHILE_LIVE';
    throw err;
  }
  const input = await prepareSource(source, { platform, env, exists });
  if (!input.ok || !input.runnable || !input.video) {
    const err = new Error(input.blocker || 'This source has no still frame here.');
    err.code = 'SOURCE_UNAVAILABLE';
    throw err;
  }
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input.video, '-frames:v', '1', '-f', 'image2', '-update', '1', outFile];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + d.toString()).slice(-1500); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(outFile)) resolve({ outFile });
      else reject(Object.assign(new Error(redact(err).trim() || `preview exited ${code}`), { code: 'PREVIEW_FAILED' }));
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

module.exports = {
  buildFfmpegArgs, validateArgs, startBroadcast, encoderRunning, previewFrame, remuxCopy,
};
