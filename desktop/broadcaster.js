'use strict';
// Desktop broadcaster window. Capture and encode stay in one ffmpeg process (desktop/broadcast).
// The renderer never receives the relay token, a stream key, or an ffmpeg argument list.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu } = require('electron');
const { createRelay } = require('./broadcast/relay');
const { probeEncoders, chooseEncoder } = require('./broadcast/encoders');
const { startBroadcast, previewFrame } = require('./broadcast/pipeline');
const { killOwned } = require('./broadcast/ffmpeg-child');
const { SINKS, assertSinkId, assertNotRemote } = require('./broadcast/sinks');
const { SOURCES, OS_TARGETS, prepareSource } = require('./broadcast/capture');
const { discover } = require('./broadcast/devices');
const { redact } = require('./broadcast/redact');
const { parseRtmpTarget, startPassthrough } = require('./broadcast/rtmp');
const { describeSession } = require('./broadcast/session');
const { captureSenderAllowed } = require('./account-gate');
const { parseVideoKbps } = require('./broadcast/bitrate');
const { lastRms } = require('./broadcast/audio-devices');
const { suggestCaptureMode } = require('./broadcast/v4l2');
const { diagnosticReport } = require('./broadcast/diagnostics');
const { parseProgress } = require('./broadcast/pipeline');
const { readProc, USER_HZ } = require('./broadcast/proc');
const { ALPHA_VERSION } = require('./updates');
const { blockedLaunchMessage } = require('./instance');

const SOURCE_IDS = new Set(SOURCES.map((s) => s.id));
let relay = null;
let logger = console;
function setLogger(next) { logger = next || console; }
function notifyUpdate(info) { send('bc-update', info || { ready: false }); }
let report = null;
let machine = null;
let active = null;
let copy = null;
let copyDetach = null;
let win = null;
let pulse = null;
let ipcReady = false;
let stopRequested = false;
let cutoutReady = false;
let localOrigin = '';

function setLocalOrigin(origin) { localOrigin = origin; }

let destinationsProvider = async () => ({ available: false, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'Custom RTMP is the direct path. Sign-in does not fill in a stream key.' });
function setDestinationsProvider(fn) { destinationsProvider = fn; }

function fromBroadcast(event) {
  const url = event && event.senderFrame ? event.senderFrame.url : '';
  return captureSenderAllowed(url, localOrigin);
}

function userDir() {
  return path.join(app.getPath('userData'), 'broadcaster');
}

async function ensureRelay() {
  if (!relay) {
    relay = await createRelay({ dir: userDir() });
    report = await probeEncoders();
    machine = await discover();
    logEnumeration(machine);
  }
  return relay;
}

function logEnumeration(info) {
  const rows = (info && info.captureDevices) || [];
  const lines = rows.map((d) => `${d.path} ${d.friendly || d.name || ''} role=${d.role || ''} selectable=${d.selectable ? 'yes' : 'no'} ${d.skipReason || d.probeError || ''}`.trim());
  logger.info(`alpha ${ALPHA_VERSION} enumerated ${rows.length} video node${rows.length === 1 ? '' : 's'}${lines.length ? ':\n' + lines.join('\n') : '.'}`);
  if (info && info.videoNotes && info.videoNotes.length) logger.info(info.videoNotes.join(' '));
  if (info && info.mjpegDecode) logger.info(`mjpeg decode ${info.mjpegDecode.id}. ${info.mjpegDecode.detail || ''}`);
  const audioNotes = info && info.audioDevices && info.audioDevices.notes;
  if (audioNotes && audioNotes.length) logger.info(audioNotes.join(' '));
}

function publicReport(r) {
  return {
    ffmpeg: !!(r && r.ffmpeg),
    error: r && r.error || '',
    softwareListed: !!(r && r.softwareListed),
    leftUnused: (r && r.leftUnused) || [],
    ladder: (r && r.ladder) || '',
    hardware: ((r && r.hardware) || []).map((h) => ({
      id: h.id, vendor: h.vendor || '', usable: !!h.usable, probed: h.probed !== false, reason: h.reason || '', advice: h.advice || '',
    })),
  };
}

