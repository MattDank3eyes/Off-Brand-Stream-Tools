'use strict';
// Desktop broadcaster window. Capture and encode stay in one ffmpeg process (desktop/broadcast).
// The renderer never receives the relay token, a stream key, or an ffmpeg argument list.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const { createRelay } = require('./broadcast/relay');
const { probeEncoders, chooseEncoder } = require('./broadcast/encoders');
const { startBroadcast, previewFrame } = require('./broadcast/pipeline');
const { SINKS, assertSinkId, assertNotRemote } = require('./broadcast/sinks');
const { SOURCES, OS_TARGETS, prepareSource } = require('./broadcast/capture');
const { discover } = require('./broadcast/devices');
const { redact } = require('./broadcast/redact');
const { parseRtmpTarget, startPassthrough } = require('./broadcast/rtmp');
const { describeSession } = require('./broadcast/session');

const SOURCE_IDS = new Set(SOURCES.map((s) => s.id));
let relay = null;
let report = null;
let machine = null;
let active = null;
let copy = null;
let copyDetach = null;
let win = null;
let pulse = null;
let ipcReady = false;

function userDir() {
  return path.join(app.getPath('userData'), 'broadcaster');
}

async function ensureRelay() {
  if (!relay) {
    relay = await createRelay({ dir: userDir() });
    report = await probeEncoders();
    machine = await discover();
  }
  return relay;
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
  return {
    source: body.source,
    sinks,
    muted: body.muted === true,
    allowSoftware: body.allowSoftware === true,
  };
}

function stopPulse() {
  if (pulse) clearInterval(pulse);
  pulse = null;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function startPulse(plan) {
  stopPulse();
  pulse = setInterval(() => {
    if (!relay) return;
    const snap = relay.snapshot();
    send('bc-status', {
      phase: snap.phase === 'live' ? 'live' : snap.phase,
      publisherBytes: snap.publisherBytes,
      sinks: snap.sinks,
      plan: plan ? { id: plan.id, kind: plan.kind, label: plan.label } : null,
    });
  }, 500);
}

function registerIpc() {
  if (ipcReady) return;
  ipcReady = true;
  ipcMain.handle('bc-load', async () => {
    const r = await ensureRelay();
    void r;
    const chosen = chooseEncoder(report, { allowSoftware: false });
    return {
      report: publicReport(report),
      sources: SOURCES,
      sinks: SINKS,
      osTargets: OS_TARGETS,
      platform: process.platform,
      sourceNotes: await sourceNotes(),
      machine: publicMachine(machine),
      hardwareChosen: chosen ? { id: chosen.id, kind: chosen.kind, label: chosen.label } : null,
    };
  });
  ipcMain.handle('bc-go', async (_e, body) => {
    const opts = parseGo(body);
    await ensureRelay();
    if (active) throw new Error('an encoder is already running');
    let output = null;
    const url = typeof body.rtmpUrl === 'string' ? body.rtmpUrl.trim() : '';
    const key = typeof body.rtmpKey === 'string' ? body.rtmpKey : '';
    if (url || key.trim()) {
      try { output = parseRtmpTarget(url, key); } catch (e) { throw new Error(redact(e.message, [url, key])); }
    }
    if (output) {
      copy = startPassthrough(output);
      copyDetach = relay.addTap(copy.stdin);
      try { await copy.ready; } catch (e) {
        if (copyDetach) copyDetach();
        copyDetach = null;
        await copy.stop();
        copy = null;
        throw new Error(redact(e.message, [output.streamName, output.tcUrl, url, key]));
      }
    }
    try {
      active = await startBroadcast({ relay, report, ...opts });
    } catch (e) {
      if (copyDetach) copyDetach();
      copyDetach = null;
      if (copy) { const c = copy; copy = null; await c.stop().catch(() => {}); }
      throw new Error(redact(e.message, output ? [output.streamName, output.tcUrl, url, key] : []));
    }
    const plan = { id: active.plan.id, kind: active.plan.kind, label: active.plan.label };
    startPulse(active.plan);
    send('bc-status', { phase: 'live', publisherBytes: 0, sinks: opts.sinks.map((id) => ({ id })), plan, rtmp: output ? 'connected' : 'off' });
    active.done.then(async (result) => {
      if (copy) { const c = copy; copy = null; if (copyDetach) copyDetach(); copyDetach = null; await c.stop().catch(() => {}); }
      if (active && active.pid === result.pid) active = null;
      stopPulse();
      send('bc-status', {
        phase: 'idle',
        done: true,
        publisherBytes: result.status.publisherBytes,
        sinks: result.status.sinks,
        plan: result.plan,
        sample: result.sample,
        rtmp: output ? 'finished' : 'off',
      });
    }).catch(async () => {
      if (copy) { const c = copy; copy = null; if (copyDetach) copyDetach(); copyDetach = null; await c.stop().catch(() => {}); }
      active = null; stopPulse();
    });
    return { ok: true, plan, rtmp: output ? 'connected' : 'off' };
  });
  ipcMain.handle('bc-stop', async () => {
    if (!active) return { ok: true };
    const handle = active;
    await handle.stop();
    return { ok: true };
  });
  ipcMain.handle('bc-preview', async (_e, body) => {
    const source = body && SOURCE_IDS.has(body.source) ? body.source : 'test';
    const outFile = path.join(os.tmpdir(), `ob-preview-${process.pid}.jpg`);
    try {
      await previewFrame({ source, outFile });
      const jpegBase64 = fs.readFileSync(outFile).toString('base64');
      return { jpegBase64 };
    } catch (e) {
      return { error: e.message || 'preview failed' };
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
  if (!app.requestSingleInstanceLock()) {
    app.quit();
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

module.exports = { openBroadcaster, shutdownBroadcaster };
