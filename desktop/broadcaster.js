'use strict';
// Desktop broadcaster window. Capture and encode stay in one ffmpeg process (desktop/broadcast).
// The renderer never receives the relay token, a stream key, or an ffmpeg argument list.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, desktopCapturer, MessageChannelMain, shell } = require('electron');
if (app && app.commandLine) app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
const { createRelay } = require('./broadcast/relay');
const { probeEncoders, chooseEncoder } = require('./broadcast/encoders');
const { startBroadcast, previewFrame } = require('./broadcast/pipeline');
const { killOwned } = require('./broadcast/ffmpeg-child');
const { SINKS, assertSinkId, assertNotRemote } = require('./broadcast/sinks');
const { SOURCES, OS_TARGETS, prepareSource } = require('./broadcast/capture');
const { discover } = require('./broadcast/devices');
const { redact } = require('./broadcast/redact');
const { parseRtmpTarget, startPassthrough } = require('./broadcast/rtmp');
const { createCustomOutputs } = require('./broadcast/custom-outputs');
const { createKeyVault, safeStorageCodec } = require('./broadcast/custom-keys');
const { describeSession } = require('./broadcast/session');
const { captureSenderAllowed } = require('./account-gate');
const { parseVideoKbps } = require('./broadcast/bitrate');
const { profileFor, publicPlatforms } = require('./broadcast/platforms');
const { encodeForOutputs } = require('./broadcast/encode-profile');
const { gameCapturePlan, listenForHook } = require('./broadcast/game-hook');
const { installVulkanLayer } = require('./broadcast/vk-layer');
const { createReconnect, attachOutput } = require('./broadcast/reconnect');
const { recordingPath, mkvCopyArgs } = require('./broadcast/recording');
const { monotonicMs, clampOffset } = require('./broadcast/sync');
const { createLiveSession } = require('./broadcast/live-session');
const { explainCaptureFailure, screenBackend } = require('./broadcast/capture-owner');
const { lastRms } = require('./broadcast/audio-devices');
const { listVideoNodes } = require('./broadcast/v4l2');
const { pickBestMode, pickerModes, rememberChoice, emptyMemory, mergeDisconnected } = require('./broadcast/device-class');
const { classifyElectronSource, desktopBackend } = require('./broadcast/desktop-grab');
const { waylandSession } = require('./broadcast/session');
const { killDescendantFfmpeg } = require('./broadcast/ffmpeg-child');
const { startPortalGrab, stopPortalGrabs, setPortalLog } = require('./broadcast/portal-grab');
const { desktopPicker } = require('./broadcast/portal-session');
const { setPickKind } = require('./broadcast/pick-state');
const { withDeadline } = require('./broadcast/deadline');
const { createSettledGate, portalWaitMs, portalErrorCopy } = require('./broadcast/portal-flight');
const { createBlackDetector, createRecovery, readForceShm, nvidiaPresent, LOST_BADGE } = require('./broadcast/screencast-health');
const { capturePreviewArgs, pickPreviewMode, startJpegPreview, stagePreviewKey } = require('./broadcast/preview-pump');
const { chooseFfmpeg } = require('./broadcast/ffmpeg-bin');
const { loadOverlays, saveOverlays, builtinCatalog } = require('./broadcast/overlay-store');
const browserLayers = require('./broadcast/browser-layer');
const { compositeLayers } = require('./broadcast/overlay-composite');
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
let previewPump = null;
let previewKey = '';
const feedPumps = new Map();
let feedKeys = {};
let copy = null;
let copyDetach = null;
const outputSessions = [];
let recording = null;
let win = null;
let previewProbe = '';
let faceCut = null;
let latestOverlay = null;
let askedPreviewFps = 0;
const receivedTimes = [];
let pulse = null;
let ipcReady = false;
let stopRequested = false;
const live = createLiveSession();
let hookFrames = 0;
const portalLists = { screen: createSettledGate(), window: createSettledGate() };
const screenHealth = createBlackDetector();
let screenRecovery = null;
let lastDesktop = null;
let screenRestoreId = '';
let vulkanFrames = 0;
const hookedGames = [];
let cutoutReady = false;
let localOrigin = '';

function setLocalOrigin(origin) { localOrigin = origin; }
function setBroadcastWindow(next) { win = next && !next.isDestroyed() ? next : null; }
function armPreviewProbe(device) { previewProbe = String(device || ''); }

let destinationsProvider = async () => ({ available: false, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'Custom RTMP is the direct path. Sign-in does not fill in a stream key.' });
function setDestinationsProvider(fn) { destinationsProvider = fn; }

function fromBroadcast(event) {
  const url = event && event.senderFrame ? event.senderFrame.url : '';
  return captureSenderAllowed(url, localOrigin);
}

function fromAppPage(event) {
  const url = event && event.senderFrame ? event.senderFrame.url : '';
  try {
    const sender = new URL(url);
    const local = new URL(localOrigin);
    return sender.origin === local.origin && (sender.hostname === '127.0.0.1' || sender.hostname === 'localhost');
  } catch { return false; }
}

function userDir() {
  return path.join(app.getPath('userData'), 'broadcaster');
}

function modeAccepted(mode, source) {
  if (!mode || mode.stepwise) return false;
  const hd = (mode.width === 1920 && mode.height === 1080) || (mode.width === 1280 && mode.height === 720);
  const fps = Number(mode.fps);
  const sixty = Math.abs(fps - 60) < 0.011 || Math.abs(fps - 59.94) < 0.02;
  const thirty = Math.abs(fps - 30) < 0.5 && !sixty;
  if (!hd || !(sixty || thirty)) return false;
  if (source === 'capture') return mode.ffmpegFormat === 'bgr24' || mode.ffmpegFormat === 'yuyv422' || mode.ffmpegFormat === 'nv12';
  return mode.ffmpegFormat === 'mjpeg' || mode.ffmpegFormat === 'yuyv422' || mode.ffmpegFormat === 'nv12';
}

let deviceMemory = emptyMemory();
let nodeStamp = '';
let deviceWatch = null;

function memoryFile() {
  return path.join(userDir(), 'devices.json');
}

function loadDeviceMemory() {
  try { deviceMemory = { ...emptyMemory(), ...JSON.parse(fs.readFileSync(memoryFile(), 'utf8')) }; }
  catch { deviceMemory = emptyMemory(); }
  if (!deviceMemory.roles || typeof deviceMemory.roles !== 'object') deviceMemory.roles = {};
  if (process.argv.some((arg) => String(arg).startsWith('--self-test') || arg === '--stage-check' || arg === '--soak-camera')) deviceMemory.done = true;
}

function memoryView() {
  const m = deviceMemory;
  return {
    cardId: m.cardId || '', cameraId: m.cameraId || '', micId: m.micId || '', desktopId: m.desktopId || '',
    sampleRate: m.sampleRate === 44100 ? 44100 : 48000, channels: m.channels === 1 ? 1 : 2,
    done: !!m.done, tip: !!m.tip,
    cardVolume: m.cardVolume, micVolume: m.micVolume, desktopVolume: m.desktopVolume,
    cardMuted: !!m.cardMuted, micMuted: !!m.micMuted, desktopMuted: !!m.desktopMuted,
    cardOffsetMs: m.cardOffsetMs || 0, micOffsetMs: m.micOffsetMs || 0, desktopOffsetMs: m.desktopOffsetMs || 0,
    micFilters: m.micFilters || { rnnoise: false, gate: false, compressor: false, monitor: 'off' },
  };
}

function saveDeviceMemory(patch) {
  deviceMemory = rememberChoice(deviceMemory, patch);
  try {
    fs.mkdirSync(userDir(), { recursive: true });
    fs.writeFileSync(memoryFile(), JSON.stringify(deviceMemory));
  } catch (e) {
    logger.warn(`device memory was not saved (${e && e.message ? e.message : e})`);
  }
  return deviceMemory;
}

function publishDevices(rows) {
  if (!machine) return;
  machine = { ...machine, captureDevices: rows };
  send('bc-devices', { machine: publicMachine(machine) });
}

async function refreshDevices(force) {
  let nodes = [];
  try { nodes = listVideoNodes(); } catch { nodes = []; }
  const stamp = nodes.map((n) => n.path).sort().join('|');
  if (!force && stamp === nodeStamp) return;
  const previous = (machine && machine.captureDevices) || [];
  if (active && active.pid) {
    nodeStamp = stamp;
    publishDevices(mergeDisconnected(previous, previous.filter((d) => nodes.some((n) => n.path === d.path)), deviceMemory));
    return;
  }
  try {
    machine = await discover();
    nodeStamp = stamp;
    const merged = mergeDisconnected(previous, machine.captureDevices || [], deviceMemory);
    machine = { ...machine, captureDevices: merged };
    logEnumeration(machine);
    send('bc-devices', { machine: publicMachine(machine) });
  } catch (e) {
    logger.warn(`device poll failed (${e && e.message ? e.message : e})`);
  }
}

function startDeviceWatch() {
  if (deviceWatch) return;
  deviceWatch = setInterval(() => { void refreshDevices(false); }, 2000);
  if (deviceWatch.unref) deviceWatch.unref();
}

async function ensureRelay() {
  if (!relay) {
    loadDeviceMemory();
    relay = await createRelay({ dir: userDir() });
    report = await probeEncoders();
    machine = await discover();
    try { nodeStamp = listVideoNodes().map((n) => n.path).sort().join('|'); } catch { nodeStamp = ''; }
    logEnumeration(machine);
  }
  return relay;
}