function publicMachine(m) {
  if (!m) return null;
  return {
    ffmpeg: { path: m.ffmpeg.path, version: m.ffmpeg.version, pipewire: !!m.ffmpeg.pipewire, error: m.ffmpeg.error || '' },
    screens: m.screens,
    screensError: m.screensError || '',
    cameras: m.cameras,
    mic: m.mic ? { pulse: !!m.mic.pulse, pipewire: !!m.mic.pipewire } : null,
    wayland: m.wayland ? { ok: !!m.wayland.ok, executed: !!m.wayland.executed, blocker: m.wayland.blocker || '' } : null,
    ladder: m.ladder,
    captureDevices: (m.captureDevices || []).map((d) => {
      const suggestion = suggestCaptureMode(d.modes || []);
      return {
        path: d.path, name: d.name, product: d.product || '',
        friendly: d.friendly || d.name, role: d.role || '',
        usb: d.usb || '', index: d.index == null ? null : d.index,
        cardAudioId: d.cardAudioId || '',
        capture: d.capture !== false, selectable: !!d.selectable, metadata: !!d.metadata,
        skipReason: d.skipReason || '', probeError: d.probeError || '', tool: d.tool || '',
        suggestion: suggestion.reason || '',
        modes: (d.modes || []).map((mode) => ({ ...mode, suggested: !!(suggestion.mode && suggestion.mode.id === mode.id) })),
      };
    }),
    mjpegDecode: m.mjpegDecode || null,
    videoNotes: m.videoNotes || [],
    audioDevices: ((m.audioDevices && m.audioDevices.devices) || []).map((d) => ({ id: d.id, backend: d.backend, name: d.name, label: d.label, monitor: !!d.monitor, builtIn: !!d.builtIn, selectable: d.selectable !== false, reason: d.reason || '' })),
    audioNotes: (m.audioDevices && m.audioDevices.notes) || [],
    gpu: m.gpu || null,
    session: describeSession(),
    windowsExecuted: !!(m.windows && m.windows.executed),
    macExecuted: !!(m.mac && m.mac.executed),
  };
}

async function sourceNotes() {
  const notes = {};
  for (const src of SOURCES) {
    const plan = await prepareSource(src.id, { discovery: machine });
    notes[src.id] = plan.note || plan.blocker || '';
  }
  return notes;
}

function parseGo(body) {
  if (!body || typeof body !== 'object') throw new Error('bad request');
  if (!SOURCE_IDS.has(body.source)) throw new Error('unknown source');
  if (!Array.isArray(body.sinks) || !body.sinks.length) throw new Error('pick at least one local sink');
  const sinks = [];
  for (const id of body.sinks) {
    assertNotRemote(id);
    sinks.push(assertSinkId(id).id);
  }
  const slots = [];
  const pushSlot = (url, key) => {
    if ((url && String(url).trim()) || (key && String(key).trim())) slots.push({ url, key });
  };
  pushSlot(body.rtmpUrl, body.rtmpKey);
  pushSlot(body.rtmpUrl2, body.rtmpKey2);
  if (slots.length > 3) throw new Error('At most 3 custom destinations. Each one is a separate upload.');
  let capture = null;
  if (body.source === 'capture') {
    const devices = (machine && machine.captureDevices) || [];
    const dev = devices.find((d) => d.path === body.videoDevice);
    if (!dev) throw new Error('Select a capture device from the list. No device is opened otherwise.');
    const mode = (dev.modes || []).find((m) => m.id === body.modeId);
    if (!mode) throw new Error('Select a mode the device listed. 1080p60 is used only when 1920x1080 at 60 or 59.94 was listed.');
    if (mode.selectable === false) throw new Error(dev.skipReason || 'That mode has no listed frame rate. 60 fps is not assumed.');
    if (dev.selectable === false) throw new Error(dev.skipReason || 'That video node cannot be selected.');
    capture = { device: dev, mode };
  }
  let face = null;
  if (body.faceDevice) {
    const devices = (machine && machine.captureDevices) || [];
    const dev = devices.find((d) => d.path === body.faceDevice);
    if (!dev) throw new Error('Select a face camera from the list.');
    const mode = (dev.modes || []).find((m) => m.id === body.faceModeId);
    if (!mode) throw new Error('Select a listed mode for the face camera. Its frame rate is not changed to 60.');
    if (capture && dev.path === capture.device.path) throw new Error('The face camera and the capture card are the same device. The capture card is not cut out.');
    if (dev.role === 'capture-card') throw new Error('That device is the capture card. Cutout stays on a separate face camera.');
    face = { device: dev, mode, cutout: body.faceCutout === true, modelReady: cutoutReady };
    if (face.cutout && !cutoutReady) throw new Error('Face cutout is not available because the segmentation model did not load.');
  }
  const audioList = (machine && machine.audioDevices && machine.audioDevices.devices) || [];
  const pickAudio = (id, label) => {
    if (!id) return null;
    const row = audioList.find((a) => a.id === id);
    if (!row || row.selectable === false) throw new Error(`Select a listed ${label}, or leave it empty.`);
    return row;
  };
  return {
    source: body.source,
    sinks,
    muted: body.muted === true,
    allowSoftware: body.allowSoftware === true,
    videoKbps: parseVideoKbps(body.videoKbps),
    destinations: slots.map((s) => parseRtmpTarget(s.url, s.key)),
    capture,
    face,
    audioMix: body.source === 'capture' ? {
      card: pickAudio(body.cardAudio, 'capture-card audio device'),
      mic: pickAudio(body.micAudio, 'microphone'),
      cardVolume: body.cardVolume,
      micVolume: body.micVolume,
      cardMuted: body.cardMuted === true,
      micMuted: body.micMuted === true,
      masterMuted: body.muted === true,
    } : null,
  };
}

