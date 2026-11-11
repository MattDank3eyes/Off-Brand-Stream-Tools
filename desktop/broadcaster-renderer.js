'use strict';
// No timers. Preview is one still frame. Status changes only when the main process sends them.

const $ = (id) => document.getElementById(id);
const state = { source: 'test', sinks: new Set(), report: null, live: false };

function pressed(btn, on) { btn.setAttribute('aria-pressed', on ? 'true' : 'false'); }

function selectedSource() { return state.source; }

function paintSources(sources) {
  const box = $('sources');
  box.textContent = '';
  for (const src of sources) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'choice';
    b.setAttribute('role', 'radio');
    b.dataset.source = src.id;
    b.textContent = src.label;
    b.setAttribute('aria-checked', src.id === state.source ? 'true' : 'false');
    b.addEventListener('click', () => {
      if (state.live) return;
      state.source = src.id;
      for (const el of box.querySelectorAll('button')) el.setAttribute('aria-checked', el === b ? 'true' : 'false');
      const note = (state.sourceNotes || {})[src.id] || '';
      $('source-note').textContent = note;
      const box = $('capture-box');
      if (box) box.hidden = state.source !== 'capture';
    });
    box.appendChild(b);
  }
}

function paintSinks(sinks) {
  const box = $('sinks');
  box.textContent = '';
  for (const sink of sinks) {
    state.sinks.add(sink.id);
    const row = document.createElement('div');
    row.className = 'toggle';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'switch';
    b.dataset.sink = sink.id;
    b.setAttribute('aria-pressed', 'true');
    b.setAttribute('aria-label', sink.label);
    const knob = document.createElement('i');
    b.appendChild(knob);
    const name = document.createElement('span');
    name.textContent = sink.label;
    b.addEventListener('click', () => {
      if (state.live) return;
      const on = b.getAttribute('aria-pressed') !== 'true';
      pressed(b, on);
      if (on) state.sinks.add(sink.id); else state.sinks.delete(sink.id);
    });
    row.append(b, name);
    box.appendChild(row);
  }
}

function paintSession(machine) {
  const el = $('session-text');
  if (!el) return;
  const session = (machine && machine.session) || {};
  el.textContent = session.limitation || 'Session type was not reported.';
}

function paintMachine(machine) {
  const el = $('machine');
  if (!el || !machine) return;
  const ff = machine.ffmpeg || {};
  const screens = (machine.screens || []).map((s) => `${s.name} ${s.width}x${s.height}`).join(', ');
  const lines = [
    ff.version ? `ffmpeg ${ff.version} at ${ff.path}. PipeWire input ${ff.pipewire ? 'is' : 'is not'} in this build. Ladder ${machine.ladder}.` : (ff.error || 'ffmpeg was not found on PATH.'),
    screens ? `xrandr outputs: ${screens}.` : (machine.screensError || 'No X11 output was listed.'),
    machine.wayland && machine.wayland.executed ? machine.wayland.blocker : 'Wayland portal was not asked.',
    (machine.cameras || []).length ? `Cameras: ${machine.cameras.join(', ')}.` : 'No V4L2 camera was found.',
    machine.mic && machine.mic.pulse ? 'Pulse microphone socket is present.' : 'No Pulse or PipeWire microphone socket was found.',
    `Windows device list ${machine.windowsExecuted ? 'ran' : 'did not run'}. macOS device list ${machine.macExecuted ? 'ran' : 'did not run'}. Intel and Apple Silicon each need their own capture run.`,
  ];
  el.textContent = lines.join(' ');
}

function paintEncoders(report) {
  const box = $('encoders');
  box.textContent = '';
  const lines = [];
  for (const hw of report.hardware || []) {
    const stateWord = hw.usable ? 'opened' : (hw.probed === false ? 'not probed here' : 'did not open');
    const vendor = hw.vendor ? `${hw.vendor} ` : '';
    lines.push(`${vendor}${hw.id}: ${stateWord}${hw.advice ? `. ${hw.advice}` : ''}`);
  }
  if (!(report.hardware || []).length) lines.push(report.error || 'No hardware H.264 encoder was probed.');
  box.textContent = lines.join('\n');
  const unused = (report.leftUnused || []).slice().sort((a, b) => a.localeCompare(b));
  $('encoder-note').textContent = unused.length
    ? `Installed and left unused, so this send stays one H.264 stream: ${unused.join(', ')}.`
    : 'HEVC and AV1 stay unused so this send stays one H.264 stream.';
}