function logEnumeration(info) {
  const rows = (info && info.captureDevices) || [];
  const lines = rows.map((d) => `${d.path} ${d.friendly || d.name || ''} role=${d.role || ''} selectable=${d.selectable ? 'yes' : 'no'} ${d.skipReason || d.probeError || ''}`.trim());
  logger.info(`alpha ${ALPHA_VERSION} enumerated ${rows.length} video node${rows.length === 1 ? '' : 's'}${lines.length ? ':\n' + lines.join('\n') : '.'}`);
  for (const row of rows) {
    const mjpeg = (row.modes || []).filter((mode) => mode.ffmpegFormat === 'mjpeg' && !mode.stepwise && mode.width && mode.height && mode.fps);
    logger.info(`${row.path} MJPEG modes: ${mjpeg.map((mode) => `${mode.width}x${mode.height}@${mode.fps}`).join(', ') || 'none'}`);
  }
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
      const forced = deviceMemory.roles && d.stableId && deviceMemory.roles[d.stableId];
      let role = forced || d.role || '';
      if (d.role === 'camera' && role === 'capture-card') role = 'camera';
      if (d.role === 'capture-card' && role === 'camera') role = 'capture-card';
      const row = { ...d, role };
      const suggestion = role === 'video' ? pickBestMode({ ...row, role: 'camera' }) : pickBestMode(row);
      const listed = pickerModes(row.role === 'video' ? { ...row, role: 'camera' } : row);
      const noPicture = (role === 'camera' || role === 'capture-card') && d.selectable && !d.disconnected && !suggestion.mode;
      return {
        path: d.path, name: d.name, product: d.product || '',
        friendly: d.friendly || d.name, role,
        usb: d.usb || '', usbId: d.usbId || '', serial: d.serial || '', byId: d.byId || '', stableId: d.stableId || '',
        chip: d.chip || '', index: d.index == null ? null : d.index,
        cardAudioId: d.cardAudioId || '',
        capture: d.capture !== false, selectable: d.disconnected ? false : (noPicture ? false : !!d.selectable),
        metadata: !!d.metadata, hidden: !!d.hidden, disconnected: !!d.disconnected,
        skipReason: d.disconnected ? 'Disconnected' : (noPicture ? suggestion.reason : (d.skipReason || '')),
        probeError: d.probeError || '', tool: d.tool || '',
        suggestion: suggestion.reason || '',
        modes: listed.map((mode) => ({ ...mode, suggested: !!(suggestion.mode && suggestion.mode.id === mode.id) })),
      };
    }),
    deviceMemory: memoryView(),
    mjpegDecode: m.mjpegDecode || null,
    videoNotes: m.videoNotes || [],
    audioDevices: ((m.audioDevices && m.audioDevices.devices) || []).map((d) => ({ id: d.id, backend: d.backend, name: d.name, label: d.label, monitor: !!d.monitor, builtIn: !!d.builtIn, selectable: d.selectable !== false, reason: d.reason || '' })),
    audioNotes: (m.audioDevices && m.audioDevices.notes) || [],
    gpu: m.gpu || null,
    session: describeSession(),
    screens: waylandSession() ? [] : (m.screens || []).map((s) => ({ id: s.name, name: s.name, width: s.width, height: s.height, x: s.x, y: s.y, kind: 'screen', backend: 'x11' })),
    x11Windows: waylandSession() ? [] : (m.x11Windows || []),
    desktopBackend: desktopBackend(describeSession()),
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
  let desktop = null;
  if (body.source === 'screen' || body.source === 'window') desktop = sanitizeDesktop(body.desktop, body.source);
  if (body.source === 'capture' || body.source === 'camera') {
    const devices = (machine && machine.captureDevices) || [];
    const wanted = body.source === 'camera' ? body.faceDevice : body.videoDevice;
    const wantedMode = body.source === 'camera' ? body.faceModeId : body.modeId;
    const dev = devices.find((d) => d.path === wanted);
    if (!dev) throw new Error(body.source === 'camera' ? 'Select a camera and a listed mode.' : 'Select a capture device from the list. No device is opened otherwise.');
    if (body.source === 'capture' && dev.role !== 'capture-card') throw new Error('No capture card connected. A webcam is not opened as the capture card.');
    const mode = (dev.modes || []).find((m) => m.id === wantedMode);
    if (!mode || !modeAccepted(mode, body.source)) throw new Error(body.source === 'camera' ? 'Choose a 720p or 1080p mode at 30 or 60 fps.' : 'Choose a 720p or 1080p mode at 30 or 60 fps.');
    if (mode.selectable === false) throw new Error(dev.skipReason || 'That mode has no listed frame rate. 60 fps is not assumed.');
    if (dev.selectable === false) throw new Error(dev.skipReason || 'That video node cannot be selected.');
    if (body.source === 'camera' && dev.role === 'capture-card') throw new Error('That device is the capture card. Use Gameplay for it.');
    capture = { device: dev, mode };
  }
  let face = null;
  if (body.source !== 'camera' && body.faceDevice) {
    const devices = (machine && machine.captureDevices) || [];
    const dev = devices.find((d) => d.path === body.faceDevice);
    if (!dev) throw new Error('Select a face camera from the list.');
    const mode = (dev.modes || []).find((m) => m.id === body.faceModeId);
    if (!mode || !modeAccepted(mode, 'camera')) throw new Error('Choose a 720p or 1080p mode at 30 or 60 fps for the face camera.');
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
  const pickDesktop = (id) => {
    if (!id) return null;
    const row = audioList.find((a) => a.id === id);
    if (!row || !row.monitor) throw new Error('Select a listed desktop audio monitor, or leave it empty.');
    return row;
  };
  return {
    source: body.source,
    sinks,
    muted: body.muted === true,
    allowSoftware: body.allowSoftware === true,
    videoKbps: parseVideoKbps(body.videoKbps, body.platform),
    encodeProfile: encodeForOutputs(profileFor(body.platform, parseVideoKbps(body.videoKbps, body.platform)), slots.map((s) => parseRtmpTarget(s.url, s.key))),
    destinations: slots.map((s) => parseRtmpTarget(s.url, s.key)),
    capture,
    desktop,
    sceneId: /^[A-Za-z0-9_-]{1,40}$/.test(String(body.sceneId || '')) ? String(body.sceneId) : '',
    face: body.source === 'camera' ? { device: capture.device, mode: capture.mode, cutout: false, modelReady: cutoutReady } : face,
    audioMix: (body.source === 'capture' || body.source === 'screen' || body.source === 'window' || body.source === 'camera') ? {
      card: body.source === 'capture' ? pickAudio(body.cardAudio, 'capture-card audio device') : null,
      desktop: pickDesktop(body.desktopAudio),
      mic: pickAudio(body.micAudio, 'microphone'),
      cardVolume: body.cardVolume,
      micVolume: body.micVolume,
      desktopVolume: body.desktopVolume,
      cardMuted: body.cardMuted === true,
      micMuted: body.micMuted === true,
      desktopMuted: body.desktopMuted === true,
      masterMuted: body.muted === true,
      cardOffsetMs: clampOffset(body.cardOffsetMs),
      micOffsetMs: clampOffset(body.micOffsetMs),
      desktopOffsetMs: clampOffset(body.desktopOffsetMs),
      sampleRate: Number(body.audioRate) === 44100 ? 44100 : 48000,
      channels: Number(body.audioChannels) === 1 ? 1 : 2,
      cardFilters: body.cardFilters || null,
      desktopFilters: body.desktopFilters || null,
      micFilters: body.micFilters || null,
    } : null,
  };
}

function sanitizeDesktop(raw, kind) {
  if (!raw || typeof raw !== 'object') throw new Error(`Select a ${kind}.`);
  if (waylandSession() && raw.backend === 'x11') {
    throw new Error('This session is Wayland. Screen and Window use the desktop portal. x11grab is not used.');
  }
  const backend = raw.backend === 'portal' ? 'portal' : raw.backend === 'x11' ? 'x11' : '';
  if (!backend) throw new Error(`Select a ${kind}.`);
  const name = String(raw.name || raw.id || kind).slice(0, 120);
  if (backend === 'portal') {
    const id = String(raw.id || '');
    if (raw.picker === true || id === `${kind}:picker`) {
      return { id: `${kind}:picker`, name: name || (kind === 'window' ? 'Window' : 'Screen'), kind, backend, picker: true };
    }
    if (!new RegExp(`^${kind}:[A-Za-z0-9:_./-]+$`).test(id)) throw new Error(`That ${kind} id is not usable.`);
    return { id, name, kind, backend, picker: false };
  }
  const xid = Number(raw.xid);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (kind === 'window' && (!Number.isInteger(xid) || xid <= 0)) throw new Error('That window id is not an X id.');
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) throw new Error(`That ${kind} has no size.`);
  return {
    id: String(raw.id || name).slice(0, 80),
    name,
    kind,
    backend,
    xid: kind === 'window' ? xid : 0,
    width, height,
    x: Number(raw.x) || 0,
    y: Number(raw.y) || 0,
  };
}

function stopFaceCut() {
  latestOverlay = null;
  if (!faceCut) return;
  try { faceCut.stop(); } catch { /* already stopped */ }
  faceCut = null;
}

function stopOneFeed(kind) {
  const { failFeed } = require('./broadcast/preview-feeds');
  const pump = feedPumps.get(kind);
  feedPumps.delete(kind);
  feedKeys = failFeed(feedKeys, kind);
  if (pump) {
    try { pump.stop(); } catch { /* already stopped */ }
  }
  if (!pump || previewPump !== pump) return;
  const rest = [...feedPumps.entries()];
  const last = rest[rest.length - 1];
  previewPump = last ? last[1] : null;
  previewKey = last ? (feedKeys[last[0]] || '') : '';
}

function attachFeed(kind, key, pump) {
  const previous = feedPumps.get(kind);
  if (pump) pump.kind = kind;
  feedPumps.set(kind, pump);
  feedKeys[kind] = key;
  if (previous && previous !== pump) {
    try { previous.stop(); } catch { /* replaced */ }
  }
  previewPump = pump;
  previewKey = key;
}

function stopPreviewPump() {
  for (const kind of [...feedPumps.keys()]) {
    const pump = feedPumps.get(kind);
    feedPumps.delete(kind);
    if (pump && pump !== previewPump) {
      try { pump.stop(); } catch { /* already stopped */ }
    }
  }
  feedKeys = {};
  previewKey = '';
  receivedTimes.length = 0;
  stopFaceCut();
  if (!previewPump) return;
  try { previewPump.stop(); } catch { /* already stopped */ }
  previewPump = null;
}

async function syncFaceCut(body) {
  stopFaceCut();
  if (!body || body.faceCutout !== true || !body.faceDevice) return;
  if (body.videoDevice && body.faceDevice === body.videoDevice) return;
  const devices = (machine && machine.captureDevices) || [];
  const dev = devices.find((d) => d.path === body.faceDevice);
  const mode = dev && (dev.modes || []).find((m) => m.id === body.faceModeId);
  if (!dev || !mode || dev.role === 'capture-card') return;
  let plan;
  try { plan = await prepareSource('camera', { capture: { device: dev, mode }, preview: true, mjpegDecode: machine && machine.mjpegDecode }); }
  catch { return; }
  if (!plan || !plan.ok) return;
  const { Writable } = require('stream');
  const { OVERLAY_W, OVERLAY_H } = require('./broadcast/composite');
  const { startFaceCutout } = require('./broadcast/facecam');
  const sink = new Writable({ write(chunk, _enc, cb) { latestOverlay = Buffer.from(chunk); cb(); } });
  faceCut = startFaceCutout({ videoArgs: plan.video, sink, width: OVERLAY_W, height: OVERLAY_H });
}