function stopPulse() {
  if (pulse) clearInterval(pulse);
  pulse = null;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function readLevels(levels) {
  const out = {};
  if (!levels) return out;
  for (const key of ['card', 'mic']) {
    if (!levels[key]) continue;
    try { out[key] = lastRms(fs.readFileSync(levels[key], 'utf8')); }
    catch { out[key] = null; }
  }
  return out;
}

function deviceLost(stderr) {
  return /No such device|Device or resource busy|Input\/output error|nodata/i.test(String(stderr || ''));
}

let cpuMark = null;
function sampleCpu(pid) {
  const row = readProc(pid);
  const at = Date.now();
  if (!row.available) return { available: false, percent: null };
  let percent = null;
  if (cpuMark && cpuMark.pid === pid) {
    const dt = (at - cpuMark.at) / 1000;
    if (dt >= 0.2) percent = ((row.cpuTicks - cpuMark.ticks) / USER_HZ) / dt * 100;
  }
  cpuMark = { pid, at, ticks: row.cpuTicks };
  return { available: true, percent: Number.isFinite(percent) ? Math.round(percent * 10) / 10 : null };
}

function readProgressFile(file) {
  if (!file) return { bitrate: null, fps: null, dropped: null };
  try { return parseProgress(fs.readFileSync(file, 'utf8')); }
  catch { return { bitrate: null, fps: null, dropped: null }; }
}

function startPulse(plan) {
  stopPulse();
  cpuMark = null;
  pulse = setInterval(() => {
    if (!relay) return;
    const snap = relay.snapshot();
    send('bc-status', {
      phase: snap.phase === 'live' ? 'live' : snap.phase,
      publisherBytes: snap.publisherBytes,
      sinks: snap.sinks,
      plan: plan ? { id: plan.id, kind: plan.kind, label: plan.label } : null,
      levels: readLevels(active && active.levels),
      stats: readProgressFile(active && active.progressFile),
      requestedFps: active && active.requestedFps,
      cpu: active && active.pid ? sampleCpu(active.pid) : { available: false, percent: null },
    });
  }, 500);
}

function registerIpc() {
  if (ipcReady) return;
  ipcReady = true;
  ipcMain.handle('bc-load', async (event) => {
    if (!fromBroadcast(event)) throw new Error('Capture is only available on the local Broadcast page.');
    const r = await ensureRelay();
    void r;
    if (!active) {
      machine = await discover();
      logEnumeration(machine);
    }
    const chosen = chooseEncoder(report, { allowSoftware: false });
    return {
      report: publicReport(report),
      sources: SOURCES,
      sinks: SINKS,
      osTargets: OS_TARGETS,
      platform: process.platform,
      sourceNotes: await sourceNotes(),
      machine: publicMachine(machine),
      diagnostics: diagnosticReport(publicMachine(machine), { alpha: ALPHA_VERSION }),
      hardwareChosen: chosen ? { id: chosen.id, kind: chosen.kind, label: chosen.label } : null,
      destinations: await destinationsProvider().catch(() => ({ available: false, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'Custom RTMP is the direct path. Sign-in does not fill in a stream key.' })),
      backgroundRemoval: await cutoutStatus(),
      update: require('./updater').status(),
    };
  });
  ipcMain.handle('bc-apply-update', async (event) => {
    if (!fromBroadcast(event)) return { ok: false, action: 'none', message: 'Updates restart only from the Broadcast window.' };
    const result = require('./updater').apply({ live: isSending() });
    if (!result.ok) send('bc-update', { ready: true, blocked: true, message: result.message });
    return result;
  });
  ipcMain.handle('bc-go', async (event, body) => {
    if (!fromBroadcast(event)) throw new Error('Capture is only available on the local Broadcast page.');
    const opts = parseGo(body);
    await ensureRelay();
    if (active) throw new Error('an encoder is already running');
    const secrets = [];
    for (const target of opts.destinations) secrets.push(target.streamName, target.tcUrl);
    const copies = [];
    try {
      for (const target of opts.destinations) {
        const one = startPassthrough(target);
        const detach = relay.addTap(one.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
        copies.push({ one, detach });
        await one.ready;
      }
    } catch (e) {
      for (const c of copies) { try { c.detach(); } catch { /* ignore */ } await c.one.stop().catch(() => {}); }
      throw new Error(redact(e.message, secrets));
    }
    copy = copies[0] ? copies[0].one : null;
    copyDetach = copies[0] ? copies[0].detach : null;
    stopRequested = false;
    if (opts.audioMix) {
      const levelDir = path.join(os.tmpdir(), `ob-levels-${process.pid}`);
      fs.mkdirSync(levelDir, { recursive: true });
      opts.audioMix.levelDir = levelDir;
    }
    try {
      active = await startBroadcast({
        relay, report, ...opts, mjpegDecode: machine && machine.mjpegDecode,
        log: (event) => {
          if (event.type === 'start') logger.info(`encode ffmpeg start: ffmpeg ${(event.args || []).join(' ')}`);
          else if (event.type === 'first-frame') logger.info(`encode first frame in ${event.ms} ms`);
          else if (event.type === 'fail') logger.info(`encode ffmpeg failed after ${event.ms} ms: ${event.message || ''}`);
        },
      });
    } catch (e) {
      for (const c of copies) { try { c.detach(); } catch { /* ignore */ } await c.one.stop().catch(() => {}); }
      copy = null; copyDetach = null;
      throw new Error(redact(e.message, secrets));
    }
    const plan = { id: active.plan.id, kind: active.plan.kind, label: active.plan.label };
    startPulse(active.plan);
    const stopCopies = async () => {
      for (const c of copies) { try { c.detach(); } catch { /* ignore */ } await c.one.stop().catch(() => {}); }
      copy = null;
      copyDetach = null;
    };
    send('bc-status', { phase: 'live', publisherBytes: 0, sinks: opts.sinks.map((id) => ({ id })), plan, rtmp: copies.length ? 'connected' : 'off', uploads: copies.length });
    active.done.then(async (result) => {
      await stopCopies();
      if (active && active.pid === result.pid) active = null;
      stopPulse();
      send('bc-status', {
        phase: 'idle',
        done: true,
        publisherBytes: result.status.publisherBytes,
        sinks: result.status.sinks,
        plan: result.plan,
        sample: result.sample,
        rtmp: copies.length ? 'finished' : 'off',
        uploads: copies.length,
        deviceLost: !stopRequested && deviceLost(result.stderr),
      });
    }).catch(async () => {
      await stopCopies();
      active = null; stopPulse();
    });
    return { ok: true, plan, rtmp: copies.length ? 'connected' : 'off', uploads: copies.length };
  });
  ipcMain.handle('bc-stop', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    if (!active) return { ok: true };
    const handle = active;
    stopRequested = true;
    await handle.stop();
    return { ok: true };
  });
  ipcMain.handle('bc-copy-diagnostics', async (event, text) => {
    if (!fromBroadcast(event)) return { ok: false };
    const body = String(text || '').slice(0, 20000);
    if (/rtmps?:\/\//i.test(body) || /BEGIN [A-Z ]*PRIVATE KEY/.test(body)) return { ok: false };
    clipboard.writeText(body);
    return { ok: true };
  });
  ipcMain.handle('bc-preview', async (event, body) => {
    if (!fromBroadcast(event)) return { error: 'Capture is only available on the local Broadcast page.' };
    const source = body && SOURCE_IDS.has(body.source) ? body.source : 'test';
    const outFile = path.join(os.tmpdir(), `ob-preview-${process.pid}.jpg`);
    let capture = null;
    if (source === 'capture') {
      const devices = (machine && machine.captureDevices) || [];
      const dev = devices.find((d) => d.path === body.videoDevice);
      const mode = dev && (dev.modes || []).find((m) => m.id === body.modeId);
      if (!dev || !mode) return { error: 'Select a capture device and a listed mode before preview. Preview opens that device once, then closes it.' };
      capture = { device: dev, mode };
    }
    try {
      const shot = await previewFrame({
        source, outFile, capture, mjpegDecode: machine && machine.mjpegDecode,
        log: (event) => {
          if (event.type === 'start') logger.info(`preview ffmpeg start: ffmpeg ${(event.args || []).join(' ')}`);
          else if (event.type === 'first-frame') logger.info(`preview first frame in ${event.ms} ms`);
          else if (event.type === 'fail') logger.info(`preview ffmpeg failed after ${event.ms} ms exit ${event.exitCode == null ? 'killed' : event.exitCode}: ${event.message || ''}${event.stderr ? '\npreview stderr: ' + String(event.stderr).slice(-1500) : ''}`);
        },
      });
      const jpegBase64 = fs.readFileSync(outFile).toString('base64');
      return { jpegBase64, fallback: shot.fallback || '' };
    } catch (e) {
      const command = (e && e.args) ? e.args.join(' ') : '';
      const detail = [e && e.message ? e.message : 'preview failed', command ? `ffmpeg ${command}` : ''].filter(Boolean).join('\n');
      return { error: detail };
    } finally {
      fs.rmSync(outFile, { force: true });
    }
  });
}

async function openBroadcaster() {
  registerIpc();
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return win; }
  win = new BrowserWindow({
    width: 980,
    height: 1180,
    minWidth: 720,
    minHeight: 700,
    show: false,
    title: 'Off-Brand Broadcaster',
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'broadcaster-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      partition: 'broadcaster',
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; stopPulse(); });
  await win.loadFile(path.join(__dirname, 'broadcaster.html'));
  return win;
}

async function shutdownBroadcaster() {
  killOwned();
  stopPulse();
  if (active) {
    const handle = active;
    active = null;
    try { await handle.stop(); } catch { /* already stopped */ }
  }
  if (relay) {
    const r = relay;
    relay = null;
    try { await r.close(); } catch { /* already closed */ }
  }
}

async function runDemo(target) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-bc-demo-'));
  const demoRelay = await createRelay({ dir });
  const demoReport = await probeEncoders();
  const preview = path.join(dir, 'preview.jpg');
  let result;
  let screen;
  try {
    await previewFrame({ source: 'test', outFile: preview });
    const handle = await startBroadcast({
      relay: demoRelay,
      report: demoReport,
      source: 'test',
      allowSoftware: true,
      muted: false,
      sinks: SINKS.map((s) => s.id),
      seconds: 3,
    });
    result = await handle.done;
    const screenPlan = await prepareSource('screen');
    if (screenPlan.ok && screenPlan.runnable) {
      try {
        const screenHandle = await startBroadcast({
          relay: demoRelay,
          report: demoReport,
          source: 'screen',
          allowSoftware: true,
          muted: true,
          sinks: ['kick', 'rumble'],
          seconds: 2,
        });
        const screenResult = await screenHandle.done;
        const sizes = screenResult.status.sinks.map((s) => fs.statSync(s.path).size);
        screen = {
          ok: sizes.length === 2 && sizes[0] > 0 && sizes[0] === sizes[1],
          encoder: screenResult.plan.id,
          bytes: screenResult.status.publisherBytes,
          sinks: screenResult.status.sinks.length,
          blocker: sizes[0] === sizes[1] ? '' : 'screen sinks differed',
        };
      } catch (e) {
        screen = { ok: false, blocker: e.message };
      }
    } else {
      screen = { ok: false, blocker: screenPlan.blocker || screenPlan.note || 'screen capture is not runnable here' };
    }
    const jpeg = fs.readFileSync(preview).toString('base64');
    const painted = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('broadcaster window did not paint')), 10000);
      ipcMain.once('bc-painted', () => { clearTimeout(timer); resolve(); });
    });
    target.webContents.send('bc-demo', {
      allowSoftware: demoReport.hardware.every((h) => !h.usable),
      result,
      jpeg,
      screen,
    });
    await painted;
    const shot = process.env.BROADCASTER_SHOT || path.join(dir, 'broadcaster-preview.png');
    const usagePath = process.env.BROADCASTER_USAGE || path.join(dir, 'broadcaster-usage.json');
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    const image = await target.capturePage();
    fs.writeFileSync(shot, image.toPNG());
    const usage = {
      measuredOn: `${process.platform} ${process.arch}`,
      encoder: result.plan,
      sample: result.sample,
      publisherBytes: result.status.publisherBytes,
      sinks: result.status.sinks.map((s) => s.id),
      screen,
      wayland: machine && machine.wayland ? machine.wayland.blocker : '',
      hardware: publicReport(demoReport).hardware,
      leftUnused: demoReport.leftUnused,
    };
    fs.writeFileSync(usagePath, JSON.stringify(usage, null, 2) + '\n');
    console.log(JSON.stringify({ shot, usagePath, usage }));
  } finally {
    await demoRelay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Electron does not set require.main to this file, so the entry check is the argv path.
const launchedDirectly = process.argv.some((a) => path.resolve(a) === __filename);
if (launchedDirectly) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  if (!app.requestSingleInstanceLock({ alpha: ALPHA_VERSION })) {
    const text = blockedLaunchMessage({ alpha: ALPHA_VERSION, packageVersion: require('../package.json').version });
    app.whenReady().then(() => {
      dialog.showMessageBoxSync({ type: 'warning', title: text.title, message: text.message, detail: text.detail, buttons: ['OK'] });
      app.exit(0);
    }).catch(() => app.exit(0));
  } else {
    Menu.setApplicationMenu(null);
    app.whenReady().then(async () => {
      try {
        const opened = await openBroadcaster();
        if (process.env.BROADCASTER_DEMO === '1') {
          await runDemo(opened);
          await shutdownBroadcaster();
          app.exit(0);
        }
      } catch (e) {
        console.error(e && e.stack ? e.stack : e);
        app.exit(1);
      }
    });
    app.on('window-all-closed', () => { if (process.env.BROADCASTER_DEMO !== '1') app.quit(); });
    app.on('will-quit', () => { shutdownBroadcaster(); });
  }
}

async function cutoutStatus() {
  const selfie = require('./broadcast/selfie');
  try {
    await selfie.session();
    const blank = Buffer.alloc(selfie.MODEL_W * selfie.MODEL_H * 3, 20);
    const t0 = Date.now();
    await selfie.segmentPerson(blank);
    cutoutReady = true;
    return { ...selfie.status(), available: true, lastMs: Date.now() - t0 };
  } catch (e) {
    cutoutReady = false;
    return { ...selfie.status(), available: false, lastMs: null, note: e && e.message ? e.message : 'The cutout model did not load.' };
  }
}

function isSending() {
  return !!(active && active.pid);
}

module.exports = { openBroadcaster, shutdownBroadcaster, setLocalOrigin, setDestinationsProvider, setLogger, notifyUpdate, registerIpc, isSending };