function setLive(on) {
  state.live = on;
  $('go').disabled = on;
  $('stop').disabled = !on;
  $('software').disabled = on;
  $('mute').disabled = on;
  if ($('preview')) $('preview').disabled = on;
  for (const el of document.querySelectorAll('#sources button, #sinks button, #capture-box select, #capture-box input, #card-audio, #mic-audio, #card-volume, #mic-volume, #card-mute, #mic-mute')) el.disabled = on;
}

function statusText(s) {
  if (!s || s.phase === 'idle') return 'Idle. Nothing is encoding.';
  if (s.phase === 'live') {
    const kb = Math.round((s.publisherBytes || 0) / 1024);
    const n = (s.sinks || []).length;
    const loss = s.deviceLost ? ' The capture device stopped. Nothing is still encoding.' : '';
    return `Live. One encoder, one uplink, ${kb} KB read, ${n} local sinks.${loss}`;
  }
  return s.text || 'Idle. Nothing is encoding.';
}

function showUsage(sample, plan) {
  if (!sample) { $('usage').textContent = ''; return; }
  if (!sample.available) {
    $('usage').textContent = 'Resource counters need Linux /proc. This session did not sample CPU.';
    return;
  }
  const cpu = sample.cpuSeconds == null ? 'n/a' : `${sample.cpuSeconds.toFixed(2)} s CPU`;
  const ram = sample.hwmKb == null ? 'n/a' : `${Math.round(sample.hwmKb / 1024)} MB peak`;
  $('usage').textContent = `${plan && plan.label ? plan.label + ' ' : ''}${cpu}, ${ram}.`;
}

function fillSelect(sel, options, placeholder) {
  if (!sel) return;
  const current = sel.value;
  sel.textContent = '';
  const blank = document.createElement('option');
  blank.value = '';
  blank.textContent = placeholder;
  sel.appendChild(blank);
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    if (opt.value === current) o.selected = true;
    sel.appendChild(o);
  }
}

function selectedDevice() {
  const devices = state.captureDevices || [];
  const id = $('capture-video') && $('capture-video').value;
  return devices.find((d) => d.path === id) || null;
}

function paintFaceModes() {
  const devices = state.captureDevices || [];
  const id = $('face-video') && $('face-video').value;
  const dev = devices.find((d) => d.path === id) || null;
  const modes = (dev && dev.modes) || [];
  fillSelect($('face-mode'), modes.map((m) => ({ value: m.id, label: m.label })), 'Select a listed face mode');
  const note = $('cutout-note');
  const info = state.cutout || {};
  if (!note) return;
  const measured = info.lastMs != null ? ` One 256x144 pass on this computer took ${info.lastMs} ms.` : '';
  note.textContent = info.available
    ? `Cutout is opt-in and uses the Apache-2.0 selfie model at 256x144 on the face camera only. The capture card is not segmented.${measured} Hair and fingers were not measured. This is not NVIDIA Broadcast.`
    : 'Face cutout did not load, so the switch does nothing. The capture card can still be sent without it.';
}

function paintModes() {
  const dev = selectedDevice();
  const modes = (dev && dev.modes) || [];
  fillSelect($('capture-mode'), modes.map((m) => ({ value: m.id, label: m.label })), 'Select a listed mode');
  const suggested = modes.find((m) => m.suggested);
  const sel = $('capture-mode');
  if (sel && !sel.value && suggested) sel.value = suggested.id;
  const note = $('capture-note');
  if (!note) return;
  if (!dev) note.textContent = 'Pick the capture card. Nothing is opened until you preview or press Start. 1080p60 is used only when that device listed it.';
  else if (suggested) note.textContent = dev.suggestion || suggested.label;
  else note.textContent = dev.probeError || 'This device did not list 1920x1080 at 60 or 59.94. Pick one of the listed modes. A 30 fps mode stays 30 fps.';
}