function stopPulse() {
  if (pulse) clearInterval(pulse);
  pulse = null;
}

let previewPort = null;
let previewPortReady = false;
const previewQueue = [];
let ffmpegChoice = null;
function ffmpegPath() {
  if (!ffmpegChoice) {
    ffmpegChoice = chooseFfmpeg();
    logger.info(`ffmpeg ${ffmpegChoice.bin} libv4l2=${ffmpegChoice.libv4l2 ? 'yes' : 'no'}`);
  }
  return ffmpegChoice.bin;
}
function openPreviewPort(sender) {
  const { port1, port2 } = new MessageChannelMain();
  if (previewPort) { try { previewPort.close(); } catch { /* replaced */ } }
  previewPort = port2;
  previewPortReady = false;
  port2.start();
  sender.postMessage('bc-preview-port', { ok: true }, [port1]);
  const queued = previewQueue.splice(0);
  for (const item of queued) postPreviewFrame(item.jpeg, item.meta);
}
function postPreviewFrame(jpeg, meta) {
  if (!jpeg) return;
  if (!postPreviewFrame.logged) {
    postPreviewFrame.logged = true;
    logger.info(`preview frame ${jpeg.length} bytes port=${previewPortReady ? 'yes' : 'ipc'}`);
  }
  if (!previewPortReady) {
    send('bc-preview-frame', Object.assign({ jpeg: Uint8Array.from(jpeg) }, meta || {}));
  }
  if (!previewPort) {
    previewQueue.push({ jpeg: Buffer.from(jpeg), meta });
    if (previewQueue.length > 3) previewQueue.shift();
    return;
  }
  const extra = meta || {};
  previewPort.postMessage({
    jpeg: Uint8Array.from(jpeg),
    source: extra.source,
    program: !!extra.program,
    askedFps: extra.askedFps,
    receivedFps: extra.receivedFps,
    overlayBase64: extra.overlayBase64,
    overlayWidth: extra.overlayWidth,
    overlayHeight: extra.overlayHeight,
  });
}
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function readLevels(levels) {
  const out = {};
  if (!levels) return out;
  for (const key of ['card', 'desktop', 'mic']) {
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
  if (!file) return { bitrate: null, fps: null, dropped: null, lagged: null };
  try { return parseProgress(fs.readFileSync(file, 'utf8')); }
  catch { return { bitrate: null, fps: null, dropped: null, lagged: null }; }
}

const heldSinks = new Set();
const parkedTargets = new Map();
let outputPrefs = null;
let customs = null;

function fileCodec(dir) {
  const crypto = require('crypto');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dir, 'fallback.key');
  let key;
  try { key = fs.readFileSync(keyFile); }
  catch { key = crypto.randomBytes(32); fs.writeFileSync(keyFile, key, { mode: 0o600 }); }
  return {
    encrypt(plain) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), ct]);
    },
    decrypt(buf) {
      const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

function customStore() {
  if (customs) return customs;
  const dir = path.join(path.dirname(outputPrefPath()), 'custom');
  let codec = null;
  try {
    const { safeStorage } = require('electron');
    if (safeStorage && safeStorage.isEncryptionAvailable()) codec = safeStorageCodec(safeStorage);
  } catch { codec = null; }
  if (!codec) codec = fileCodec(dir);
  const keys = createKeyVault(dir, codec);
  const meta = path.join(dir, 'outputs.json');
  customs = createCustomOutputs({
    load() { try { return JSON.parse(fs.readFileSync(meta, 'utf8')); } catch { return []; } },
    save(rows) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(meta, JSON.stringify(rows), { mode: 0o600 });
    },
    keys,
  });
  foldCustomSizes();
  return customs;
}

function foldCustomSizes() {
  let rows = [];
  try { rows = customs.list(2500); } catch { return; }
  const choices = [];
  for (const row of rows) if (row.outputSize) choices.push(row.outputSize);
  if (!choices.length) return;
  const { highestOutput } = require('./broadcast/output-settings');
  prefs().output = highestOutput([prefs().output, ...choices]);
  for (const row of rows) {
    if (!row.outputSize) continue;
    try { customs.update(row.id, { outputSize: '' }); } catch { /* the size is already on the global output */ }
  }
  try { savePrefs(); } catch { /* the global output is already in memory */ }
}

function parkedCustom(row, target) {
  return { target, label: row.name };
}

