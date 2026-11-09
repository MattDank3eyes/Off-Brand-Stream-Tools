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
  $('preview').disabled = on;
  for (const el of document.querySelectorAll('#sources button, #sinks button')) el.disabled = on;
}

function statusText(s) {
  if (!s || s.phase === 'idle') return 'Idle. Nothing is encoding.';
  if (s.phase === 'live') {
    const kb = Math.round((s.publisherBytes || 0) / 1024);
    const n = (s.sinks || []).length;
    return `Live. One encoder, one uplink, ${kb} KB read, ${n} local sinks.`;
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

function currentOpts() {
  return {
    source: selectedSource(),
    sinks: [...state.sinks],
    muted: $('mute').getAttribute('aria-pressed') === 'true',
    allowSoftware: $('software').getAttribute('aria-pressed') === 'true',
    rtmpUrl: $('rtmp-url') ? $('rtmp-url').value : '',
    rtmpKey: $('rtmp-key') ? $('rtmp-key').value : '',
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
    if (s.phase === 'live') { setLive(true); $('status').textContent = statusText(s) + (s.rtmp === 'connected' ? ' RTMP copy connected.' : ''); return; }
    setLive(false);
    if (s.done) {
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