function paintCapture(machine) {
  state.captureDevices = (machine && machine.captureDevices) || [];
  const audio = (machine && machine.audioDevices) || [];
  const deviceOpts = state.captureDevices.map((d) => ({ value: d.path, label: `${d.name} ${d.path}` }));
  fillSelect($('capture-video'), deviceOpts, 'Select the capture card');
  fillSelect($('face-video'), deviceOpts, 'No face camera');
  const audioOpts = audio.filter((d) => d.selectable).map((d) => ({ value: d.id, label: d.label }));
  fillSelect($('card-audio'), audioOpts, 'No capture-card audio');
  fillSelect($('mic-audio'), audioOpts, 'No microphone');
  paintModes();
  paintFaceModes();
  const box = $('capture-box');
  if (box) box.hidden = state.source !== 'capture';
}

function paintLevels(levels) {
  for (const key of ['card', 'mic']) {
    const bar = $(key + '-meter-bar');
    const text = $(key + '-meter-text');
    if (!bar || !text) continue;
    const db = levels && Object.prototype.hasOwnProperty.call(levels, key) ? levels[key] : null;
    if (db == null) {
      bar.style.width = '0%';
      text.textContent = 'No sample yet.';
      continue;
    }
    const pct = Math.max(0, Math.min(100, ((Number(db) + 60) / 60) * 100));
    bar.style.width = pct + '%';
    text.textContent = `RMS ${Number(db).toFixed(1)} dB from this encode.`;
  }
}

function currentOpts() {
  const num = (id, fallback) => {
    const el = $(id);
    if (!el || el.value === '') return fallback;
    const n = Number(el.value);
    return Number.isInteger(n) ? n : fallback;
  };
  return {
    source: selectedSource(),
    sinks: [...state.sinks],
    muted: $('mute') ? $('mute').getAttribute('aria-pressed') === 'true' : false,
    allowSoftware: $('software') ? $('software').getAttribute('aria-pressed') === 'true' : false,
    rtmpUrl: $('rtmp-url') ? $('rtmp-url').value : '',
    rtmpKey: $('rtmp-key') ? $('rtmp-key').value : '',
    rtmpUrl2: $('rtmp-url-2') ? $('rtmp-url-2').value : '',
    rtmpKey2: $('rtmp-key-2') ? $('rtmp-key-2').value : '',
    videoKbps: num('video-kbps', ''),
    videoDevice: $('capture-video') ? $('capture-video').value : '',
    modeId: $('capture-mode') ? $('capture-mode').value : '',
    cardAudio: $('card-audio') ? $('card-audio').value : '',
    micAudio: $('mic-audio') ? $('mic-audio').value : '',
    cardVolume: num('card-volume', 100),
    micVolume: num('mic-volume', 100),
    cardMuted: $('card-mute') ? $('card-mute').getAttribute('aria-pressed') === 'true' : false,
    micMuted: $('mic-mute') ? $('mic-mute').getAttribute('aria-pressed') === 'true' : false,
    faceDevice: $('face-video') ? $('face-video').value : '',
    faceModeId: $('face-mode') ? $('face-mode').value : '',
    faceCutout: $('face-cutout') ? $('face-cutout').getAttribute('aria-pressed') === 'true' : false,
  };
}

async function boot() {
  try { await bootInner(); }
  catch (e) {
    const gap = document.getElementById('broadcast-gap');
    if (gap) gap.textContent = e && e.message ? e.message : 'Broadcast controls did not start.';
  }
}