function pushFor(parked) {
  const next = startPassthrough(parked.target);
  const detach = relay.addTap(next.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
  return {
    done: next.ready.then(() => next.done),
    ready: next.ready,
    stop() { try { detach(); } catch { /* already closed */ } return next.stop(); },
  };
}

function outputPrefPath() {
  try { return path.join(app.getPath('userData'), 'broadcaster', 'outputs.json'); }
  catch { return path.join(os.tmpdir(), 'ob-outputs.json'); }
}

function prefs() {
  if (!outputPrefs) {
    const { defaultOutput, readSavedOutput } = require('./broadcast/output-settings');
    outputPrefs = {};
    for (const sink of SINKS) outputPrefs[sink.id] = true;
    outputPrefs.output = defaultOutput();
    try {
      const saved = JSON.parse(fs.readFileSync(outputPrefPath(), 'utf8'));
      const read = readSavedOutput(saved);
      const enabled = read.enabled && typeof read.enabled === 'object' ? read.enabled : {};
      for (const sink of SINKS) if (typeof enabled[sink.id] === 'boolean') outputPrefs[sink.id] = enabled[sink.id];
      outputPrefs.output = read.output;
      if (read.legacy) {
        try { savePrefs(); } catch { /* the migrated output still applies for this run */ }
      }
    } catch { /* first run keeps every destination enabled */ }
  }
  return outputPrefs;
}

function savePrefs() {
  const file = outputPrefPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const current = prefs();
  const enabled = {};
  for (const sink of SINKS) enabled[sink.id] = current[sink.id] !== false;
  const out = current.output || require('./broadcast/output-settings').defaultOutput();
  fs.writeFileSync(file, JSON.stringify({ enabled, output: { size: out.size, fps: out.fps } }));
}

function outputRows() {
  const live = !!(active && active.pid);
  const rows = SINKS.map((sink) => ({
    id: sink.id,
    label: sink.label,
    enabled: prefs()[sink.id] !== false,
    state: live && prefs()[sink.id] !== false && !heldSinks.has(sink.id) ? 'live' : 'off',
    reconnects: 0,
  }));
  const mainKbps = active && active.videoKbps ? active.videoKbps : 2500;
  for (const row of customStore().list(mainKbps)) {
    const slot = outputSessions.find((item) => item.id === row.id);
    const machineState = slot ? slot.machine.state : 'idle';
    const state = !slot || machineState === 'idle' || machineState === 'stopped' ? 'off' : machineState;
    rows.push({
      id: row.id,
      label: row.name,
      name: row.name,
      serverUrl: row.serverUrl,
      bitrateCap: row.bitrateCap,
      keySet: row.keySet,
      keyMask: row.keyMask,
      separateEncode: row.separateEncode,
      enabled: row.enabled,
      state,
      reconnects: slot ? slot.machine.reconnects : 0,
    });
  }
  return rows;
}

function healthStatus(extra) {
  const stats = readProgressFile(active && active.progressFile);
  const reconnecting = outputSessions.some((slot) => slot.machine.state === 'reconnecting' || slot.machine.state === 'connecting');
  return Object.assign({
    phase: active ? (reconnecting ? 'reconnecting' : 'live') : 'idle',
    publisherBytes: relay ? relay.snapshot().publisherBytes : 0,
    sinks: relay ? relay.snapshot().sinks : [],
    plan: active && active.plan ? { id: active.plan.id, kind: active.plan.kind, label: active.plan.label } : null,
    levels: readLevels(active && active.levels),
    stats,
    requestedFps: active && active.requestedFps,
    cpu: active && active.pid ? sampleCpu(active.pid) : { available: false, percent: null },
    outputs: outputRows(),
    reconnects: outputSessions.reduce((n, slot) => n + slot.machine.reconnects, 0),
    recording: recording ? { file: recording.file, on: true } : { on: false },
    rtmp: outputSessions.some((slot) => slot.machine.state === 'live') ? 'connected' : (reconnecting ? 'reconnecting' : 'off'),
    text: live.note(),
  }, extra || {});
}

function startPulse(plan) {
  stopPulse();
  cpuMark = null;
  pulse = setInterval(() => {
    if (!relay) return;
    const snap = relay.snapshot();
    send('bc-status', {
      phase: outputSessions.some((slot) => slot.machine.state === 'reconnecting' || slot.machine.state === 'connecting') ? 'reconnecting' : (snap.phase === 'live' ? 'live' : snap.phase),
      publisherBytes: snap.publisherBytes,
      sinks: snap.sinks,
      plan: plan ? { id: plan.id, kind: plan.kind, label: plan.label } : null,
      levels: readLevels(active && active.levels),
      stats: readProgressFile(active && active.progressFile),
      requestedFps: active && active.requestedFps,
      cpu: active && active.pid ? sampleCpu(active.pid) : { available: false, percent: null },
      outputs: outputRows(),
      reconnects: outputSessions.reduce((n, slot) => n + slot.machine.reconnects, 0),
      recording: recording ? { file: recording.file, on: true } : { on: false },
      text: live.note(),
    });
  }, 500);
}

function reconnectScreen(buffer) {
  const desktop = lastDesktop;
  const saved = desktopPicker.savedId(desktop && (desktop.kind === 'window' ? 'window' : 'screen'));
  const id = saved || (screenRestoreId && !String(screenRestoreId).endsWith(':picker') ? screenRestoreId : '');
  if (!desktop || !id) {
    if (screenRecovery) screenRecovery.failed();
    const copy = portalErrorCopy('The saved screen session is gone.');
    send('bc-screen-health', { state: 'failed', badge: LOST_BADGE, error: copy.detail, hint: copy.hint });
    return;
  }
  logger.info(`screencast restore ${id} buffer=${buffer || 'memfd'}`);
  stopPreviewPump();
  const grab = startPortalGrab({
    id,
    kind: desktop.kind || desktop.source || 'screen',
    restore: true,
    replace: true,
    buffer: buffer || 'memfd',
  });
  grab.onFrame = (jpeg) => postPreviewFrame(jpeg, { source: desktop.kind || 'screen', askedFps: 30, receivedFps: 1 });
  grab.onFail = (message) => {
    if (screenRecovery) screenRecovery.failed();
    const copy = portalErrorCopy(message);
    logger.info(`screencast restore failed: ${message || 'portal'}`);
    send('bc-screen-health', { state: 'failed', badge: LOST_BADGE, error: copy.detail, hint: copy.hint });
    send('bc-preview-frame', { source: desktop.kind || 'screen', error: copy.detail, hint: copy.hint });
  };
  grab.onOpen = (row) => {
    if (row && row.code === 0 && row.id) screenRestoreId = row.id;
  };
  previewPump = grab;
  previewKey = `desk|${id}`;
}

function registerIpc() {
  if (ipcReady) return;
  ipcReady = true;
  setPortalLog((line) => logger.info(line));
  let forceShm = false;
  try {
    forceShm = readForceShm(fs.readFileSync(path.join(app.getPath('userData'), 'broadcaster', 'screen-capture.json'), 'utf8'), nvidiaPresent());
  } catch { /* a missing preference keeps DMA-BUF on */ }
  screenRecovery = createRecovery({ forceShm });
  ensureOverlayPump();
  startDeviceWatch();
  try {
    const destDir = path.join(os.homedir(), '.local', 'lib');
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'broadcast', 'libob-game-hook.so'), path.join(destDir, 'libob-game-hook.so'));
  } catch { /* the hook library is optional until a game is launched */ }
  try { installVulkanLayer(); } catch { /* the layer is optional until a game is launched */ }
  listenForHook('/tmp/ob-game-hook.sock', (message) => {
    if (!message) return;
    if (message.type === 'hello') {
      if (message.exe && !hookedGames.includes(message.exe)) hookedGames.push(message.exe);
      return;
    }
    if (message.transport === 'gl') hookFrames += 1;
    else if (message.pixels && message.pixels.length) vulkanFrames += 1;
  }).catch(() => {});
  ipcMain.handle('bc-game-capture', async () => gameCapturePlan({ hookFrames, vulkanFrames, portal: true, games: hookedGames.slice() }));
  ipcMain.handle('bc-stream-info', async (event, req) => {
    if (!fromBroadcast(event) && !(win && event.sender === win.webContents)) return { error: 'refused' };
    const path = String(req && req.path || '');
    const allowed = path === '/api/stream-info' || path.startsWith('/api/stream-info/categories?');
    if (!allowed || path.includes('://') || path.includes('..')) return { error: 'refused' };
    const method = req && req.method === 'POST' ? 'POST' : 'GET';
    try { return await hostedFetch(path, { method, body: method === 'POST' ? req.body : undefined }); }
    catch { return { status: 0 }; }
  });
  ipcMain.handle('bc-open-external', async (event, url) => {
    const sender = event && event.senderFrame ? event.senderFrame.url : '';
    logger.info(`openExternal click from ${sender || 'unknown'} url ${String(url || '').slice(0, 300)}`);
    if (!fromAppPage(event)) {
      logger.warn('openExternal refused: the click was not from this app');
      return { ok: false, error: 'refused' };
    }
    let parsed;
    try { parsed = new URL(String(url || '')); } catch {
      logger.warn('openExternal refused: bad url');
      return { ok: false, error: 'bad url' };
    }
    const hosted = String(process.env.DESKTOP_HOSTED_ORIGIN || 'https://offbrandstreamertools.stream').replace(/\/+$/, '');
    const allowed = parsed.href.startsWith(hosted + '/') || (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1');
    if (!allowed) {
      logger.warn(`openExternal refused host ${parsed.origin}`);
      return { ok: false, error: 'refused host' };
    }
    const { isLoginUrl } = require('./account-gate');
    if (isLoginUrl(parsed.href)) {
      logger.warn('openExternal refused: logins stay in the app window');
      return { ok: false, error: 'login stays in the app' };
    }
    const { openInBrowser } = require('./open-external');
    return openInBrowser(parsed.href, {
      shellOpen: shell && shell.openExternal ? (href) => shell.openExternal(href) : null,
      spawn: require('child_process').spawn,
      log: logger,
    });
  });
  ipcMain.handle('bc-preflight', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false, items: [], log: '' };
    const { runPreflight, diskFreeBytes, openListedDevice, openEncoderProbe } = require('./broadcast/preflight');
    const { probeHandshake, parseRtmpTarget } = require('./broadcast/rtmp');
    const report = await runPreflight(body || {}, {
      openDevice: openListedDevice,
      micSignal: async (mic) => ({ opened: !!(mic && mic.id), id: mic && mic.id, name: mic && mic.name, signal: !!(mic && mic.signal) }),
      openEncoder: openEncoderProbe,
      diskFree: async (dir) => diskFreeBytes(dir),
      bandwidth: async () => ({ measuredBps: null }),
      handshake: async (out) => {
        const target = out && out.url ? parseRtmpTarget(out.url, out.key || 'check') : out;
        return probeHandshake(target);
      },
    });
    try { logger.info(report.log); } catch { /* logging stays best-effort */ }
    return report;
  });
  ipcMain.handle('bc-remember', async (event, patch) => {
    if (!fromBroadcast(event)) return { ok: false };
    saveDeviceMemory(patch || {});
    if (machine) send('bc-devices', { machine: publicMachine(machine) });
    return { ok: true, memory: memoryView() };
  });
  ipcMain.handle('bc-load', async (event) => {
    if (!fromBroadcast(event)) throw new Error('Capture is only available on the local Broadcast or Dashboard page.');
    const r = await ensureRelay();
    void r;
    if (!active) {
      const previous = (machine && machine.captureDevices) || [];
      machine = await discover();
      machine = { ...machine, captureDevices: mergeDisconnected(previous, machine.captureDevices || [], deviceMemory) };
      try { nodeStamp = listVideoNodes().map((n) => n.path).sort().join('|'); } catch { nodeStamp = ''; }
      logEnumeration(machine);
    }
    const chosen = chooseEncoder(report, { allowSoftware: false });
    return {
      report: publicReport(report),
      sources: SOURCES,
      sinks: SINKS,
      outputs: outputRows(),
      output: prefs().output,
      customs: customStore().list(2500),
      platforms: publicPlatforms(),
      osTargets: OS_TARGETS,
      platform: process.platform,
      sourceNotes: await sourceNotes(),
      machine: publicMachine(machine),
      diagnostics: diagnosticReport(publicMachine(machine), { alpha: ALPHA_VERSION }),
      hardwareChosen: chosen ? { id: chosen.id, kind: chosen.kind, label: chosen.label } : null,
      destinations: await destinationsProvider().catch(() => ({ available: false, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'Custom RTMP is the direct path. Sign-in does not fill in a stream key.' })),
      backgroundRemoval: await cutoutStatus(),
      update: require('./updater').status(),
      previewProbe,
      previewing: !!(previewPump || (active && active.pid)),
      live: !!(active && active.pid),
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
    const mainKbps = opts.videoKbps || 2500;
    const planned = customStore().list(mainKbps).filter((row) => row.serverUrl && customStore().key(row.id));
    parkedTargets.clear();
    for (const row of planned) {
      try {
        const target = parseRtmpTarget(row.serverUrl, customStore().key(row.id));
        secrets.push(target.streamName, target.tcUrl);
        parkedTargets.set(row.id, parkedCustom(row, target, mainKbps));
      } catch { /* a bad URL stays off instead of blocking the other outputs */ }
    }
    outputSessions.splice(0, outputSessions.length);
    stopRequested = false;
    live.begin();
    const copies = [];
    for (const row of planned) {
      if (!row.enabled || !parkedTargets.has(row.id)) continue;
      const parked = parkedTargets.get(row.id);
      const machine = createReconnect();
      const slot = { id: row.id, label: row.name, machine, session: null };
      const session = attachOutput({
        start: async () => {
          const next = pushFor(parked);
          await next.ready;
          return next;
        },
        machine,
        onChange() { send('bc-status', healthStatus()); },
        isStopped: () => stopRequested || !live.streaming(),
      });
      slot.session = session;
      outputSessions.push(slot);
      try {
        await session.connect();
        copies.push(slot);
      } catch {
        // This destination stays down. The encode and the other destinations keep going.
      }
    }
    copy = null;
    copyDetach = null;
    if (opts.audioMix) {
      const levelDir = path.join(os.tmpdir(), `ob-levels-${process.pid}`);
      fs.mkdirSync(levelDir, { recursive: true });
      opts.audioMix.levelDir = levelDir;
    }
    stopPreviewPump();
    let portalDesktop = opts.desktop && opts.desktop.backend === 'portal' ? Object.assign({}, opts.desktop) : null;
    if (portalDesktop) {
      const saved = desktopPicker.savedId(portalDesktop.kind === 'window' ? 'window' : 'screen');
      if (saved) portalDesktop = Object.assign(portalDesktop, { id: saved, picker: false, restore: true });
    }
    const portal = portalDesktop ? startPortalGrab(portalDesktop) : null;
    if (portal) logger.info(`encode ${opts.source} portal start: ${opts.desktop.id}`);
    try {
      programScene = opts.sceneId || opts.source || 'capture';
      const sceneEdit = require('./scene-edit');
      const laid = sceneEdit.ensureElements(programScene, sceneLayers(programScene), { seed: false });
      const programEl = laid.find((layer) => layer.kind === 'program');
      const look = sceneLayers(programScene).find((layer) => layer && (layer.color || layer.chroma || layer.fit || (layer.crop && (layer.crop.l || layer.crop.t || layer.crop.r || layer.crop.b))));
      if (look && programEl) {
        if (look.color) programEl.color = look.color;
        if (look.chroma) programEl.chroma = look.chroma;
        if (look.fit) programEl.fit = look.fit;
        if (look.crop) programEl.crop = look.crop;
      }
      const faceEl = laid.find((layer) => layer.kind === 'face' && layer.visible !== false);
      const filtered = programEl && (programEl.color || (programEl.chroma && programEl.chroma.on) || programEl.fit === 'fit' || (programEl.crop && (programEl.crop.l || programEl.crop.t || programEl.crop.r || programEl.crop.b)));
      const cameraBox = !programEl && faceEl && !sceneEdit.isFullFrame(faceEl) ? faceEl : null;
      active = await startBroadcast({
        relay, report, ...opts, output: prefs().output, captureEpochMs: monotonicMs(), ffmpegPath: ffmpegPath(), mjpegDecode: machine && machine.mjpegDecode,
        browserOverlay: visibleBrowserOverlay(programScene) ? { width: 960, height: 540, fps: 15 } : null,
        programBox: cameraBox || (programEl && (!sceneEdit.isFullFrame(programEl) || filtered) ? programEl : null),
        faceBox: programEl && faceEl && !sceneEdit.isDefaultFace(faceEl) ? faceEl : null,
        onPreviewJpeg: (jpeg) => postPreviewFrame(jpeg, { source: 'program', program: true, askedFps: opts.capture && opts.capture.mode && opts.capture.mode.fps }),
        feedStdin: portal ? (stdin) => portal.pipe(stdin) : undefined,
        log: (event) => {
          if (event.type === 'start') logger.info(`encode ${opts.source} ffmpeg start: ffmpeg ${(event.args || []).join(' ')}`);
          else if (event.type === 'first-frame') logger.info(`encode ${opts.source} first frame in ${event.ms} ms`);
          else if (event.type === 'fail') logger.info(`encode ${opts.source} ffmpeg failed after ${event.ms} ms: ${event.message || ''}`);
        },
      });
      if (portal) {
        const stopEncode = active.stop.bind(active);
        active.stop = async () => { portal.stop(); return stopEncode(); };
        active.done.then(() => portal.stop(), () => portal.stop());
      }
      for (const sink of SINKS) {
        if (prefs()[sink.id] === false && opts.sinks.includes(sink.id)) {
          try { if (relay.holdSink(sink.id)) heldSinks.add(sink.id); } catch { /* that sink was not armed */ }
        }
      }
    } catch (e) {
      live.failStart();
      if (portal) portal.stop();
      for (const slot of outputSessions) { try { slot.session.stop(); } catch { /* already closed */ } }
      outputSessions.splice(0, outputSessions.length);
      copy = null; copyDetach = null;
      throw new Error(redact(e.message, secrets));
    }
    const plan = { id: active.plan.id, kind: active.plan.kind, label: active.plan.label };
    startPulse(active.plan);
    startOverlayFeed(active, programScene);
    const stopCopies = async () => {
      live.encoderEnded();
      for (const slot of outputSessions) { try { slot.session.stop(); } catch { /* already closed */ } }
      outputSessions.splice(0, outputSessions.length);
      heldSinks.clear();
      copy = null;
      copyDetach = null;
    };
    send('bc-status', healthStatus({ phase: 'live', sinks: opts.sinks.map((id) => ({ id })), plan, rtmp: copies.length ? 'connected' : 'off', uploads: copies.length }));
    active.done.then(async (result) => {
      stopOverlayFeed();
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
      stopOverlayFeed();
      await stopCopies();
      active = null;
      stopPulse();
      send('bc-status', healthStatus({ phase: 'idle', done: true }));
    });
    return { ok: true, plan, rtmp: copies.length ? 'connected' : 'off', uploads: copies.length };
  });
  ipcMain.handle('bc-output', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    const id = String(body && body.id || '');
    const known = SINKS.some((s) => s.id === id) || !!customStore().get(id);
    if (!known) return { ok: false, error: 'Unknown output.' };
    const on = !!(body && body.enabled);
    if (customStore().get(id)) {
      try { customStore().update(id, { enabled: on }); } catch { /* keep the in-memory toggle */ }
    } else {
      prefs()[id] = on;
      try { savePrefs(); } catch { /* the preference still applies for this run */ }
    }
    const live = !!(active && active.pid);
    if (live && SINKS.some((s) => s.id === id)) {
      if (on) {
        if (relay && relay.resumeSink(id)) heldSinks.delete(id);
      } else if (relay && relay.holdSink(id)) heldSinks.add(id);
    } else if (live) {
      let slot = outputSessions.find((item) => item.id === id);
      if (on && !slot) {
        const parked = parkedTargets.get(id);
        if (parked) {
          const machine = createReconnect();
          slot = { id, label: parked.label, machine, session: null };
          const session = attachOutput({
            start: async () => {
              const next = pushFor(parked);
              await next.ready;
              return next;
            },
            machine,
            onChange() { send('bc-status', healthStatus()); },
            isStopped: () => stopRequested || !live.streaming(),
          });
          slot.session = session;
          outputSessions.push(slot);
        }
      }
      if (slot) {
        if (on) slot.session.connect();
        else slot.session.stop();
      }
    }
    send('bc-status', healthStatus());
    return { ok: true, outputs: outputRows() };
  });
  ipcMain.handle('bc-output-setting', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    const { normalizeOutput } = require('./broadcast/output-settings');
    const next = normalizeOutput(body && (body.output || body.value || body));
    if (!next) return { ok: false, error: 'Unknown output size.' };
    prefs().output = next;
    try { savePrefs(); } catch { /* the choice still applies for this run */ }
    return { ok: true, output: prefs().output, outputs: outputRows() };
  });
  ipcMain.handle('bc-custom-add', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    try {
      const row = customStore().add(body || {});
      if (body && body.serverUrl && body.streamKey) {
        try {
          const target = parseRtmpTarget(body.serverUrl, body.streamKey);
          parkedTargets.set(row.id, parkedCustom(row, target, active && active.videoKbps || 2500));
        } catch { /* the row is saved; it stays off until the URL is valid */ }
      }
      send('bc-status', healthStatus());
      return { ok: true, customs: customStore().list(2500), outputs: outputRows() };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('bc-custom-update', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    try {
      const row = customStore().update(body && body.id, body || {});
      const key = customStore().key(row.id);
      if (row.serverUrl && key) {
        try {
          const target = parseRtmpTarget(row.serverUrl, key);
          parkedTargets.set(row.id, parkedCustom(row, target, active && active.videoKbps || 2500));
        } catch { parkedTargets.delete(row.id); }
      }
      send('bc-status', healthStatus());
      return { ok: true, customs: customStore().list(2500), outputs: outputRows() };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('bc-custom-remove', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    const id = String(body && body.id || '');
    const slot = outputSessions.find((item) => item.id === id);
    if (slot) { try { slot.session.stop(); } catch { /* already closed */ } }
    parkedTargets.delete(id);
    customStore().remove(id);
    send('bc-status', healthStatus());
    return { ok: true, customs: customStore().list(2500), outputs: outputRows() };
  });
  ipcMain.handle('bc-stop', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    const decision = live.stop({ recording: !!(recording && active) });
    heldSinks.clear();
    for (const slot of outputSessions) {
      try { slot.session.stop(); } catch { /* already closed */ }
    }
    outputSessions.splice(0, outputSessions.length);
    if (!decision.stopEncoder) {
      send('bc-status', healthStatus({ phase: 'live', rtmp: 'off', text: decision.message }));
      return { ok: true, recording: true, message: decision.message };
    }
    if (!active) return { ok: true };
    const handle = active;
    stopRequested = true;
    stopOverlayFeed();
    await handle.stop();
    return { ok: true };
  });
  ipcMain.handle('bc-record', async (event, body) => {
    if (!fromBroadcast(event)) return { error: 'Recording stays on the local Broadcast page.' };
    if (recording) return { ok: true, file: recording.file, already: true };
    const dir = path.join(app.getPath('userData'), 'recordings');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = recordingPath(dir);
    if (!active) {
      try {
        const opts = parseGo(Object.assign({ sinks: ['rumble'], source: 'test', allowSoftware: true }, body || {}, { rtmpUrl: '', rtmpKey: '' }));
        await ensureRelay();
        if (opts.audioMix) {
          const levelDir = path.join(os.tmpdir(), `ob-levels-${process.pid}`);
          fs.mkdirSync(levelDir, { recursive: true });
          opts.audioMix.levelDir = levelDir;
        }
        stopPreviewPump();
        stopRequested = false;
        active = await startBroadcast({
          relay, report, ...opts, output: prefs().output, captureEpochMs: monotonicMs(), ffmpegPath: ffmpegPath(),
          mjpegDecode: machine && machine.mjpegDecode,
          log: (ev) => { if (ev.type === 'fail') logger.info(`record encode failed: ${ev.message || ''}`); },
        });
        startPulse(active.plan);
        const finishRecord = () => {
          active = null;
          stopPulse();
          live.encoderEnded();
          let file = '';
          if (recording) {
            file = recording.file;
            try { recording.detach(); } catch { /* already closed */ }
            try { recording.child.stdin.end(); } catch { /* already closed */ }
            recording = null;
          }
          send('bc-status', healthStatus({ phase: 'idle', done: true, recording: { on: false, file } }));
        };
        active.done.then(finishRecord, finishRecord);
      } catch (e) {
        return { error: e.message || 'Recording did not start.' };
      }
    }
    const { spawn } = require('child_process');
    const child = spawn(ffmpegPath(), mkvCopyArgs(file), { stdio: ['pipe', 'ignore', 'pipe'] });
    const detach = relay.addTap(child.stdin, { maxQueueBytes: 8 * 1024 * 1024 });
    recording = { file, child, detach };
    send('bc-status', healthStatus());
    logger.info(`recording ${file}`);
    return { ok: true, file };
  });
  ipcMain.handle('bc-record-stop', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    if (!recording) return { ok: true };
    const current = recording;
    recording = null;
    try { current.detach(); } catch { /* already closed */ }
    try { current.child.stdin.end(); } catch { /* already closed */ }
    if (!live.streaming() && active) {
      const handle = active;
      stopRequested = true;
      stopOverlayFeed();
      await handle.stop();
    }
    send('bc-status', healthStatus({ recording: { on: false, file: current.file } }));
    return { ok: true, file: current.file };
  });
  ipcMain.handle('bc-copy-diagnostics', async (event, text) => {
    if (!fromBroadcast(event)) return { ok: false };
    const body = String(text || '').slice(0, 20000);
    if (/rtmps?:\/\//i.test(body) || /BEGIN [A-Z ]*PRIVATE KEY/.test(body)) return { ok: false };
    clipboard.writeText(body);
    return { ok: true };
  });
  let paintedLogAt = 0;
  ipcMain.on('bc-preview-report', (event, sample) => {
    if (!fromBroadcast(event) || !sample) return;
    if ((sample.source === 'screen' || sample.source === 'window') && screenRecovery) {
      const verdict = screenHealth.sample({ at: Date.now(), nonBlackPercent: sample.nonBlackPercent, pipewireState: sample.pipewireState, pipewireError: sample.pipewireError });
      const step = screenRecovery.observe(verdict);
      if (step.action === 'reconnect') {
        logger.info(`screencast lost ${verdict.reason || 'empty'} non-black ${sample.nonBlackPercent}% buffer=${step.buffer}`);
        send('bc-screen-health', { state: 'reconnecting', badge: step.badge || LOST_BADGE });
        reconnectScreen(step.buffer);
      } else if (step.action === 'live') {
        send('bc-screen-health', { state: 'live', badge: '' });
      }
    }
    const now = Date.now();
    if (now - paintedLogAt < 5000) return;
    paintedLogAt = now;
    logger.info(`frames painted ${sample.framesPainted || 0} receiving ${sample.receivingFps || 0} fps painted ${sample.paintedFps || 0} fps non-black ${sample.nonBlackPixelPercent || 0}% (${sample.view || 'preview'})`);
  });
  ipcMain.on('bc-open-preview-port', (event) => {
    const ownWindow = win && event.sender === win.webContents;
    if (!fromBroadcast(event) && !ownWindow) return;
    logger.info('preview port opened');
    openPreviewPort(event.sender);
  });
  ipcMain.on('bc-port-alive', (event) => {
    if (!fromBroadcast(event) && !(win && event.sender === win.webContents)) return;
    if (!previewPortReady) logger.info('preview port alive');
    previewPortReady = true;
  });
  let drawnLogAt = 0;
  ipcMain.on('bc-preview-drawn', (event, line) => {
    if (!fromBroadcast(event)) return;
    const now = Date.now();
    if (now - drawnLogAt < 5000) return;
    drawnLogAt = now;
    logger.info(String(line || '').slice(0, 200));
  });
  ipcMain.handle('bc-overlay-state', async (event) => {
    if (!fromBroadcast(event)) return { error: 'Overlays stay on the local page.' };
    const token = localOverlayToken();
    const { WIDGETS, W, HGT } = require('../src/studio');
    const { placeWidget } = require('./broadcast/widgets');
    const hosted = hostedWidgetsProvider();
    const layout = (hosted && hosted.layout) || layoutProvider() || { boxes: {}, canvas: { w: W, h: HGT }, goalTitle: '' };
    const scene = { w: W, h: HGT };
    const positions = {};
    for (const id of Object.keys(WIDGETS)) positions[id] = placeWidget(id, layout, scene);
    return {
      scenes: loadOverlays(overlayFile()).scenes,
      catalog: (hosted && hosted.catalog) || builtinCatalog(localOrigin, token),
      labels: WIDGETS,
      hosted: !!(hosted && hosted.catalog),
      layout,
      scene,
      positions,
    };
  });
  ipcMain.handle('bc-overlay-save', async (event, body) => {
    if (!fromBroadcast(event)) return { error: 'Overlays stay on the local page.' };
    const saved = saveOverlays(overlayFile(), { scenes: body && body.scenes });
    if (body && body.scene) programScene = body.scene;
    syncOverlayWindows(body && body.scene);
    return { ok: true, scenes: saved.scenes };
  });
  ipcMain.handle('bc-overlay-refresh', async (event, id) => {
    if (!fromBroadcast(event)) return { ok: false };
    browserLayers.refreshLayer(String(id || ''));
    return { ok: true };
  });
  ipcMain.handle('bc-self-test', async (event) => {
    if (!fromBroadcast(event)) return { error: 'Tests run only from the Broadcast window.' };
    if (active) return { error: 'End the live send before testing devices.' };
    stopPreviewPump();
    logger.info('self-test start');
    const { runSelfTest } = require('./broadcast/self-test');
    const report = await runSelfTest({ alpha: ALPHA_VERSION, log: logger });
    const text = JSON.stringify(report);
    logger.info(`self-test ${text}`);
    return report;
  });
  ipcMain.handle('bc-stop-preview', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    if (previewPump && typeof previewPump.cancel === 'function') previewPump.cancel();
    stopPreviewPump();
    return { ok: true };
  });
  ipcMain.handle('bc-screen-pref', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    let forceShm = false;
    try { forceShm = readForceShm(fs.readFileSync(path.join(app.getPath('userData'), 'broadcaster', 'screen-capture.json'), 'utf8'), nvidiaPresent()); } catch { /* DMA-BUF stays on */ }
    return { ok: true, forceShm, nvidia: nvidiaPresent() };
  });
  ipcMain.handle('bc-screen-pref-set', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    const forceShm = !!(body && body.forceShm);
    const file = path.join(app.getPath('userData'), 'broadcaster', 'screen-capture.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ forceShm }));
    logger.info(`screen capture shared memory ${forceShm ? 'on' : 'off'} for the next launch`);
    return { ok: true, forceShm, later: true };
  });
  ipcMain.handle('bc-restart-portals', async (event, body) => {
    if (!fromBroadcast(event)) return { ok: false };
    if (!body || body.confirmed !== true) return { ok: false, error: 'Confirm the restart first.' };
    const { spawn } = require('child_process');
    const code = await new Promise((resolve) => {
      const child = spawn('systemctl', ['--user', 'restart', 'xdg-desktop-portal', 'xdg-desktop-portal-kde'], { stdio: 'ignore' });
      child.on('error', () => resolve(127));
      child.on('close', (status) => resolve(status == null ? 1 : status));
    });
    logger.info(`restarted xdg-desktop-portal and xdg-desktop-portal-kde exit ${code}`);
    return { ok: code === 0, code };
  });
  ipcMain.on('bc-client-error', (event, body) => {
    if (!fromBroadcast(event) || !body || typeof body !== 'object') return;
    errorReporter.push({ source: body.source || 'renderer', message: body.message, stack: body.stack });
  });
  ipcMain.handle('bc-send-logs', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    let text = '';
    try { text = fs.readFileSync(path.join(app.getPath('userData'), 'logs', 'main.log'), 'utf8').slice(-64000); }
    catch { text = ''; }
    errorReporter.push({ source: 'log', message: 'main.log', stack: text || 'The log file was empty.' });
    errorReporter.flush();
    const res = await hostedFetch('/api/desktop/errors', { method: 'POST', body: { events: [{ source: 'log', message: 'main.log', stack: text }] } });
    return { ok: !!(res && res.status === 200), status: res && res.status || 0 };
  });
  ipcMain.handle('bc-cancel-pick', async (event) => {
    if (!fromBroadcast(event)) return { ok: false };
    if (previewPump && typeof previewPump.cancel === 'function') previewPump.cancel();
    stopPreviewPump();
    stopPortalGrabs();
    desktopPicker.forget();
    if (screenRecovery && screenRecovery.reset) screenRecovery.reset();
    return { ok: true, cancelled: true };
  });
  ipcMain.handle('bc-stop-feed', async (event, kind) => {
    if (!fromBroadcast(event)) return { ok: false };
    const which = kind === 'window' ? 'window' : kind === 'screen' ? 'screen' : kind === 'camera' ? 'camera' : kind === 'capture' ? 'capture' : '';
    if (which === 'screen' || which === 'window') {
      desktopPicker.forget(which);
      if (screenRecovery && screenRecovery.reset) screenRecovery.reset();
      const pump = feedPumps.get(which);
      if (pump && typeof pump.cancel === 'function') pump.cancel();
    }
    if (which) stopOneFeed(which);
    else {
      stopPreviewPump();
      stopPortalGrabs();
    }
    return { ok: true, stopped: which || 'all' };
  });
  ipcMain.handle('bc-watch-preview', async (event, body) => {
    if (!fromBroadcast(event)) return { error: 'Capture is only available on the local Broadcast or Dashboard page.' };
    if (active) return { error: 'Preview stays off while the encoder is running.' };
    if (body && (body.source === 'test' || body.source === 'bgr')) {
      if (previewPump && previewKey === body.source) return { ok: true, already: true };
      const bgr = body.source === 'bgr';
      stopPreviewPump();
      askedPreviewFps = 30;
      previewKey = body.source;
      const started = Date.now();
      let announced = false;
      const input = bgr
        ? ['-re', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=30,format=bgr24']
        : ['-re', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30'];
      previewPump = startJpegPreview({
        ffmpegPath: ffmpegPath(),
        args: ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input, '-an', '-vf', 'scale=960:540', '-r', '30', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'],
        onFrame: (jpeg, ms) => {
          const now = Date.now();
          receivedTimes.push(now);
          while (receivedTimes.length && receivedTimes[0] < now - 1000) receivedTimes.shift();
          if (!announced) { announced = true; logger.info(`preview ${body.source} first frame in ${ms} ms`); }
          postPreviewFrame(jpeg, { source: body.source, askedFps: 30, receivedFps: receivedTimes.length });
        },
        onFail: (error) => {
          logger.info(`preview ${body.source} failed after ${Date.now() - started} ms: ${error && error.message ? error.message : error}`);
          send('bc-preview-frame', { source: body.source, error: error && error.message ? error.message : 'preview failed' });
        },
      });
      return { ok: true };
    }
    const requested = body && body.source;
    if (requested !== 'camera' && requested !== 'capture' && requested !== 'screen' && requested !== 'window' && requested !== 'test' && requested !== 'bgr') {
      return { error: 'Choose a source first.' };
    }
    const source = requested === 'camera' ? 'camera' : 'capture';
    if (requested === 'screen' || requested === 'window') {
      if (body && body.page) {
        setPickKind(requested);
        return { ok: true, page: true };
      }
      let desktop = null;
      try { desktop = sanitizeDesktop(body.desktop, requested); }
      catch (e) { return { error: e.message }; }
      const savedId = desktopPicker.savedId(requested);
      if (savedId && !(body && body.replace) && String(desktop.id || '').endsWith(':picker')) {
        desktop = Object.assign({}, desktop, { id: savedId, picker: false, restore: true });
      }
      const key = stagePreviewKey({ source: requested, desktop });
      if (!key) return { error: 'Choose a screen or a window first.' };
      const { watchDecision } = require('./broadcast/preview-feeds');
      const decision = watchDecision(feedKeys, { kind: requested, key, replace: !!(body && body.replace) });
      if (decision.action === 'reuse') return { ok: true, already: true, reused: true };
      const otherDesktop = requested === 'screen' ? 'window' : 'screen';
      if (feedPumps.has(otherDesktop)) stopOneFeed(otherDesktop);
      askedPreviewFps = 15;
      if (desktop.backend === 'portal') {
        lastDesktop = desktop;
        logger.info(`preview ${requested} portal hold: ${desktop.id}${desktop.picker ? ' picker' : ''}`);
        const grab = startPortalGrab(Object.assign({}, desktop, { kind: requested, buffer: screenRecovery && screenRecovery.buffer, replace: !!(body && body.replace) }));
        grab.onOpen = (row) => {
          if (row && row.code === 0 && row.id && !String(row.id).endsWith(':picker')) {
            screenRestoreId = String(row.id);
            desktopPicker.remember(requested, { id: screenRestoreId });
          }
        };
        grab.onFrame = (jpeg) => {
          const now = Date.now();
          receivedTimes.push(now);
          while (receivedTimes.length && receivedTimes[0] < now - 1000) receivedTimes.shift();
          postPreviewFrame(jpeg, { source: requested, askedFps: 30, receivedFps: receivedTimes.length });
        };
        grab.onFail = (message) => {
          logger.info(`preview ${requested} failed: ${message || 'portal'}`);
          send('bc-preview-frame', { source: requested, error: message || 'The desktop portal did not open.' });
          if (feedPumps.get(requested) === grab) stopOneFeed(requested);
          grab.stop();
        };
        attachFeed(requested, key, grab);
        return { ok: true, held: true };
      }
      let plan;
      try { plan = await prepareSource(requested, { desktop, preview: true }); }
      catch (e) { return { error: e.message }; }
      if (!plan.ok) return { error: plan.blocker || 'This desktop source has no preview.' };
      const args = capturePreviewArgs(plan.video);
      logger.info(`preview ${requested} hold once`);
      const pump = startJpegPreview({
        ffmpegPath: ffmpegPath(),
        args,
        onFrame: (jpeg) => {
          const now = Date.now();
          receivedTimes.push(now);
          while (receivedTimes.length && receivedTimes[0] < now - 1000) receivedTimes.shift();
          postPreviewFrame(jpeg, { source: requested, askedFps: 15, receivedFps: receivedTimes.length });
        },
        onFail: (error) => {
          send('bc-preview-frame', { source: requested, error: error && error.message ? error.message : 'preview failed' });
          if (feedPumps.get(requested) === pump) stopOneFeed(requested);
        },
      });
      attachFeed(requested, key, pump);
      return { ok: true, held: true };
    }
    const devices = (machine && machine.captureDevices) || [];
    const dev = devices.find((d) => d.path === (source === 'camera' ? body.faceDevice : body.videoDevice));
    let mode = dev && (dev.modes || []).find((m) => m.id === (source === 'camera' ? body.faceModeId : body.modeId));
    if (source === 'camera') {
      const fit = pickPreviewMode(dev && dev.modes, 640, 360);
      if (fit) mode = fit;
    }
    if (source === 'capture' && (!dev || dev.role !== 'capture-card')) return { error: 'No capture card connected' };
    if (source === 'camera' && dev && dev.role === 'capture-card') return { error: 'That device is the capture card.' };
    if (!dev || !mode) return { error: source === 'camera' ? 'Select a camera and a listed mode before preview.' : 'Select a capture device and a listed mode before preview.' };
    if (source === 'capture' && body.faceDevice && body.faceDevice === dev.path) return { error: 'No capture card connected' };
    const key = stagePreviewKey(Object.assign({ source }, body));
    const { watchDecision } = require('./broadcast/preview-feeds');
    const decision = watchDecision(feedKeys, { kind: source, key, replace: !!(body && body.replace) });
    if (decision.action === 'reuse') return { ok: true, already: true };
    let plan;
    try {
      plan = await prepareSource(source, {
        capture: { device: dev, mode },
        face: source === 'camera' ? { device: dev, mode } : null,
        preview: true,
        mjpegDecode: machine && machine.mjpegDecode,
      });
    } catch (e) {
      return { error: e.message };
    }
    if (!plan.ok) return { error: plan.blocker || 'This device has no preview.' };
    const args = capturePreviewArgs(plan.video, mode);
    const started = Date.now();
    askedPreviewFps = Number(mode.fps) || 0;
    logger.info(`preview ${source} hold once ${dev.path} ${mode.width}x${mode.height}@${mode.fps}`);
    let announced = false;
    if (source === 'capture' && body.faceCutout === true) syncFaceCut(body).catch(() => {});
    const pump = startJpegPreview({
      ffmpegPath: ffmpegPath(),
      args,
      onFrame: (jpeg, ms) => {
        const now = Date.now();
        receivedTimes.push(now);
        const cut = now - 1000;
        while (receivedTimes.length && receivedTimes[0] < cut) receivedTimes.shift();
        if (!announced) {
          announced = true;
          logger.info(`preview ${source} first frame in ${ms} ms`);
        }
        postPreviewFrame(jpeg, {
          source,
          askedFps: askedPreviewFps,
          receivedFps: receivedTimes.length,
        });
      },
      onFail: (error) => {
        const raw = `${error && error.message ? error.message : ''}\n${error && error.stderr ? error.stderr : ''}`;
        const explained = explainCaptureFailure(source, raw);
        const message = explained.code === 'EBUSY' || explained.code === 'DEVICE_LOST'
          ? explained.message
          : (error && error.message ? error.message : 'preview failed');
        logger.info(`preview ${source} failed after ${Date.now() - started} ms: ${message}${error && error.stderr ? '\npreview stderr: ' + String(error.stderr).slice(-1500) : ''}`);
        send('bc-preview-frame', { source, error: message });
        if (feedPumps.get(source) === pump) stopOneFeed(source);
      },
    });
    attachFeed(source, key, pump);
    return { ok: true };
  });
  const portalCache = new Map();
  ipcMain.handle('bc-list-desktop', async (event, kind) => {
    if (!fromBroadcast(event)) return { error: 'Capture is only available on the local Broadcast page.' };
    const which = kind === 'window' ? 'window' : 'screen';
    const backend = screenBackend();
    if (portalCache.has(which)) return portalCache.get(which);
    if (backend === 'x11') {
      const sources = which === 'window' ? ((machine && machine.x11Windows) || []) : ((machine && machine.screens) || []).map((s) => ({
        id: s.name, name: s.name, width: s.width, height: s.height, x: s.x, y: s.y, kind: 'screen', backend: 'x11',
      }));
      const result = { backend, sources };
      portalCache.set(which, result);
      logger.info(`${which} list x11: ${sources.length}`);
      return result;
    }
    const flight = portalLists[which].run(() => desktopCapturer.getSources({
      types: [which],
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: false,
    }));
    if (flight.started) logger.info(`${which} portal list start`);
    else logger.info(`${which} portal list joined the request already open`);
    try {
      const rows = await withDeadline(flight.promise, portalWaitMs(true), `${which} list`);
      const sources = rows.map(classifyElectronSource).filter((row) => row && row.kind === which);
      const result = { backend: 'portal', sources, hint: '', pickerShown: true };
      portalCache.set(which, result);
      logger.info(`${which} portal list ${sources.length}`);
      logger.info(require('./broadcast/portal-flight').portalLogLine({ kind: which, code: 0, pickerShown: true, state: 'listed' }));
      return result;
    } catch (e) {
      const detail = (e && (e.stack || e.message)) || (typeof e === 'string' ? e : JSON.stringify(e)) || 'unknown error';
      const copy = portalErrorCopy(e && e.message);
      logger.info(`${which} portal list failed: ${detail}`);
      logger.info(require('./broadcast/portal-flight').portalLogLine({ kind: which, code: /timed out/i.test(copy.detail) ? 'timeout' : 2, pickerShown: false, state: 'error' }));
      return { error: copy.detail, hint: copy.hint, backend: 'portal', sources: [], pickerShown: false };
    }
  });
  ipcMain.handle('bc-preview', async (event, body) => {
    if (!fromBroadcast(event)) return { error: 'Capture is only available on the local Broadcast page.' };
    const source = body && SOURCE_IDS.has(body.source) ? body.source : 'test';
    const outFile = path.join(os.tmpdir(), `ob-preview-${process.pid}.jpg`);
    let capture = null;
    let face = null;
    let desktop = null;
    const devices = (machine && machine.captureDevices) || [];
    if (source === 'capture' || source === 'camera') {
      const wanted = source === 'camera' ? body.faceDevice : body.videoDevice;
      const wantedMode = source === 'camera' ? body.faceModeId : body.modeId;
      const dev = devices.find((d) => d.path === wanted);
      const mode = dev && (dev.modes || []).find((m) => m.id === wantedMode);
      if (!dev || !mode) return { error: source === 'camera' ? 'Select a camera and a listed mode before preview.' : 'Select a capture device and a listed mode before preview. Preview opens that device once, then closes it.' };
      capture = { device: dev, mode };
      if (source === 'camera') face = { device: dev, mode };
    }
    if (source === 'screen' || source === 'window') {
      try { desktop = sanitizeDesktop(body.desktop, source); }
      catch (e) { return { error: e.message }; }
      if (desktop.backend === 'portal') {
        const started = Date.now();
        logger.info(`preview ${source} portal start: ${desktop.id}`);
        const grab = startPortalGrab(desktop);
        try {
          const jpeg = await grab.oneFrame();
          logger.info(`preview ${source} first frame in ${Date.now() - started} ms`);
          return { jpegBase64: jpeg.toString('base64') };
        } catch (e) {
          logger.info(`preview ${source} failed after ${Date.now() - started} ms: ${e.message}`);
          return { error: e.message };
        } finally {
          grab.stop();
        }
      }
    }
    try {
      const shot = await previewFrame({
        source, outFile, capture, desktop, face, mjpegDecode: machine && machine.mjpegDecode,
        log: (event) => {
          if (event.type === 'start') logger.info(`preview ${source} ffmpeg start: ffmpeg ${(event.args || []).join(' ')}`);
          else if (event.type === 'first-frame') logger.info(`preview ${source} first frame in ${event.ms} ms`);
          else if (event.type === 'fail') logger.info(`preview ${source} ffmpeg failed after ${event.ms} ms exit ${event.exitCode == null ? 'killed' : event.exitCode}: ${event.message || ''}${event.stderr ? '\npreview stderr: ' + String(event.stderr).slice(-1500) : ''}`);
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
      partition: 'persist:broadcaster',
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; stopPulse(); });
  await win.loadFile(path.join(__dirname, 'broadcaster.html'));
  return win;
}

async function shutdownBroadcaster() {
  stopOverlayFeed();
  try { browserLayers.stopAll(); } catch { /* already stopped */ }
  stopPreviewPump();
  stopPortalGrabs();
  killDescendantFfmpeg();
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

function overlayFile() {
  return path.join(userDir(), 'overlays.json');
}

let overlayTokenProvider = () => '';
let layoutProvider = () => null;
let hostedWidgetsProvider = () => null;
let hostedFetch = async () => ({ status: 0 });
function setOverlayTokenProvider(fn) { overlayTokenProvider = typeof fn === 'function' ? fn : () => ''; }
function setLayoutProvider(fn) { layoutProvider = typeof fn === 'function' ? fn : () => null; }
function setHostedWidgetsProvider(fn) { hostedWidgetsProvider = typeof fn === 'function' ? fn : () => null; }
const { createErrorReporter } = require('./broadcast/error-report');
const { setErrorSink } = require('./broadcast/error-bus');
const errorReporter = createErrorReporter({
  send(batch) {
    hostedFetch('/api/desktop/errors', { method: 'POST', body: { events: batch } }).catch(() => {});
  },
});
setErrorSink((event) => errorReporter.push(event));
function setHostedFetch(fn) { hostedFetch = typeof fn === 'function' ? fn : async () => ({ status: 0 }); }
function localOverlayToken() {
  try { return String(overlayTokenProvider() || ''); } catch { return ''; }
}

let programScene = 'capture';
let latestBrowserFrame = null;
let overlayFeed = null;
const OVERLAY_FRAME_W = 960;
const OVERLAY_FRAME_H = 540;

function sceneLayers(scene) {
  const data = loadOverlays(overlayFile());
  return (data.scenes && data.scenes[scene || programScene]) || [];
}

function visibleBrowserOverlay(scene) {
  return sceneLayers(scene).some((layer) => layer.visible !== false && (layer.url || layer.kind === 'text'));
}

function composeBrowserFrame(scene) {
  const shots = browserLayers.snapshots();
  const layers = [];
  const rows = require('./broadcast/widgets').uniqueWidgets(sceneLayers(scene));
  for (const layer of rows) {
    if (layer.visible === false || layer.kind === 'program' || layer.kind === 'face') continue;
    const shot = layer.kind === 'text'
      ? require('./scene-edit').textBitmap(layer.text || layer.name || 'Text', layer.w, layer.h)
      : shots.find((row) => row.id === layer.id);
    if (!shot) continue;
    const pageW = shot.sw || layer.pageW || layer.w || 1;
    const sceneW = Number(layer.w) > 0 ? Number(layer.w) : pageW;
    layers.push({
      ...shot,
      x: Math.round((Number(layer.x) || 0) * OVERLAY_FRAME_W / 1920),
      y: Math.round((Number(layer.y) || 0) * OVERLAY_FRAME_H / 1080),
      scale: (sceneW / pageW) * OVERLAY_FRAME_W / 1920,
      opacity: layer.opacity,
      crop: layer.crop,
      visible: true,
    });
  }
  if (!layers.length) return null;
  return compositeLayers(OVERLAY_FRAME_W, OVERLAY_FRAME_H, layers);
}

function stopOverlayFeed() {
  if (!overlayFeed) return;
  clearInterval(overlayFeed.timer);
  overlayFeed = null;
}

function startOverlayFeed(handle, scene) {
  stopOverlayFeed();
  if (!handle || !handle.browserStdin) return;
  const video = handle.browserStdin;
  const audio = handle.overlayAudioStdin;
  let videoBusy = false;
  let audioBusy = false;
  const blank = Buffer.alloc(OVERLAY_FRAME_W * OVERLAY_FRAME_H * 4);
  const timer = setInterval(() => {
    const frame = latestBrowserFrame && latestBrowserFrame.length === blank.length ? latestBrowserFrame : blank;
    if (!videoBusy && video.writable) {
      videoBusy = !video.write(frame);
      if (videoBusy) video.once('drain', () => { videoBusy = false; });
    }
    if (audio && !audioBusy && audio.writable) {
      const pcm = browserLayers.takeMixedPcm(1920, sceneLayers(scene));
      audioBusy = !audio.write(pcm);
      if (audioBusy) audio.once('drain', () => { audioBusy = false; });
    }
  }, 67);
  if (timer.unref) timer.unref();
  overlayFeed = { timer };
}

function syncOverlayWindows(scene) {
  const data = loadOverlays(overlayFile());
  const layers = (data.scenes && data.scenes[scene || 'capture']) || [];
  const keep = new Set(layers.filter((layer) => layer.visible || !layer.shutdownWhenHidden).map((layer) => layer.id));
  for (const snap of browserLayers.snapshots()) if (!keep.has(snap.id)) browserLayers.stopLayer(snap.id);
  for (const layer of layers) {
    if (layer.kind === 'program' || layer.kind === 'face' || layer.kind === 'text' || !layer.url) continue;
    if (layer.visible === false && layer.shutdownWhenHidden) browserLayers.stopLayer(layer.id);
    else browserLayers.updateLayer(layer, { fps: 30 });
  }
}

let overlayPump = null;
function ensureOverlayPump() {
  if (overlayPump) return;
  const { nativeImage } = require('electron');
  overlayPump = setInterval(() => {
    const frame = composeBrowserFrame(programScene);
    if (!frame) return;
    latestBrowserFrame = frame;
    try {
      const image = nativeImage.createFromBitmap(frame, { width: OVERLAY_FRAME_W, height: OVERLAY_FRAME_H, scaleFactor: 1 });
      send('bc-overlay-frame', { pngBase64: image.toPNG().toString('base64') });
    } catch { /* a bad bitmap does not stop the program preview */ }
  }, 200);
  if (overlayPump.unref) overlayPump.unref();
}

function showOverlayProof(png) {
  send('bc-overlay-frame', { pngBase64: Buffer.isBuffer(png) ? png.toString('base64') : String(png || '') });
}

function showPreviewStack({ jpeg, png } = {}) {
  if (jpeg) send('bc-preview-frame', { jpeg: Uint8Array.from(jpeg), source: 'test' });
  if (png) send('bc-overlay-frame', { pngBase64: Buffer.isBuffer(png) ? png.toString('base64') : String(png || '') });
}

function isSending() {
  return !!(active && active.pid);
}

function bitmapStats(image) {
  const bmp = image.toBitmap();
  const step = Math.max(4, Math.floor(bmp.length / 4 / 5000));
  let n = 0;
  let nonBlack = 0;
  let luma = 0;
  for (let i = 0; i < bmp.length; i += step * 4) {
    const b = bmp[i];
    const g = bmp[i + 1];
    const r = bmp[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    luma += y;
    if (y > 12) nonBlack += 1;
    n += 1;
  }
  return {
    nonBlackPixelPercent: n ? Math.round((nonBlack / n) * 1000) / 10 : 0,
    averageLuma: n ? Math.round((luma / n) * 10) / 10 : 0,
  };
}

function waitPreviewProof(browserWindow, { dashboardUrl } = {}) {
  const samples = {};
  let lastLog = 0;
  const onReport = (event, sample) => {
    if (!fromBroadcast(event) || !sample || !sample.view) return;
    samples[sample.view] = sample;
    const now = Date.now();
    if (now - lastLog > 5000) {
      lastLog = now;
      logger.info(`frames painted ${sample.framesPainted || 0} receiving ${sample.receivingFps || 0} fps painted ${sample.paintedFps || 0} fps non-black ${sample.nonBlackPixelPercent || 0}% (${sample.view})`);
    }
  };
  ipcMain.on('bc-preview-report', onReport);
  const waitView = (view, ms) => new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      const sample = samples[view];
      if (sample && sample.framesPainted > 0 && sample.nonBlackPixelPercent > 1) resolve(sample);
      else if (Date.now() >= deadline) resolve(sample || { view, framesPainted: 0, nonBlackPixelPercent: 0, averageLuma: 0, error: 'timeout' });
      else setTimeout(tick, 200);
    };
    tick();
  });
  const shot = async (view, device) => {
    const image = await browserWindow.capturePage();
    const safe = String(device || 'preview').replace(/[^a-z0-9]+/gi, '');
    const png = `/tmp/obst-preview-${safe}-${view}.png`;
    fs.writeFileSync(png, image.toPNG());
    return { png, window: bitmapStats(image) };
  };
  return (async () => {
    const windowId = browserWindow.webContents.id;
    const keyBefore = previewKey;
    const broadcast = await waitView('broadcast', 10000);
    const broadcastShot = await shot('broadcast', previewProbe);
    if (dashboardUrl) {
      await new Promise((resolve) => {
        browserWindow.webContents.once('did-finish-load', () => resolve());
        browserWindow.loadURL(dashboardUrl);
      });
    }
    const dashboard = dashboardUrl ? await waitView('dashboard', 10000) : null;
    const dashboardShot = dashboardUrl ? await shot('dashboard', previewProbe) : null;
    ipcMain.removeListener('bc-preview-report', onReport);
    const sameWindow = browserWindow.webContents.id === windowId && !browserWindow.isDestroyed();
    const previewKept = !keyBefore || (previewKey === keyBefore && !!(previewPump || (active && active.pid)));
    const here = browserWindow.webContents.getURL();
    const broadcastOk = !!(broadcast && broadcast.framesPainted > 0 && broadcast.nonBlackPixelPercent > 1 && broadcastShot.window.nonBlackPixelPercent > 1);
    const dashboardOk = !dashboardUrl || !!(sameWindow && previewKept && here.includes('/dashboard') && dashboard && dashboard.framesPainted > 0 && dashboard.nonBlackPixelPercent > 1 && dashboardShot.window.nonBlackPixelPercent > 1);
    return {
      ok: broadcastOk && dashboardOk,
      device: previewProbe,
      sameWindow,
      previewKept,
      broadcast: Object.assign({}, broadcast, { screenshot: broadcastShot.png, windowNonBlackPixelPercent: broadcastShot.window.nonBlackPixelPercent, windowAverageLuma: broadcastShot.window.averageLuma }),
      dashboard: dashboard ? Object.assign({}, dashboard, { screenshot: dashboardShot.png, sameWindow, previewKept, windowNonBlackPixelPercent: dashboardShot.window.nonBlackPixelPercent, windowAverageLuma: dashboardShot.window.averageLuma }) : null,
    };
  })();
}

function previewHoldStats() {
  return { key: previewKey, pid: previewPump && previewPump.pid ? previewPump.pid : 0, fps: receivedTimes.length };
}

module.exports = { openBroadcaster, shutdownBroadcaster, setLocalOrigin, setBroadcastWindow, setOverlayTokenProvider, setLayoutProvider, setHostedWidgetsProvider, setHostedFetch, armPreviewProbe, waitPreviewProof, showOverlayProof, showPreviewStack, setDestinationsProvider, setLogger, notifyUpdate, registerIpc, isSending, previewHoldStats };