async function bootInner() {
  window.bc.onStatus((s) => {
    paintLevels(s.levels);
    if (s.phase === 'live') { setLive(true); $('status').textContent = statusText(s) + (s.rtmp === 'connected' ? ' RTMP copy connected.' : ''); return; }
    setLive(false);
    if (s.deviceLost) $('status').textContent = 'The capture device stopped. The encode has ended and the device is not held open.';
    else if (s.done) {
      const kb = Math.round((s.publisherBytes || 0) / 1024);
      const n = (s.sinks || []).length;
      $('status').textContent = `Stopped. One uplink of ${kb} KB copied to ${n} local sinks.`;
      showUsage(s.sample, s.plan);
      return;
    }
    $('status').textContent = statusText(s);
  });
  window.bc.onDemo(async (payload) => {
    pressed($('software'), payload.allowSoftware === true && !(payload.result && payload.result.plan && payload.result.plan.kind === 'hardware'));
    pressed($('mute'), false);
    const r = payload.result || {};
    const st = r.status || {};
    $('status').textContent = `Stopped. One uplink of ${Math.round((st.publisherBytes || 0) / 1024)} KB copied to ${(st.sinks || []).length} local sinks.`;
    showUsage(r.sample, r.plan);
    if (payload.jpeg) {
      $('frame').src = `data:image/jpeg;base64,${payload.jpeg}`;
      $('frame').alt = 'One test-media frame';
    }
    const screen = payload.screen;
    $('screen-line').textContent = !screen ? '' : screen.ok
      ? `Screen on this machine: one ${screen.encoder} uplink, ${screen.bytes} bytes, ${screen.sinks} identical local sinks.`
      : `Screen on this machine: ${screen.blocker}`;
    const img = $('frame');
    if (img.getAttribute('src')) await img.decode().catch(() => {});
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.bc.painted();
  });
  const info = await window.bc.load();
  state.report = info.report;
  state.sourceNotes = info.sourceNotes || {};
  paintSession(info.machine);
  paintMachine(info.machine);
  paintEncoders(info.report);
  paintSources(info.sources);
  paintSinks(info.sinks);
  state.cutout = info.backgroundRemoval || {};
  paintCapture(info.machine);
  const faceCut = $('face-cutout');
  if (faceCut) {
    if (!state.cutout.available) faceCut.disabled = true;
    faceCut.addEventListener('click', () => { if (!state.live && state.cutout.available) pressed(faceCut, faceCut.getAttribute('aria-pressed') !== 'true'); });
  }
  const faceVideo = $('face-video');
  if (faceVideo) faceVideo.addEventListener('change', paintFaceModes);
  const video = $('capture-video');
  if (video) video.addEventListener('change', paintModes);
  for (const id of ['card-mute', 'mic-mute']) {
    const btn = $(id);
    if (btn) btn.addEventListener('click', () => { if (!state.live) pressed(btn, btn.getAttribute('aria-pressed') !== 'true'); });
  }
  $('source-note').textContent = state.sourceNotes.test || '';
  $('os-line').textContent = `Packages: ${info.osTargets.map((o) => o.label).join(', ')}. This window is ${info.platform}.`;
  const sw = $('software');
  sw.disabled = !!info.hardwareChosen;
  if (info.hardwareChosen) {
    $('encoder-note').textContent = `${info.hardwareChosen.label} Software H.264 stays off.`;
  }
  sw.addEventListener('click', () => pressed(sw, sw.getAttribute('aria-pressed') !== 'true'));
  const mute = $('mute');
  mute.addEventListener('click', () => pressed(mute, mute.getAttribute('aria-pressed') !== 'true'));
  $('go').addEventListener('click', async () => {
    $('status').textContent = 'Starting the single encoder…';
    try {
      await window.bc.go(currentOpts());
      setLive(true);
    } catch (e) {
      $('status').textContent = e && e.message ? e.message : 'Send did not start.';
    }
  });
  $('stop').addEventListener('click', async () => { await window.bc.stop(); });
  $('preview').addEventListener('click', async () => {
    $('preview').disabled = true;
    try {
      const frame = await window.bc.preview({ source: selectedSource() });
      if (frame.error) $('source-note').textContent = frame.error;
      else if (frame.jpegBase64) {
        $('frame').src = `data:image/jpeg;base64,${frame.jpegBase64}`;
        $('frame').alt = 'One captured frame';
      }
    } finally {
      if (!state.live) $('preview').disabled = false;
    }
  });
}

if (window.bc) boot();
else {
  const gap = document.getElementById('broadcast-gap');
  if (gap) gap.textContent = 'This page is not the desktop app, so capture stays off. Sign in on the account site for Dashboard. Nothing starts sending from here.';
}
