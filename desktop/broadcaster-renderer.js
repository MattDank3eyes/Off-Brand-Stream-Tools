(function () {
'use strict';
// The Broadcast window. Status numbers change only when the main process sends a sample.

const $ = (id) => document.getElementById(id);
window.addEventListener('error', (ev) => {
  if (window.bc && window.bc.reportError) window.bc.reportError({ source: 'renderer', message: ev.message || 'renderer error', stack: ev.error && ev.error.stack || '' });
});
window.addEventListener('unhandledrejection', (ev) => {
  const reason = ev.reason;
  if (window.bc && window.bc.reportError) window.bc.reportError({ source: 'renderer', message: reason && reason.message ? reason.message : String(reason), stack: reason && reason.stack || '' });
});
const sceneListApi = window.OffBrandSceneList || null;
const streamFormApi = window.OffBrandStreamForm || null;
const state = {
  source: '',
  sinks: new Set(),
  report: null,
  live: false,
  videoDevice: '',
  faceDevice: '',
  desktop: null,
  screens: [],
  windows: [],
  previewKey: '',
  memory: { cardId: '', cameraId: '', micId: '', done: false },
};

function pressed(btn, on) { if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false'); }
function selectedSource() { return state.source; }

function blank(text) {
  const el = document.createElement('p');
  el.className = 'fine';
  el.textContent = text;
  return el;
}

function roleBadge(role) {
  if (role === 'capture-card') return 'Capture card';
  if (role === 'camera') return 'Camera';
  if (role === 'none') return '';
  return 'Video';
}

function deviceName(d) {
  if (!d || !d.path) return 'No face camera';
  return d.friendly || d.product || d.name || 'Camera';
}

function toast(message) {
  const el = $('toast');
  if (!el) return;
  el.hidden = false;
  el.textContent = message;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 4200);
}

function visibleDevices(role) {
  return (state.captureDevices || []).filter((d) => !d.hidden && !d.metadata && (d.role === role || d.role === 'video' || d.disconnected));
}

function fillDeviceSelect(sel, devices, selected, placeholder) {
  if (!sel) return;
  sel.textContent = '';
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = devices.length ? placeholder : 'Nothing connected';
  sel.appendChild(empty);
  for (const dev of devices) {
    const o = document.createElement('option');
    o.value = dev.path;
    o.textContent = dev.disconnected ? `${deviceName(dev)} — Disconnected` : deviceName(dev);
    if (dev.path === selected) o.selected = true;
    o.title = dev.path || '';
    sel.appendChild(o);
  }
}

function rememberNow(patch) {
  state.memory = Object.assign({}, state.memory, patch || {});
  if (window.bc && window.bc.rememberDevices) window.bc.rememberDevices(patch).catch(() => {});
}

function restoreRemembered() {
  const mem = state.memory || {};
  const rows = state.captureDevices || [];
  const card = rows.find((d) => d.stableId && d.stableId === mem.cardId && d.role === 'capture-card' && !d.disconnected && d.selectable && !d.hidden);
  const goneCard = rows.find((d) => d.stableId && d.stableId === mem.cardId && d.role === 'capture-card' && d.disconnected);
  if (card) state.videoDevice = card.path;
  else if (goneCard) state.videoDevice = goneCard.path;
  else if (mem.cardId) state.videoDevice = '';
  const cam = rows.find((d) => d.stableId && d.stableId === mem.cameraId && !d.disconnected && d.selectable && !d.hidden);
  const goneCam = rows.find((d) => d.stableId && d.stableId === mem.cameraId && d.disconnected);
  if (cam) state.faceDevice = cam.path;
  else if (goneCam) state.faceDevice = goneCam.path;
  const mic = $('mic-audio');
  if (mic && mem.micId && [...mic.options].some((o) => o.value === mem.micId)) mic.value = mem.micId;
}

function paintDeviceButtons(box, devices, selected, onPick) {
  if (!box) return;
  box.textContent = '';
  if (!devices.length) {
    box.appendChild(blank('No video node was found.'));
    return;
  }
  for (const dev of devices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.path = dev.path;
    const skipped = dev.selectable === false || (dev.metadata && !dev.capture);
    b.disabled = !!skipped;
    b.setAttribute('aria-checked', !skipped && dev.path === selected ? 'true' : 'false');
    const name = document.createElement('span');
    name.className = 'dev-name';
    name.textContent = deviceName(dev);
    b.appendChild(name);
    const badge = roleBadge(dev.role);
    const suggested = (dev.modes || []).find((mode) => mode.suggested);
    const pic = globalThis.OffBrandPreview && globalThis.OffBrandPreview.pictureLabel ? globalThis.OffBrandPreview.pictureLabel(suggested) : '';
    if (badge || pic) {
      const tag = document.createElement('span');
      tag.className = 'dev-badge';
      tag.textContent = skipped ? `${badge || 'Video'} — unavailable` : [badge, pic].filter(Boolean).join(' · ');
      b.appendChild(tag);
    }
    const tip = [dev.path, skipped ? (dev.skipReason || dev.probeError) : ''].filter(Boolean).join(' — ');
    if (tip) b.title = tip;
    b.addEventListener('click', () => {
      if (state.live || skipped) return;
      onPick(dev.path);
    });
    box.appendChild(b);
  }
}

function sceneStore() {
  let raw = '';
  try { raw = localStorage.getItem('ob-studio-scenes') || ''; } catch { raw = ''; }
  const rows = sceneListApi ? sceneListApi.savedScenes(raw) : [];
  if (sceneListApi && raw && !rows.length) {
    try { localStorage.setItem('ob-studio-scenes', '[]'); } catch { /* keep the empty list in memory */ }
  }
  return rows;
}

function saveScenes(rows) {
  state.sceneList = rows;
  try { localStorage.setItem('ob-studio-scenes', JSON.stringify(rows)); } catch { /* private mode keeps the list for this page */ }
}

function studioApi() {
  if (!state.studioApi && window.OffBrandStudio) {
    const first = (state.sceneList && state.sceneList[0] && state.sceneList[0].id) || state.sceneId || '';
    if (!first) return null;
    state.studioApi = window.OffBrandStudio.createStudioBus(first);
  }
  return state.studioApi;
}

function activateScene(scene) {
  if (state.live || !scene) return;
  const api = studioApi();
  if (api) api.edit(scene.id);
  const frame = $('stage-frame');
  const fade = $('trans-fade') && $('trans-fade').getAttribute('aria-pressed') === 'true';
  const ms = $('trans-ms') ? Number($('trans-ms').value) || 0 : 0;
  if (fade && frame && ms > 0) {
    frame.style.transition = `opacity ${ms}ms linear`;
    frame.style.opacity = '0.15';
    setTimeout(() => { frame.style.opacity = '1'; }, Math.min(ms, 80));
  }
  state.sceneId = scene.id;
  state.source = scene.source || 'capture';
  paintScenes();
  const note = (state.sourceNotes || {})[state.source] || '';
  if ($('source-note')) $('source-note').textContent = note;
  if ($('stage-scene')) $('stage-scene').textContent = scene.label;
  if ($('status')) $('status').textContent = scene.label;
  paintEmpty(state.source);
  showProps(state.source === 'capture' ? 'program' : state.source === 'camera' ? 'face' : state.source);
  const editor = $('overlay-editor');
  if (editor && editor._sceneEdit) editor._sceneEdit.refresh();
}

function paintScenes() {
  const box = $('scenes');
  if (!box) return;
  if (!state.sceneList) state.sceneList = sceneStore();
  if (!state.sceneId) state.sceneId = (state.sceneList.find((scene) => scene.source === state.source) || state.sceneList[0] || {}).id;
  const current = state.sceneList.find((scene) => scene.id === state.sceneId);
  if ($('stage-scene') && current) $('stage-scene').textContent = current.label;
  box.textContent = '';
  if (!state.sceneList.length) {
    box.appendChild(blank('No scenes yet. Press + to add one.'));
    if ($('stage-scene')) $('stage-scene').textContent = '';
    return;
  }
  for (const scene of state.sceneList) {
    const b = document.createElement('div');
    b.className = 'scene-card';
    b.tabIndex = 0;
    b.setAttribute('role', 'radio');
    b.dataset.source = scene.source;
    b.setAttribute('aria-checked', scene.id === state.sceneId ? 'true' : 'false');
    const thumb = document.createElement('span');
    thumb.className = 'scene-thumb';
    thumb.style.background = scene.source === 'test' ? 'linear-gradient(90deg,#2040c0,#c02020,#20c040)' : '#141414';
    const name = document.createElement('span');
    name.textContent = scene.label;
    const ops = document.createElement('span');
    ops.className = 'scene-ops';
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.textContent = '✎';
    rename.title = 'Rename';
    rename.setAttribute('aria-label', 'Rename ' + scene.label);
    rename.addEventListener('click', (ev) => { ev.stopPropagation(); openSceneForm(scene); });
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '×';
    del.title = 'Delete';
    del.setAttribute('aria-label', 'Delete ' + scene.label);
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const next = state.sceneList.filter((row) => row.id !== scene.id);
      saveScenes(next);
      if (state.sceneId === scene.id && next[0]) activateScene(next[0]);
      else if (state.sceneId === scene.id) {
        state.sceneId = '';
        state.source = '';
        state.previewKey = '';
        if (window.bc && window.bc.stopPreview) window.bc.stopPreview();
        paintScenes();
        paintOverlayDesk();
      } else paintScenes();
    });
    ops.append(rename, del);
    b.append(thumb, name, ops);
    b.draggable = true;
    b.addEventListener('click', () => activateScene(scene));
    b.addEventListener('dblclick', (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest('button')) return;
      openSceneForm(scene);
    });
    b.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      activateScene(scene);
      sceneMenu(scene, ev.clientX, ev.clientY);
    });
    b.addEventListener('dragstart', (ev) => ev.dataTransfer.setData('text/plain', scene.id));
    b.addEventListener('dragover', (ev) => ev.preventDefault());
    b.addEventListener('drop', (ev) => {
      ev.preventDefault();
      const from = ev.dataTransfer.getData('text/plain');
      const rows = (state.sceneList || []).slice();
      const a = rows.findIndex((row) => row.id === from);
      const c = rows.findIndex((row) => row.id === scene.id);
      if (a < 0 || c < 0 || a === c) return;
      const [row] = rows.splice(a, 1);
      rows.splice(c, 0, row);
      saveScenes(rows);
      paintScenes();
    });
    box.appendChild(b);
  }
}

function askDialog(id, fill) {
  const dlg = $(id);
  if (!dlg) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      dlg.close();
      resolve(value);
    };
    fill(dlg, finish);
    dlg.addEventListener('cancel', () => finish(null), { once: true });
    try { dlg.showModal(); } catch { finish(null); }
  });
}

function askName(title, value) {
  return askDialog('name-dialog', (dlg, finish) => {
    if ($('name-title')) $('name-title').textContent = title;
    const input = $('name-input');
    if (input) { input.value = value || ''; input.focus(); }
    const ok = $('name-ok');
    const cancel = $('name-cancel');
    const submit = () => finish(input && input.value.trim());
    if (ok) ok.onclick = submit;
    if (cancel) cancel.onclick = () => finish('');
    if (input) input.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } };
  });
}

function openAudioGear(which, x, y) {
  const old = document.getElementById('scene-menu');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'scene-menu';
  box.className = 'scene-menu';
  const names = { mic: 'Microphone', desktop: 'Desktop Audio', card: 'Capture card', alert: 'Alerts' };
  const items = [
    ['Properties', () => {
      const sel = $(which === 'mic' ? 'mic-audio' : which === 'desktop' ? 'desktop-audio' : 'card-audio');
      if (sel) { sel.focus(); try { sel.showPicker(); } catch { /* the list is already on the page */ } }
      else toast((names[which] || 'Audio') + ' properties are in Settings, Audio.');
    }],
    ['Filters', () => { try { $('audio-filters').showModal(); } catch { /* already open */ } }],
    ['Advanced Audio Properties', () => {
      const dlg = $('advanced-audio');
      if (!dlg) return;
      dlg.dataset.which = which;
      if ($('advanced-audio-which')) $('advanced-audio-which').textContent = names[which] || which;
      const offset = $(which + '-offset');
      if ($('advanced-offset') && offset) $('advanced-offset').value = offset.value || '0';
      const vol = $(which + '-volume');
      if ($('advanced-mono')) $('advanced-mono').checked = !!(vol && vol.dataset.mono === '1');
      if ($('advanced-monitor')) $('advanced-monitor').value = (vol && vol.dataset.monitor) || ($('mic-monitor') && which === 'mic' ? $('mic-monitor').value : 'off');
      try { dlg.showModal(); } catch { /* already open */ }
    }],
  ];
  items.forEach(([label, fn]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => { box.remove(); fn(); });
    box.appendChild(button);
  });
  document.body.appendChild(box);
  if (window.OffBrandSceneEdit && window.OffBrandSceneEdit.placePopup) window.OffBrandSceneEdit.placePopup(box, x || 80, y || 80);
  else { box.style.left = (x || 80) + 'px'; box.style.top = (y || 80) + 'px'; }
}

function askConfirm(title, text) {
  return askDialog('confirm-dialog', (_dlg, finish) => {
    if ($('confirm-title')) $('confirm-title').textContent = title;
    if ($('confirm-text')) $('confirm-text').textContent = text;
    const yes = $('confirm-yes');
    const no = $('confirm-no');
    if (yes) yes.onclick = () => finish(true);
    if (no) no.onclick = () => finish(false);
  });
}

function sceneMenu(scene, x, y) {
  const old = document.getElementById('scene-menu');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'scene-menu';
  box.className = 'scene-menu';
  const items = [
    ['Rename', () => openSceneForm(scene)],
    ['Remove', () => removeScene(scene)],
    ['Move up', () => moveSceneById(scene.id, -1)],
    ['Move down', () => moveSceneById(scene.id, 1)],
  ];
  items.forEach(([label, fn]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => { box.remove(); fn(); });
    box.appendChild(button);
  });
  document.body.appendChild(box);
  if (window.OffBrandSceneEdit && window.OffBrandSceneEdit.placePopup) window.OffBrandSceneEdit.placePopup(box, x, y);
  else { box.style.left = x + 'px'; box.style.top = y + 'px'; }
}

function moveSceneById(id, dir) {
  const rows = (state.sceneList || []).slice();
  const index = rows.findIndex((row) => row.id === id);
  const next = index + dir;
  if (index < 0 || next < 0 || next >= rows.length) return;
  const [row] = rows.splice(index, 1);
  rows.splice(next, 0, row);
  saveScenes(rows);
  paintScenes();
}

async function removeScene(scene) {
  const rows = state.sceneList || [];
  const target = scene || rows.find((row) => row.id === state.sceneId);
  if (!target) return;
  const ok = await askConfirm('Remove scene', 'Remove "' + target.label + '"? Sources in that scene are removed.');
  if (!ok) return;
  const next = rows.filter((row) => row.id !== target.id);
  saveScenes(next);
  if (state.sceneId === target.id && next[0]) activateScene(next[0]);
  else if (state.sceneId === target.id) {
    state.sceneId = '';
    state.source = '';
    state.previewKey = '';
    if (window.bc && window.bc.stopPreview) window.bc.stopPreview();
    paintScenes();
    paintOverlayDesk();
  } else paintScenes();
}

function openSceneForm(scene) {
  const form = $('scene-form');
  if (!form) return;
  form.hidden = false;
  form.dataset.id = scene ? scene.id : '';
  if ($('scene-name')) $('scene-name').value = scene ? scene.label : 'Scene';
  const kind = $('scene-kind');
  if (kind && kind.parentElement) kind.parentElement.hidden = true;
  const save = $('scene-save');
  if (save) save.textContent = scene ? 'Rename' : 'OK';
  if (save && save.scrollIntoView) save.scrollIntoView({ block: 'nearest' });
  if ($('scene-name')) $('scene-name').focus();
}

function paintEmpty(source) {
  const title = document.querySelector('#empty-preview p');
  const button = $('choose-card');
  const titles = { test: 'Test picture' };
  if (title) title.textContent = titles[source] || 'No signal';
  if (button) button.textContent = 'Choose Display';
  const empty = $('empty-preview');
  if (empty) empty.hidden = false;
}

function showProps(kind) {
  const map = { program: 'card', capture: 'card', face: 'camera', camera: 'camera', screen: 'screen', window: 'window', browser: 'layer', builtin: 'layer', image: 'layer', text: 'layer' };
  const which = map[kind] || 'card';
  document.querySelectorAll('#source-props [data-props]').forEach((el) => { el.hidden = el.dataset.props !== which; });
}

function paintPlatforms(rows) {
  const sel = $('platform-preset');
  if (!sel || sel.dataset.bound) return;
  sel.dataset.bound = '1';
  for (const row of rows || []) {
    const opt = document.createElement('option');
    opt.value = row.id;
    opt.textContent = `${row.label} — ${row.width}x${row.height} ${row.fps}fps, ${row.kbps} kbps, ${row.keyframeSec}s`;
    opt.dataset.kbps = String(row.kbps);
    opt.dataset.max = String(row.maxKbps);
    opt.dataset.note = row.note || '';
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => {
    const opt = sel.selectedOptions && sel.selectedOptions[0];
    const kbps = $('video-kbps');
    if (opt && opt.dataset.kbps && kbps) {
      kbps.value = opt.dataset.kbps;
      kbps.max = opt.dataset.max || '50000';
    }
    const note = $('platform-note');
    if (note) note.textContent = (opt && opt.dataset.note) || 'CBR, high profile, 2 B-frames, AAC 48 kHz at 160 kbps.';
  });
}

function paintSinks(sinks) {
  const box = $('sinks');
  if (!box) return;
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
    b.appendChild(document.createElement('i'));
    const name = document.createElement('span');
    name.textContent = sink.label;
    b.addEventListener('click', () => {
      const on = b.getAttribute('aria-pressed') !== 'true';
      pressed(b, on);
      if (on) state.sinks.add(sink.id); else state.sinks.delete(sink.id);
      if (window.bc && window.bc.outputSet) window.bc.outputSet(sink.id, on).catch(() => {});
    });
    row.append(b, name);
    box.appendChild(row);
  }
}

function paintPlatforms(dest) {
  const box = $('platforms');
  if (!box) return;
  box.textContent = '';
  const note = $('dest-note');
  if (note && dest && dest.uploads) note.textContent = dest.uploads;
  const rows = ((dest && dest.platforms) || []).map((p) => ({
    ...p,
    label: ({ kick: 'Kick', rumble: 'Rumble', tiktok: 'TikTok', twitch: 'Twitch', x: 'X', youtube: 'YouTube' })[p.id] || p.id,
  })).sort((a, b) => a.label.localeCompare(b.label, 'en'));
  for (const p of rows) box.appendChild(blank(`${p.label}: ${p.reason}`));
  if (!rows.length) box.appendChild(blank('Custom RTMP is the direct path. Signing in does not fill in a stream key.'));
}

function paintSession(machine) {
  const el = $('session-text');
  const session = (machine && machine.session) || {};
  const wayland = session.kind === 'wayland' || session.kind === 'wayland-with-xwayland';
  if (el) el.textContent = wayland ? 'Wayland. Screen and Window use the desktop picker.' : 'Screen and Window use this PC’s display.';
  const tech = $('source-note');
  if (tech && session.limitation) tech.textContent = session.limitation;
}

function paintEncoders(report) {
  const box = $('encoders');
  if (!box) return;
  box.textContent = '';
  const lines = [];
  for (const hw of report.hardware || []) {
    const stateWord = hw.usable ? 'opened' : (hw.probed === false ? 'not probed here' : 'did not open');
    lines.push(`${hw.vendor ? hw.vendor + ' ' : ''}${hw.id}: ${stateWord}${hw.advice ? `. ${hw.advice}` : ''}`);
  }
  if (!(report.hardware || []).length) lines.push(report.error || 'No hardware H.264 encoder was probed.');
  box.textContent = lines.join('\n');
  const unused = (report.leftUnused || []).slice().sort((a, b) => a.localeCompare(b));
  if ($('encoder-note')) {
    $('encoder-note').textContent = unused.length
      ? `Installed and left unused, so this send stays one H.264 stream: ${unused.join(', ')}.`
      : 'HEVC and AV1 stay unused so this send stays one H.264 stream.';
  }
}

function setLive(on) {
  state.live = on;
  const go = $('go');
  if (go) {
    go.textContent = on ? 'Stop Streaming' : 'Start Streaming';
    if (on) { if (!state.liveAt) state.liveAt = Date.now(); }
    else state.liveAt = 0;
    go.classList.toggle('end', on);
  }
  const lock = '#scenes button, #capture-devices button, #screen-devices button, #window-devices button, #face-devices button, #capture-mode, #face-mode, #card-audio, #mic-audio, #desktop-audio, #card-volume, #mic-volume, #desktop-volume, #card-mute, #mic-mute, #desktop-mute, #face-cutout, #software, #mute, #preview, #settings-open';
  for (const el of document.querySelectorAll(lock)) el.disabled = on;
  const cut = $('face-cutout');
  if (cut && !on && state.cutout && !state.cutout.available) cut.disabled = true;
}

function statusText(s) {
  if (!s || s.phase === 'idle') return 'Idle. Nothing is encoding.';
  if (s.phase === 'live') {
    if (s.text) return s.text;
    const loss = s.deviceLost ? ' The capture device stopped. Nothing is still encoding.' : '';
    const uploads = s.uploads ? ` ${s.uploads} custom upload${s.uploads === 1 ? '' : 's'}.` : '';
    return `Live.${uploads}${loss}`;
  }
  return s.text || 'Idle. Nothing is encoding.';
}

function paintStats(s) {
  const stats = (s && s.stats) || {};
  const cpu = s && s.cpu;
  const set = (id, text) => { if ($(id)) $(id).textContent = text; };
  if (!s || (s.phase !== 'live' && s.phase !== 'reconnecting')) {
    set('stat-bitrate', '—');
    set('stat-fps', '—');
    set('stat-dropped', '—');
    set('stat-lagged', '—');
    set('stat-cpu', '—');
    set('stat-encoder', '—');
    set('stat-reconnects', s && s.reconnects != null ? String(s.reconnects) : '0');
    paintOutputs(s && s.outputs);
    return;
  }
  if (s.phase === 'reconnecting' && $('status')) $('status').textContent = 'Reconnecting. Capture and the preview stay up.';
  set('stat-bitrate', stats.bitrate || 'not reported yet');
  const measured = stats.fps == null ? null : Number(stats.fps);
  const asked = Number(s.requestedFps);
  set('stat-fps', measured == null
    ? 'not reported yet'
    : (asked > 0 && Math.abs(measured - asked) > asked * 0.15 ? `${measured.toFixed(1)} measured, ${asked} asked` : measured.toFixed(1)));
  set('stat-dropped', stats.dropped == null ? '—' : String(stats.dropped));
  set('stat-lagged', stats.lagged == null ? '—' : String(stats.lagged));
  set('stat-reconnects', s.reconnects == null ? '0' : String(s.reconnects));
  paintOutputs(s.outputs);
  if (!cpu || !cpu.available) set('stat-cpu', 'not sampled');
  else if (cpu.percent == null) set('stat-cpu', 'sampling');
  else set('stat-cpu', `${cpu.percent}% of one core`);
  set('stat-encoder', (s.plan && (s.plan.id || s.plan.label)) || '—');
}

function paintCustoms(rows) {
  if (window.OffBrandCustomOutputs) window.OffBrandCustomOutputs.paint($('custom-outputs'), rows || []);
  const box = $('output-rows');
  if (!box) return;
  const ids = new Set((rows || []).map((row) => row.id));
  for (const el of box.querySelectorAll('.output-row')) {
    if (String(el.dataset.output || '').startsWith('c') && !ids.has(el.dataset.output)) el.remove();
  }
  for (const row of rows || []) {
    let el = box.querySelector(`[data-output="${row.id}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'output-row';
      el.dataset.output = row.id;
      el.innerHTML = '<button type="button" class="switch" data-output-toggle="" aria-label=""><i></i></button><span class="output-name"></span><span class="output-state"></span><span class="output-pill"></span>';
      box.appendChild(el);
    }
  }
  paintOutputRows((rows || []).map((row) => ({
    id: row.id,
    label: row.name,
    enabled: row.enabled,
    state: row.state || 'off',
  })));
}

function bindOutput(el) {
  if (!el || el.dataset.bound) return;
  el.dataset.bound = '1';
  const id = el.getAttribute('data-output');
  const flip = () => {
    const tog = el.querySelector('[data-output-toggle]');
    if (!tog) return;
    const on = tog.getAttribute('aria-pressed') !== 'true';
    tog.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (!window.bc || !window.bc.outputSet) return;
    window.bc.outputSet(id, on).then((res) => {
      if (res && res.ok === false) {
        tog.setAttribute('aria-pressed', on ? 'false' : 'true');
        toast(res.error || 'That output did not change.');
      }
    }).catch(() => {
      tog.setAttribute('aria-pressed', on ? 'false' : 'true');
      toast('That output did not change.');
    });
  };
  const tog = el.querySelector('[data-output-toggle]');
  const act = el.querySelector('[data-output-act]');
  if (tog) tog.addEventListener('click', flip);
  if (act) act.addEventListener('click', flip);
}

function paintOutputRows(rows) {
  for (const rootId of ['output-rows', 'dash-output-rows', 'prog-output-rows']) {
    const box = $(rootId);
    if (!box) continue;
    for (const el of box.querySelectorAll('.output-row')) bindOutput(el);
    for (const row of rows || []) {
      const el = box.querySelector(`[data-output="${row.id}"]`);
      if (!el) continue;
      const state = row.state || 'off';
      const st = el.querySelector('.output-state');
      if (st) { st.textContent = state; st.dataset.state = state; }
      const tog = el.querySelector('[data-output-toggle]');
      if (tog) tog.setAttribute('aria-pressed', row.enabled ? 'true' : 'false');
      const act = el.querySelector('[data-output-act]');
      if (act) act.textContent = (state === 'live' || state === 'connecting' || state === 'reconnecting') ? 'Stop' : 'Start';
    }
  }
}

function paintOutputs(rows) {
  const box = $('output-health');
  if (box) {
    box.textContent = '';
    for (const row of rows || []) {
      const dot = document.createElement('i');
      dot.className = 'health-dot ' + (row.state === 'live' ? 'ok' : (row.state === 'reconnecting' || row.state === 'connecting' ? 'wait' : 'bad'));
      dot.title = `${row.label || row.id}: ${row.state}`;
      box.appendChild(dot);
    }
  }
  paintOutputRows(rows);
}

function paintProgram() {
  const api = state.studioApi;
  const name = $('program-scene');
  if (!name || !api) return;
  const scene = (state.sceneList || []).find((row) => row.id === api.bus.programId);
  name.textContent = scene ? scene.label : 'Program';
}

function showUpdate(info) {
  const btn = $('update-ready');
  if (!btn) return;
  const ready = !!(info && info.ready);
  btn.hidden = !ready;
  if (ready) btn.textContent = 'Update ready — restart';
  if (info && info.blocked && $('status')) $('status').textContent = info.message || 'A send is live. End it before restarting.';
}

function showUsage(sample, plan) {
  const el = $('usage');
  if (!el) return;
  if (!sample) { el.textContent = ''; return; }
  if (!sample.available) {
    el.textContent = 'Resource counters need Linux /proc. This session did not sample CPU.';
    return;
  }
  const cpu = sample.cpuSeconds == null ? 'n/a' : `${sample.cpuSeconds.toFixed(2)} s CPU`;
  const ram = sample.hwmKb == null ? 'n/a' : `${Math.round(sample.hwmKb / 1024)} MB peak`;
  el.textContent = `${plan && plan.label ? plan.label + ' ' : ''}${cpu}, ${ram}.`;
}

function fillSelect(sel, options, placeholder) {
  if (!sel) return;
  const current = sel.value;
  sel.textContent = '';
  const blankOpt = document.createElement('option');
  blankOpt.value = '';
  blankOpt.textContent = placeholder;
  sel.appendChild(blankOpt);
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    if (opt.disabled) o.disabled = true;
    if (opt.value === current) o.selected = true;
    sel.appendChild(o);
  }
}

function selectableModes(dev) {
  const rows = ((dev && dev.modes) || []).filter((m) => m.selectable !== false);
  const api = globalThis.OffBrandPreview;
  return api && api.studioModes ? api.studioModes(rows) : rows;
}

function paintFaceModes() {
  const devices = state.captureDevices || [];
  const dev = devices.find((d) => d.path === state.faceDevice) || null;
  const modes = selectableModes(dev);
  const optionLabel = (mode) => (globalThis.OffBrandPreview && globalThis.OffBrandPreview.pictureLabel && globalThis.OffBrandPreview.pictureLabel(mode)) || mode.label;
  fillSelect($('face-mode'), modes.map((m) => ({ value: m.id, label: optionLabel(m) })), dev ? '720p or 1080p' : 'No face camera');
  const sel = $('face-mode');
  const suggested = modes.find((m) => m.suggested);
  if (sel && !sel.value && suggested) sel.value = suggested.id;
  const chosen = (dev && sel && (dev.modes || []).find((m) => m.id === sel.value)) || suggested;
  const badge = dev && document.querySelector(`#face-devices button[data-path="${CSS.escape(dev.path)}"] .dev-badge`);
  if (badge && chosen && globalThis.OffBrandPreview && globalThis.OffBrandPreview.pictureLabel) {
    badge.textContent = ['Camera', globalThis.OffBrandPreview.pictureLabel(chosen)].filter(Boolean).join(' · ');
  }
  const note = $('cutout-note');
  const info = state.cutout || {};
  if (!note) return;
  const measured = info.lastMs != null ? ` One 256x144 pass on this computer took ${info.lastMs} ms.` : '';
  note.textContent = info.available
    ? `Optional. Only the face camera is cut out.${measured}`
    : 'Face cutout is off. The capture card can still be sent.';
}

function paintModes() {
  const devices = state.captureDevices || [];
  const dev = devices.find((d) => d.path === state.videoDevice) || null;
  const modes = selectableModes(dev);
  const optionLabel = (mode) => (globalThis.OffBrandPreview && globalThis.OffBrandPreview.pictureLabel && globalThis.OffBrandPreview.pictureLabel(mode)) || mode.label;
  fillSelect($('capture-mode'), modes.map((m) => ({ value: m.id, label: optionLabel(m) })), dev ? '720p or 1080p' : 'Select the capture card');
  const suggested = modes.find((m) => m.suggested);
  const sel = $('capture-mode');
  if (sel && !sel.value && suggested) sel.value = suggested.id;
  const chosenEarly = (dev && sel && (dev.modes || []).find((m) => m.id === sel.value)) || suggested;
  const badge = dev && document.querySelector(`#capture-devices button[data-path="${CSS.escape(dev.path)}"] .dev-badge`);
  if (badge && chosenEarly && globalThis.OffBrandPreview && globalThis.OffBrandPreview.pictureLabel) {
    badge.textContent = ['Capture card', globalThis.OffBrandPreview.pictureLabel(chosenEarly)].filter(Boolean).join(' · ');
  }
  const note = $('capture-note');
  if (!note) return;
  const statusOf = (globalThis.OffBrandPreview && globalThis.OffBrandPreview.captureStatus) || ((name, mode) => (mode ? `${name} connected` : 'Choose a capture card.'));
  const chosen = (dev && sel && (dev.modes || []).find((m) => m.id === sel.value)) || suggested;
  if (!dev) note.textContent = 'Choose a capture card.';
  else if (dev.selectable === false) note.textContent = dev.skipReason || 'This device has no 720p or 1080p mode at 30 or 60 fps.';
  else if (chosen) note.textContent = statusOf(deviceName(dev), chosen);
  else note.textContent = 'Choose a listed picture size.';
  const tech = $('tech-note');
  if (tech) tech.textContent = dev && (dev.suggestion || dev.probeError || dev.skipReason) || '';
  if (state.source === 'capture' && dev && sel && sel.value) ensureCapturePreview();
}

const receivedMarks = [];
const paintedMarks = [];
let framesPainted = 0;
let lastOverlay = null;
let painting = false;

function fpsOf(marks) {
  const now = Date.now();
  while (marks.length && marks[0] < now - 1000) marks.shift();
  return marks.length;
}

function paintRate(frame) {
  const line = `${fpsOf(paintedMarks)} fps`;
  const el = $('preview-rate');
  if (el) el.textContent = line;
  const badge = document.querySelector('#capture-devices button[aria-checked="true"] .dev-badge');
  if (badge && frame && frame.askedFps) {
    const asked = Math.round(Number(frame.askedFps));
    const got = Math.round(Number(frame.receivedFps) || fpsOf(receivedMarks));
    badge.textContent = Math.abs(asked - got) > 5 ? `Capture card · set ${asked} fps, receiving ${got} fps` : badge.textContent;
  }
  return line;
}

async function setWidget(id, on) {
  const button = document.querySelector(`[data-widget="${id}"]`);
  if (button) button.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (!window.bc || !window.bc.overlayState || !window.bc.overlaySave || !window.OffBrandWidgets) return;
  const info = await window.bc.overlayState();
  if (!info || info.error) return;
  const item = (info.catalog || []).find((row) => row.id === id) || { id, name: id, url: '' };
  const sceneId = state.sceneId || '';
  if (!sceneId) { toast('Add a scene first.'); return; }
  const scenes = info.scenes || {};
  scenes[sceneId] = window.OffBrandWidgets.toggleWidget(scenes[sceneId] || [], {
    ...item,
    layout: info.layout,
    scene: info.scene,
  }, on);
  await window.bc.overlaySave({ scene: sceneId, scenes });
  if (window.OffBrandSceneEdit && window.OffBrandSceneEdit.install) paintOverlayDesk();
}

function bindWidgetVoice() {
  // Speech recognition uploads the microphone as a chunked body. On Wayland that
  // stream fails, onend used to call start() immediately, and Chromium logged
  // OnSizeReceived Error -2 several times a second. It is not started.
}

function showScreenProblem(detail) {
  const box = $('screen-error');
  if (!box) return;
  box.hidden = false;
  if ($('screen-error-detail')) $('screen-error-detail').textContent = detail || 'The desktop portal did not answer.';
  const empty = $('empty-preview');
  if (empty) empty.hidden = true;
}

function hideScreenProblem() {
  const box = $('screen-error');
  if (box) box.hidden = true;
}

let previewClock = null;
function previewClockOf() {
  if (previewClock || !globalThis.OffBrandPreview || !globalThis.OffBrandPreview.createPreviewClock) return previewClock;
  previewClock = globalThis.OffBrandPreview.createPreviewClock({
    intervalMs: 33,
    paint: (frame) => drawPreviewFrame(Object.assign({}, frame, { fromClock: true, sample: false })),
  });
  return previewClock;
}

function showCameraBusy() {
  const box = $('camera-error');
  if (box) box.hidden = false;
  const empty = $('empty-preview');
  if (empty) empty.hidden = true;
  if ($('status')) $('status').textContent = 'Camera is in use by another app (e.g. OBS). Close it there, then click Retry.';
}

function hideCameraBusy() {
  const box = $('camera-error');
  if (box) box.hidden = true;
}

async function drawPreviewFrame(frame) {
  if (frame && frame.program && frame.jpeg && !frame.fromClock) {
    state.feedFrames = { program: frame };
  } else if (frame && frame.source && frame.jpeg && !frame.fromClock) {
    state.feedFrames = state.feedFrames || {};
    delete state.feedFrames.program;
    state.feedFrames[frame.source] = frame;
  }
  if (frame && !frame.error && !frame.fromClock) {
    const clock = previewClockOf();
    if (clock) { clock.push(frame); return { drawn: true, queued: true }; }
  }
  const canvas = $('frame');
  state.feedFrames = state.feedFrames || {};
  if (frame && frame.error && frame.source) delete state.feedFrames[frame.source];
  if (frame && frame.source && frame.jpeg) state.feedFrames[frame.source] = frame;
  if (frame && frame.error) {
    if (frame.source === 'camera' && /in use by another app|Device or resource busy/i.test(frame.error)) {
      showCameraBusy();
      const other = state.feedFrames.screen || state.feedFrames.window || state.feedFrames.capture;
      if (other) return drawPreviewFrame(Object.assign({}, other, { fromClock: true }));
      return { drawn: false };
    }
    const other = state.feedFrames.screen || state.feedFrames.window || state.feedFrames.capture || state.feedFrames.camera;
    if (other && other !== frame) return drawPreviewFrame(other);
    state.previewKey = '';
    const denied = /permission|denied|timed out|cancelled/i.test(frame.error);
    const extra = state.source === 'window' && denied ? ' Game capture uses the full screen. Crop it to the window on the preview.' : '';
    toast(frame.error + extra);
    if (state.source === 'screen' || state.source === 'window') showScreenProblem(frame.error);
    if ($('status')) $('status').textContent = frame.error === 'Cancelled' ? 'Cancelled. Broadcast is still usable.' : 'The preview did not open.';
    if ($('capture-note')) $('capture-note').textContent = 'The preview did not open.';
    if ($('pick-cancel')) $('pick-cancel').hidden = true;
    return { drawn: false };
  }
  hideScreenProblem();
  if (frame && frame.source === 'camera' && frame.jpeg) hideCameraBusy();
  if ($('pick-cancel')) $('pick-cancel').hidden = true;
  const api = globalThis.OffBrandPreview;
  if (!api || !canvas) return { drawn: false };
  if (painting) return { drawn: false, reason: 'dropped' };
  painting = true;
  receivedMarks.push(Date.now());
  if (frame && frame.overlayBase64) lastOverlay = frame;
  const sceneApi = window.OffBrandSceneEdit;
  const stored = state.feedFrames || {};
  const face = sceneApi && sceneApi.faceBox ? sceneApi.faceBox() : null;
  const hasProgram = !!(stored.program || stored.screen || stored.window || stored.capture);
  const cameraFeed = stored.camera && stored.camera.jpeg ? stored.camera : null;
  const placed = (globalThis.OffBrandPreview && globalThis.OffBrandPreview.placeCameraPreview)
    ? globalThis.OffBrandPreview.placeCameraPreview({ hasProgram, face, camera: !!cameraFeed })
    : { blank: false, background: hasProgram ? 'program' : 'camera', pip: false };
  const baseName = stored.program ? 'program' : stored.screen ? 'screen' : stored.window ? 'window' : stored.capture ? 'capture' : '';
  const base = placed.blank ? {} : (baseName ? stored[baseName] : (cameraFeed || frame || {}));
  const merged = Object.assign({}, base, lastOverlay && !base.overlayBase64 ? { overlayBase64: lastOverlay.overlayBase64, overlayWidth: lastOverlay.overlayWidth, overlayHeight: lastOverlay.overlayHeight } : {}, {
    blank: placed.blank,
    programBox: placed.blank ? null : (sceneApi && sceneApi.programBox ? sceneApi.programBox() : null),
    faceBox: placed.pip || placed.blank ? face : null,
    cameraJpeg: (placed.pip || placed.blank) && cameraFeed ? cameraFeed.jpeg : null,
    sample: false,
  });
  const drawn = await api.applyPreviewFrame(merged, { canvas });
  if (drawn && drawn.drawn) {
    const empty = $('empty-preview');
    if (empty) empty.hidden = true;
    paintedMarks.push(Date.now());
    framesPainted += 1;
    const label = frame && frame.source === 'screen' ? 'Screen preview.' : frame && frame.source === 'window' ? 'Window preview.' : frame && frame.source === 'camera' ? 'Camera preview.' : 'Capture card preview.';
    if ($('status')) $('status').textContent = label;
  }
  paintRate(frame);
  const reportNow = Date.now();
  if (window.bc && window.bc.previewReport && reportNow - (drawPreviewFrame.reportAt || 0) > 5000) {
    drawPreviewFrame.reportAt = reportNow;
    const pixels = api.sampleCanvas ? api.sampleCanvas(canvas) : {};
    window.bc.previewReport({
      view: 'broadcast',
      source: state.source,
      framesPainted,
      receivingFps: fpsOf(receivedMarks),
      paintedFps: fpsOf(paintedMarks),
      nonBlackPixelPercent: drawn && drawn.nonBlackPixelPercent != null ? drawn.nonBlackPixelPercent : pixels.nonBlackPixelPercent,
      averageLuma: drawn && drawn.averageLuma != null ? drawn.averageLuma : pixels.averageLuma,
    });
  }
  painting = false;
  return drawn || { drawn: false };
}

function stageKey(opts) {
  if (!opts) return '';
  if (opts.source === 'test') return 'test';
  if (opts.source === 'screen' || opts.source === 'window') return opts.desktop && opts.desktop.id ? `desk|${opts.desktop.id}` : '';
  if (opts.source === 'camera') return opts.faceDevice && opts.faceModeId ? `camera|${opts.faceDevice}|${opts.faceModeId}` : '';
  return opts.videoDevice && opts.modeId ? `capture|${opts.videoDevice}|${opts.modeId}` : '';
}

function ensureStagePreview() {
  if (!window.bc || !window.bc.watchPreview || state.live) return;
  const opts = currentOpts();
  if (opts.source !== 'screen' && opts.source !== 'window' && opts.source !== 'camera' && opts.source !== 'capture' && opts.source !== 'test') return;
  if ((opts.source === 'screen' || opts.source === 'window') && state.desktopReplace) {
    opts.replace = true;
    state.desktopReplace = false;
  }
  if (opts.source === 'capture') {
    const dev = chosenDevice(opts.videoDevice);
    if (!dev || dev.role !== 'capture-card') {
      state.previewKey = '';
      const title = document.querySelector('#empty-preview p');
      if (title) title.textContent = 'No signal';
      if ($('choose-card')) $('choose-card').textContent = 'Choose Display';
      const empty = $('empty-preview');
      if (empty) empty.hidden = false;
      if (window.bc.stopPreview) window.bc.stopPreview();
      return;
    }
  }
  const key = stageKey(opts);
  if (key && state.previewKey !== key) {
    state.previewKey = key;
    window.bc.watchPreview(opts).catch((e) => {
      if (state.previewKey === key) state.previewKey = '';
      toast(e && e.message ? e.message : 'Preview did not start.');
    });
  }
}

function ensureCapturePreview() { ensureStagePreview(); }

function stopCapturePreview() {
  if (!state.previewKey && !window.bc) return;
  state.previewKey = '';
  if (window.bc && window.bc.stopPreview) window.bc.stopPreview();
}

let previewToken = 0;
async function refreshPreview() {
  if (!window.bc || state.live) return;
  const opts = currentOpts();
  if (opts.source === 'screen' || opts.source === 'window' || opts.source === 'camera' || opts.source === 'capture' || opts.source === 'test') {
    ensureStagePreview();
    return;
  }
}

function paintSummary(machine) {
  const el = $('device-summary');
  if (!el) return;
  const devices = (machine && machine.captureDevices) || [];
  const skipped = devices.filter((d) => !d.selectable);
  const ready = devices.filter((d) => d.selectable);
  const notes = (machine && machine.videoNotes) || [];
  const audioNotes = (machine && machine.audioNotes) || [];
  el.textContent = [
    ready.length ? `${ready.length} capture node${ready.length === 1 ? '' : 's'} can be selected.` : 'No selectable capture node.',
    skipped.length ? `${skipped.length} node${skipped.length === 1 ? '' : 's'} skipped: ${skipped.map((d) => `${d.path} (${d.skipReason || 'no reason'})`).join('; ')}.` : '',
    notes.join(' '),
    audioNotes.join(' '),
  ].filter(Boolean).join(' ');
}

function cardChoices() {
  return (state.captureDevices || []).filter((d) => d.role === 'capture-card' && d.selectable !== false && !d.hidden && !d.metadata);
}

function applyCardAudio() {
  const dev = (state.captureDevices || []).find((d) => d.path === state.videoDevice);
  const sel = $('card-audio');
  if (dev && dev.cardAudioId && sel) sel.value = dev.cardAudioId;
}

function chosenDevice(path) {
  return (state.captureDevices || []).find((d) => d.path === path) || null;
}

function paintRoleChoice() {
  const row = $('role-pick');
  const dev = chosenDevice(state.videoDevice) || chosenDevice(state.faceDevice);
  if (!row) return;
  row.hidden = !dev || dev.role !== 'video' || !!dev.disconnected;
}

function paintPresence() {
  const card = chosenDevice(state.videoDevice);
  const cam = chosenDevice(state.faceDevice);
  const cardPill = $('capture-presence');
  const camPill = $('camera-presence');
  if (cardPill) {
    cardPill.hidden = !(card && card.disconnected);
    cardPill.textContent = card && card.disconnected ? 'Disconnected' : '';
  }
  if (camPill) {
    camPill.hidden = !(cam && cam.disconnected);
    camPill.textContent = cam && cam.disconnected ? 'Disconnected' : '';
  }
}

function paintCaptureList() {
  const cards = (state.captureDevices || []).filter((d) => d.role === 'capture-card' && !d.hidden && !d.metadata && (d.selectable || d.disconnected));
  fillDeviceSelect($('capture-select'), cards, state.videoDevice, 'Choose a capture card');
  const sel = $('capture-select');
  if (sel && !cards.length && sel.options[0]) sel.options[0].textContent = 'No capture card connected';
  if (sel && !sel.dataset.bound) {
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      const dev = chosenDevice(sel.value);
      if (dev && dev.disconnected) toast(`${deviceName(dev)} is disconnected. It will be selected again when it is plugged in.`);
      state.videoDevice = sel.value;
      const picked = chosenDevice(state.videoDevice);
      if (picked && picked.stableId) rememberNow({ cardId: picked.stableId });
      if (picked && picked.role === 'video') paintRoleChoice();
      applyCardAudio();
      paintModes();
      paintPresence();
      paintCaptureList();
    });
  }
  paintPresence();
  paintRoleChoice();
}

function paintCapture(machine) {
  state.captureDevices = (machine && machine.captureDevices) || [];
  if (machine && machine.deviceMemory) state.memory = Object.assign({}, state.memory, machine.deviceMemory);
  applyTip();
  restoreRemembered();
  const cards = state.captureDevices.filter((d) => d.selectable && !d.hidden && d.role === 'capture-card');
  if (!state.videoDevice && !state.memory.cardId && cards.length === 1) {
    state.videoDevice = cards[0].path;
    if (cards[0].stableId) rememberNow({ cardId: cards[0].stableId });
  }
  const skel = $('device-skeleton');
  if (skel) skel.hidden = true;
  const audio = (machine && machine.audioDevices) || [];
  const usable = audio.filter((d) => d.selectable && !d.monitor);
  usable.sort((a, b) => Number(!!a.builtIn) - Number(!!b.builtIn) || a.label.localeCompare(b.label, 'en'));
  const monitors = audio.filter((d) => d.monitor);
  paintCaptureList();
  const audioOptions = (rows, placeholder) => rows.map((d) => ({ value: d.id, label: d.label }));
  fillSelect($('card-audio'), audioOptions(usable), 'No capture-card audio');
  fillSelect($('settings-card-audio'), audioOptions(usable), 'No capture-card audio');
  const cardId = ((state.captureDevices || []).find((d) => d.path === state.videoDevice) || {}).cardAudioId;
  const micOptions = audioOptions(usable.filter((d) => d.id !== cardId));
  fillSelect($('mic-audio'), micOptions, 'No microphone');
  fillSelect($('settings-mic-audio'), micOptions, 'No microphone');
  const deskOptions = audioOptions(monitors);
  fillSelect($('desktop-audio'), deskOptions, 'No desktop audio');
  fillSelect($('settings-desktop-audio'), deskOptions, 'No desktop audio');
  applyCardAudio();
  applyMixMemory();
  const mic = $('mic-audio');
  if (mic && state.memory.micId && [...mic.options].some((o) => o.value === state.memory.micId)) mic.value = state.memory.micId;
  else if (mic && !mic.value) {
    const preferred = usable.find((d) => !d.builtIn) || usable[0];
    if (preferred) mic.value = preferred.id;
  }
  if (mic && !mic.dataset.bound) {
    mic.dataset.bound = '1';
    mic.addEventListener('change', () => {
      rememberNow({ micId: mic.value });
      const twin = $('settings-mic-audio');
      if (twin) twin.value = mic.value;
    });
  }
  const desk = $('desktop-audio');
  if (desk && state.memory.desktopId && [...desk.options].some((o) => o.value === state.memory.desktopId)) desk.value = state.memory.desktopId;
  else if (desk && monitors[0]) desk.value = monitors[0].id;
  if (desk && desk.value) rememberNow({ desktopId: desk.value });
  if (mic && mic.value && mic.value !== state.memory.micId) rememberNow({ micId: mic.value });
  if (desk && !desk.dataset.bound) {
    desk.dataset.bound = '1';
    desk.addEventListener('change', () => {
      rememberNow({ desktopId: desk.value });
      const twin = $('settings-desktop-audio');
      if (twin) twin.value = desk.value;
    });
  }
  for (const [from, to] of [['settings-desktop-audio', 'desktop-audio'], ['settings-mic-audio', 'mic-audio'], ['settings-card-audio', 'card-audio']]) {
    const el = $(from);
    const twin = $(to);
    if (el && twin) el.value = twin.value;
    if (el && !el.dataset.bound) {
      el.dataset.bound = '1';
      el.addEventListener('change', () => {
        if (twin) twin.value = el.value;
        twin && twin.dispatchEvent(new Event('change'));
      });
    }
  }
  const rate = $('audio-rate');
  const channels = $('audio-channels');
  if (rate && state.memory.sampleRate) rate.value = String(state.memory.sampleRate);
  if (channels && state.memory.channels) channels.value = String(state.memory.channels);
  if (rate && !rate.dataset.bound) {
    rate.dataset.bound = '1';
    rate.addEventListener('change', () => rememberNow({ sampleRate: Number(rate.value) }));
  }
  if (channels && !channels.dataset.bound) {
    channels.dataset.bound = '1';
    channels.addEventListener('change', () => rememberNow({ channels: Number(channels.value) }));
  }
  const role = $('role-select');
  if (role && !role.dataset.bound) {
    role.dataset.bound = '1';
    role.addEventListener('change', () => {
      const dev = chosenDevice(state.videoDevice) || chosenDevice(state.faceDevice);
      if (!dev || !dev.stableId || !role.value) return;
      dev.role = role.value;
      rememberNow({
        stableId: dev.stableId,
        role: role.value,
        cardId: role.value === 'capture-card' ? dev.stableId : state.memory.cardId,
        cameraId: role.value === 'camera' ? dev.stableId : state.memory.cameraId,
      });
      paintCaptureList();
      paintFaceList();
      paintModes();
    });
  }
  paintModes();
  paintFaceModes();
  paintSummary(machine);
  if ($('device-report')) $('device-report').textContent = state.diagnostics || '';
}

function paintDesktopList(boxId, rows, selectedId, onPick) {
  const box = $(boxId);
  if (!box) return;
  box.textContent = '';
  if (!rows.length) {
    box.appendChild(blank(boxId === 'window-devices' ? 'No window is listed yet. Open the Window scene to ask the desktop.' : 'No screen is listed yet. Open the Screen scene to ask the desktop.'));
    return;
  }
  for (const row of rows) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = row.name || row.id;
    b.setAttribute('aria-pressed', row.id === selectedId ? 'true' : 'false');
    b.addEventListener('click', () => { if (!state.live) onPick(row); });
    box.appendChild(b);
  }
}

function paintDesktopLists() {
  const selected = state.desktop && state.desktop.id;
  paintDesktopList('screen-devices', state.screens, state.source === 'screen' ? selected : '', (row) => {
    state.source = 'screen';
    state.desktop = row;
    paintScenes();
    paintDesktopLists();
    refreshPreview();
  });
  paintDesktopList('window-devices', state.windows, state.source === 'window' ? selected : '', (row) => {
    state.source = 'window';
    state.desktop = row;
    paintScenes();
    paintDesktopLists();
    refreshPreview();
  });
}

let desktopStream = null;
let desktopVideo = null;
let desktopPaint = 0;
function stopDesktopStream() {
  desktopPaint += 1;
  if (desktopStream) {
    for (const track of desktopStream.getTracks()) { try { track.stop(); } catch { /* already stopped */ } }
  }
  desktopStream = null;
  if (desktopVideo) {
    try { desktopVideo.pause(); } catch { /* already paused */ }
    desktopVideo.srcObject = null;
  }
  desktopVideo = null;
}
function paintDesktopVideo(token) {
  if (token !== desktopPaint || !desktopVideo) return;
  const canvas = $('frame');
  const video = desktopVideo;
  if (document.hidden) {
    const track = desktopStream && desktopStream.getVideoTracks()[0];
    if (track) track.enabled = false;
  } else if (canvas && video.readyState >= 2 && window.OffBrandPreview && window.OffBrandPreview.presentFrame) {
    const track = desktopStream && desktopStream.getVideoTracks()[0];
    if (track) track.enabled = true;
    window.OffBrandPreview.presentFrame(canvas, video.videoWidth || 960, video.videoHeight || 540, (ctx) => {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    });
    const empty = $('empty-preview');
    if (empty) empty.hidden = true;
  }
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => paintDesktopVideo(token));
  else setTimeout(() => paintDesktopVideo(token), 33);
}
async function openPageDesktop(kind) {
  if (desktopStream) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    ensureStagePreview();
    return;
  }
  const token = ++desktopPaint;
  try {
    if (window.bc && window.bc.watchPreview) await window.bc.watchPreview(Object.assign({}, currentOpts(), { source: kind, page: true, replace: false }));
    if (desktopStream) return;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: {
        displaySurface: kind === 'screen' ? 'monitor' : 'window',
        frameRate: { ideal: 60, max: 60 },
      },
    });
    if (token !== desktopPaint) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    desktopStream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) track.onended = () => {
      if (desktopStream === stream) stopDesktopStream();
      if ($('status')) $('status').textContent = 'Screen capture stopped. Add it again to choose a screen.';
    };
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    desktopVideo = video;
    await video.play();
    paintDesktopVideo(token);
    if ($('pick-cancel')) $('pick-cancel').hidden = true;
    if ($('status')) $('status').textContent = kind === 'window' ? 'Window preview.' : 'Screen preview.';
  } catch (e) {
    if ($('pick-cancel')) $('pick-cancel').hidden = true;
    const message = e && e.name === 'NotAllowedError' ? 'Cancelled. Broadcast is still usable.' : (e && e.message ? e.message : 'The screen picker did not open.');
    if ($('status')) $('status').textContent = message;
    toast(message);
  }
}
function beginDesktopPick(kind) {
  state.source = kind === 'screen' ? 'screen' : 'window';
  state.desktop = {
    id: `${state.source}:picker`,
    name: state.source === 'screen' ? 'Screen' : 'Window',
    kind: state.source,
    backend: 'portal',
    picker: true,
  };
  state.previewKey = '';
  state.desktopReplace = true;
  if ($('pick-cancel')) $('pick-cancel').hidden = false;
  if ($('status')) $('status').textContent = state.source === 'window'
    ? 'Choose a window in the desktop dialog. Cancel leaves Broadcast usable.'
    : 'Choose a screen in the desktop dialog. Cancel leaves Broadcast usable.';
  paintScenes();
  if (window.bc && window.bc.pageDesktop) openPageDesktop(state.source);
  else ensureStagePreview();
}

async function loadDesktop(kind) {
  if (kind === 'window') {
    beginDesktopPick('window');
    return;
  }
  if (!window.bc || !window.bc.listDesktop) return;
  if ($('status')) $('status').textContent = 'Asking the desktop for screens…';
  if ($('pick-cancel')) $('pick-cancel').hidden = false;
  let timer = 0;
  try {
    const listed = await Promise.race([
      window.bc.listDesktop(kind),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out')), 8000); }),
    ]);
    clearTimeout(timer);
    if (listed && listed.error && $('status')) $('status').textContent = listed.error;
    const rows = (listed && listed.sources) || [];
    if (kind === 'window') state.windows = rows;
    else state.screens = rows;
    if (!state.desktop || state.desktop.kind !== kind) state.desktop = rows[0] || null;
    paintDesktopLists();
    refreshPreview();
  } catch (e) {
    const message = e && e.message ? e.message : 'The desktop list failed.';
    if ($('status')) $('status').textContent = `${message} Broadcast is still usable.`;
    toast(message);
  } finally {
    clearTimeout(timer);
    if ($('pick-cancel')) $('pick-cancel').hidden = true;
  }
}

function paintFaceList() {
  const cams = visibleDevices('camera').filter((d) => d.role === 'camera' || d.role === 'video' || (d.disconnected && d.role !== 'capture-card'));
  fillDeviceSelect($('camera-select'), cams, state.faceDevice, 'No camera');
  const sel = $('camera-select');
  if (sel && !sel.dataset.bound) {
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      const dev = chosenDevice(sel.value);
      if (dev && dev.disconnected) toast(`${deviceName(dev)} is disconnected. It will be selected again when it is plugged in.`);
      state.faceDevice = sel.value;
      const picked = chosenDevice(state.faceDevice);
      if (picked && picked.stableId) rememberNow({ cameraId: picked.stableId });
      paintFaceList();
      paintFaceModes();
      paintPresence();
      if (state.source === 'camera') refreshPreview();
    });
  }
  paintPresence();
}

function paintLevels(levels) {
  for (const key of ['card', 'desktop', 'mic']) {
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
    bar.style.width = '100%';
    bar.style.height = pct + '%';
    text.textContent = `RMS ${Number(db).toFixed(1)} dB from this encode.`;
  }
}

function micFilterOpts() {
  const monitor = $('mic-monitor') ? $('mic-monitor').value : 'off';
  return {
    rnnoise: $('mic-rnnoise') ? $('mic-rnnoise').getAttribute('aria-pressed') === 'true' : false,
    gate: $('mic-gate') ? $('mic-gate').getAttribute('aria-pressed') === 'true' : false,
    compressor: $('mic-comp') ? $('mic-comp').getAttribute('aria-pressed') === 'true' : false,
    monitor,
    playback: monitor === 'off' ? '' : 'default',
    mono: $('mic-volume') && $('mic-volume').dataset.mono === '1',
  };
}

function stripFilters(which) {
  const vol = $(which + '-volume');
  const monitor = (vol && vol.dataset.monitor) || 'off';
  return {
    monitor,
    playback: monitor === 'off' ? '' : 'default',
    mono: !!(vol && vol.dataset.mono === '1'),
  };
}

function currentOpts() {
  const num = (id, fallback) => {
    const el = $(id);
    if (!el || el.value === '') return fallback;
    const n = Number(el.value);
    return Number.isInteger(n) ? n : fallback;
  };
  const program = state.studioApi && state.studioApi.bus.studio
    ? (state.sceneList || []).find((row) => row.id === state.studioApi.bus.programId)
    : null;
  return {
    source: program ? (program.source || 'capture') : (selectedSource() || 'capture'),
    sceneId: program ? program.id : (state.sceneId || ''),
    sinks: ['antislave', 'kick', 'rumble', 'twitch', 'x', 'youtube'],
    muted: $('mute') ? $('mute').getAttribute('aria-pressed') === 'true' : false,
    allowSoftware: $('software') ? $('software').getAttribute('aria-pressed') === 'true' : false,
    rtmpUrl: $('rtmp-url') ? $('rtmp-url').value : '',
    rtmpKey: $('rtmp-key') ? $('rtmp-key').value : '',
    rtmpUrl2: $('rtmp-url-2') ? $('rtmp-url-2').value : '',
    rtmpKey2: $('rtmp-key-2') ? $('rtmp-key-2').value : '',
    videoKbps: num('video-kbps', ''),
    videoDevice: state.videoDevice,
    modeId: $('capture-mode') ? $('capture-mode').value : '',
    cardAudio: $('card-audio') ? $('card-audio').value : '',
    desktopAudio: $('desktop-audio') ? $('desktop-audio').value : '',
    micAudio: $('mic-audio') ? $('mic-audio').value : '',
    cardVolume: num('card-volume', 100),
    desktopVolume: num('desktop-volume', 100),
    micVolume: num('mic-volume', 100),
    cardOffsetMs: num('card-offset', 0),
    desktopOffsetMs: num('desktop-offset', 0),
    micOffsetMs: num('mic-offset', 0),
    audioRate: $('audio-rate') ? Number($('audio-rate').value) : 48000,
    audioChannels: $('audio-channels') ? Number($('audio-channels').value) : 2,
    platform: $('platform-preset') ? $('platform-preset').value : '',
    micFilters: micFilterOpts(),
    cardFilters: stripFilters('card'),
    desktopFilters: stripFilters('desktop'),
    cardMuted: $('card-mute') ? $('card-mute').getAttribute('aria-pressed') === 'true' : false,
    desktopMuted: $('desktop-mute') ? $('desktop-mute').getAttribute('aria-pressed') === 'true' : false,
    micMuted: $('mic-mute') ? $('mic-mute').getAttribute('aria-pressed') === 'true' : false,
    faceDevice: state.faceDevice,
    faceModeId: $('face-mode') ? $('face-mode').value : '',
    faceCutout: $('face-cutout') ? $('face-cutout').getAttribute('aria-pressed') === 'true' : false,
    desktop: state.desktop,
  };
}

function applyMixMemory() {
  const mem = state.memory || {};
  const setNum = (id, value) => {
    const el = $(id);
    if (!el || value == null) return;
    el.value = String(value);
    const read = $(id + '-read');
    if (read) read.textContent = el.value;
  };
  setNum('card-volume', mem.cardVolume);
  setNum('mic-volume', mem.micVolume);
  setNum('desktop-volume', mem.desktopVolume);
  setNum('card-offset', mem.cardOffsetMs);
  setNum('mic-offset', mem.micOffsetMs);
  setNum('desktop-offset', mem.desktopOffsetMs);
  const setMute = (id, on) => {
    const el = $(id);
    if (el) el.setAttribute('aria-pressed', on ? 'true' : 'false');
  };
  setMute('card-mute', !!mem.cardMuted);
  setMute('mic-mute', !!mem.micMuted);
  setMute('desktop-mute', !!mem.desktopMuted);
  const filters = mem.micFilters || {};
  setMute('mic-rnnoise', !!filters.rnnoise);
  setMute('mic-gate', !!filters.gate);
  setMute('mic-comp', !!filters.compressor);
  if ($('mic-monitor') && filters.monitor) $('mic-monitor').value = filters.monitor;
}

function rememberMix() {
  rememberNow({
    cardVolume: numValue('card-volume', 100),
    micVolume: numValue('mic-volume', 100),
    desktopVolume: numValue('desktop-volume', 100),
    cardOffsetMs: numValue('card-offset', 0),
    micOffsetMs: numValue('mic-offset', 0),
    desktopOffsetMs: numValue('desktop-offset', 0),
    cardMuted: $('card-mute') ? $('card-mute').getAttribute('aria-pressed') === 'true' : false,
    micMuted: $('mic-mute') ? $('mic-mute').getAttribute('aria-pressed') === 'true' : false,
    desktopMuted: $('desktop-mute') ? $('desktop-mute').getAttribute('aria-pressed') === 'true' : false,
    micFilters: micFilterOpts(),
  });
}

function numValue(id, fallback) {
  const el = $(id);
  if (!el || el.value === '') return fallback;
  const n = Number(el.value);
  return Number.isFinite(n) ? n : fallback;
}

function wireSwitch(id) {
  const btn = $(id);
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (state.live) return;
    pressed(btn, btn.getAttribute('aria-pressed') !== 'true');
    if (/^(card|mic|desktop)-mute$/.test(id) || /^mic-(rnnoise|gate|comp)$/.test(id)) rememberMix();
  });
}

function wireVolume(id, readId) {
  const input = $(id);
  const read = $(readId);
  if (!input || !read) return;
  const show = () => { read.textContent = input.value; };
  input.addEventListener('input', show);
  input.addEventListener('change', () => { if (/volume$/.test(id)) rememberMix(); });
  show();
}

async function boot() {
  try { await bootInner(); }
  catch (e) {
    dismissWizard();
    const gap = document.getElementById('broadcast-gap');
    if (gap) gap.textContent = e && e.message ? e.message : 'Broadcast controls did not start.';
  }
}

async function bootInner() {
  window.bc.onStatus((s) => {
    paintLevels(s.levels);
    paintStats(s);
    if (s.phase === 'live' || s.phase === 'reconnecting') {
      stopCapturePreview();
      setLive(true);
      const record = $('record-toggle');
      if (record && s.recording && s.recording.on) {
        record.setAttribute('aria-pressed', 'true');
        record.textContent = 'Stop Recording';
      }
      $('status').textContent = s.phase === 'reconnecting'
        ? 'Reconnecting. Capture and the preview stay up.'
        : statusText(s) + (s.rtmp === 'connected' ? ' RTMP copy connected.' : '');
      return;
    }
    setLive(false);
    const record = $('record-toggle');
    if (record && s.recording && s.recording.on === false) {
      record.setAttribute('aria-pressed', 'false');
      record.textContent = 'Start Recording';
    }
    if (s.deviceLost) $('status').textContent = 'The capture device stopped. The encode has ended and the device is not held open.';
    else if (s.done) {
      const kb = Math.round((s.publisherBytes || 0) / 1024);
      $('status').textContent = `Stopped. One uplink of ${kb} KB.`;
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
    if (payload.jpeg) await drawPreviewFrame({ source: 'test', jpegBase64: payload.jpeg });
    const screen = payload.screen;
    if ($('screen-line')) {
      $('screen-line').textContent = !screen ? '' : screen.ok
        ? `Screen on this machine: one ${screen.encoder} uplink, ${screen.bytes} bytes, ${screen.sinks} identical local sinks.`
        : `Screen on this machine: ${screen.blocker}`;
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.bc.painted();
  });
  const info = await window.bc.load();
  state.report = info.report;
  state.sourceNotes = info.sourceNotes || {};
  state.diagnostics = info.diagnostics || '';
  state.cutout = info.backgroundRemoval || {};
  const gap = $('broadcast-gap');
  if (gap) gap.hidden = true;
  showUpdate(info.update);
  if (window.bc.onUpdate) window.bc.onUpdate((update) => showUpdate(update));
  const updateBtn = $('update-ready');
  if (updateBtn) updateBtn.addEventListener('click', async () => {
    if (state.live) { $('status').textContent = 'A send is live. End it before restarting.'; return; }
    try { await window.bc.applyUpdate(); }
    catch (e) { $('status').textContent = e && e.message ? e.message : 'The update did not restart.'; }
  });
  if (window.bc.onPreviewFrame) window.bc.onPreviewFrame(drawPreviewFrame);
  if (window.bc.onScreenHealth) window.bc.onScreenHealth((info) => {
    const badge = $('screen-badge');
    if (!badge) return;
    if (info && info.badge) {
      badge.hidden = false;
      badge.textContent = info.badge;
    } else badge.hidden = true;
    if (info && info.state === 'failed') showScreenProblem(info.error || 'Screen capture stopped.');
    if (info && info.state === 'live') hideScreenProblem();
  });
  if (window.bc.onOverlayFrame) window.bc.onOverlayFrame(drawOverlayProof);
  if (window.bc.openPreviewPort) window.bc.openPreviewPort();
  bindStudioChrome();
  paintOverlayDesk();
  paintSession(info.machine);
  paintEncoders(info.report);
  paintScenes();
  paintSinks(info.sinks);
  paintOutputRows(info.outputs || []);
  const outputPick = $('output-size');
  if (outputPick && !outputPick.dataset.bound) {
    outputPick.dataset.bound = '1';
    const current = info.output || {};
    outputPick.value = `${current.size || '1280x720'}@${current.fps || 30}`;
    outputPick.addEventListener('change', () => {
      if (window.bc && window.bc.outputSetting) window.bc.outputSetting(outputPick.value).catch(() => {});
    });
  }
  paintCustoms(info.customs || []);
  const addCustom = $('custom-add');
  if (addCustom) addCustom.addEventListener('click', async () => {
    try {
      const res = await window.bc.customAdd({ name: 'Custom', serverUrl: '', streamKey: '', bitrateCap: '', enabled: true });
      if (res && res.ok) paintCustoms(res.customs || []);
      else if ($('status')) $('status').textContent = (res && res.error) || 'Could not add that output.';
    } catch (e) { if ($('status')) $('status').textContent = e.message || 'Could not add that output.'; }
  });
  const customBox = $('custom-outputs');
  if (customBox) customBox.addEventListener('click', async (ev) => {
    const article = ev.target.closest('[data-custom]');
    if (!article) return;
    const id = article.getAttribute('data-custom');
    if (ev.target.closest('[data-custom-save]')) {
      const key = article.querySelector('.custom-key').value;
      const body = {
        id,
        name: article.querySelector('.custom-name').value,
        serverUrl: article.querySelector('.custom-url').value,
        enabled: article.querySelector('[data-output-toggle]').getAttribute('aria-pressed') === 'true',
      };
      const cap = article.querySelector('.custom-cap');
      if (cap) body.bitrateCap = cap.value;
      if (key) body.streamKey = key;
      const res = await window.bc.customUpdate(body);
      if (res && res.ok) paintCustoms(res.customs || []);
      return;
    }
    if (ev.target.closest('[data-custom-remove]')) {
      const res = await window.bc.customRemove(id);
      if (res && res.ok) paintCustoms(res.customs || []);
      return;
    }
    if (ev.target.closest('[data-output-toggle], [data-output-act]')) {
      const tog = article.querySelector('[data-output-toggle]');
      const on = tog.getAttribute('aria-pressed') !== 'true';
      tog.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (window.bc.outputSet) {
        window.bc.outputSet(id, on).then((res) => {
          if (res && res.ok === false) {
            tog.setAttribute('aria-pressed', on ? 'false' : 'true');
            toast(res.error || 'That output did not change.');
          }
        }).catch(() => {
          tog.setAttribute('aria-pressed', on ? 'false' : 'true');
          toast('That output did not change.');
        });
      }
    }
  });
  paintPlatforms(info.platforms);
  paintPlatforms(info.destinations);
  state.screens = (info.machine && info.machine.screens) || [];
  state.windows = (info.machine && info.machine.x11Windows) || [];
  paintCapture(info.machine);
  paintDesktopLists();
  paintFaceList();
  if (window.bc.onDevices) window.bc.onDevices((payload) => {
    const prevPath = state.videoDevice;
    const prevId = state.memory.cardId;
    paintCapture(payload.machine);
    paintFaceList();
    const now = chosenDevice(state.videoDevice);
    if (now && prevId && now.stableId === prevId && now.path !== prevPath && !now.disconnected) {
      toast(`${deviceName(now)} is connected again.`);
      state.previewKey = '';
      ensureCapturePreview();
    }
  });
  openWizard();
  const faceCut = $('face-cutout');
  if (faceCut && !state.cutout.available) faceCut.disabled = true;
  wireSwitch('face-cutout');
  wireSwitch('card-mute');
  wireSwitch('desktop-mute');
  wireSwitch('mic-mute');
  wireSwitch('mute');
  wireSwitch('software');
  wireVolume('card-volume', 'card-volume-read');
  wireVolume('desktop-volume', 'desktop-volume-read');
  wireVolume('mic-volume', 'mic-volume-read');
  const mode = $('capture-mode');
  if (mode) mode.addEventListener('change', paintModes);
  const faceMode = $('face-mode');
  if (faceMode) faceMode.addEventListener('change', () => { if (state.source === 'camera') refreshPreview(); });
  if ($('source-note')) $('source-note').textContent = '';
  if ($('os-line')) $('os-line').textContent = `Packages: ${info.osTargets.map((o) => o.label).join(', ')}. This window is ${info.platform}.`;
  const sw = $('software');
  if (sw && info.hardwareChosen) {
    sw.disabled = true;
    if ($('encoder-note')) $('encoder-note').textContent = `${info.hardwareChosen.label} Software H.264 stays off.`;
  }
  const dialog = $('stream-settings');
  if ($('settings-open') && dialog) $('settings-open').addEventListener('click', () => dialog.showModal());
  if ($('settings-close') && dialog) $('settings-close').addEventListener('click', () => dialog.close());
  if ($('copy-diag')) {
    $('copy-diag').addEventListener('click', async () => {
      const text = ($('device-report') && $('device-report').textContent) || state.diagnostics || '';
      try {
        const copied = window.bc.copyDiagnostics ? await window.bc.copyDiagnostics(text) : null;
        if (!copied || !copied.ok) await navigator.clipboard.writeText(text);
        $('copy-diag').textContent = 'Copied';
      } catch (e) {
        $('copy-diag').textContent = e && e.message ? e.message : 'Copy failed';
      }
    });
  }
    $('go').addEventListener('click', async () => {
    if (state.live) {
      try {
        const stopped = await window.bc.stop();
        if (stopped && stopped.message && $('status')) $('status').textContent = stopped.message;
      } catch (e) {
        if ($('status')) $('status').textContent = e && e.message ? e.message : 'The stream did not stop.';
      }
      return;
    }
    if (!state.sceneId) { toast('Add a scene first.'); return; }
    $('status').textContent = 'Starting the single encoder…';
    try {
      const started = await window.bc.go(currentOpts());
      if (started && started.ok === false) {
        $('status').textContent = started.error || 'Send did not start.';
        return;
      }
      setLive(true);
    } catch (e) {
      $('status').textContent = e && e.message ? e.message : 'Send did not start.';
    }
  });
  const selfTest = $('self-test');
  if (selfTest) selfTest.addEventListener('click', async () => {
    if (state.live) { $('status').textContent = 'End the live send before testing devices.'; return; }
    selfTest.disabled = true;
    $('status').textContent = 'Testing devices…';
    try {
      const report = await window.bc.selfTest();
      if (report && report.error) { $('status').textContent = report.error; return; }
      const video = (report && report.video) || [];
      const bad = video.filter((row) => row.error || row.busy).length;
      const audioNotes = ((report && report.audio) || []).filter((row) => row.flag).map((row) => (
        row.flag === 'no sound detected'
          ? `${row.name}: no sound detected. Play something on the console, then test again.`
          : `${row.name} is clipping/too loud.`
      ));
      $('status').textContent = [bad ? `${bad} video device${bad === 1 ? '' : 's'} need attention.` : 'Device test finished.', ...audioNotes].join(' ');
      if ($('device-report')) $('device-report').textContent = JSON.stringify(report, null, 2);
      const details = document.querySelector('#studio .studio-sources .studio-details');
      if (details) details.open = true;
    } catch (e) {
      $('status').textContent = e && e.message ? e.message : 'Device test failed.';
    } finally {
      selfTest.disabled = false;
    }
  });
  $('preview').addEventListener('click', () => {
    if (state.source === 'capture') { state.previewKey = ''; ensureCapturePreview(); return; }
    previewToken++;
    refreshPreview();
  });
  if (info.previewProbe) runPreviewProbe(info.previewProbe);
}

async function drawOverlayProof(frame) {
  const canvas = $('overlay-preview') || $('frame');
  if (canvas && canvas.id === 'overlay-preview') canvas.classList.add('on');
  const api = globalThis.OffBrandPreview;
  if (!canvas || !frame || !frame.pngBase64) return;
  const raw = atob(frame.pngBase64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  if (api && api.sampleCanvas && window.bc && window.bc.previewReport) {
    const now = Date.now();
    if (now - (drawOverlayProof.sampledAt || 0) >= 1000) {
      drawOverlayProof.sampledAt = now;
      const pixels = api.sampleCanvas(canvas);
      window.bc.previewReport(Object.assign({ view: 'broadcast', framesPainted: 1, receivingFps: 1, paintedFps: 1 }, pixels));
    }
  }
}

const liveScenes = { data: {} };
function paintOverlayDesk() {
  const add = $('source-menu') || $('overlay-add');
  const list = $('overlay-list');
  const settings = $('overlay-settings');
  if (!add || !window.bc || !window.bc.overlayState) return;
  window.bc.overlayState().then((info) => {
    if (!info || info.error) return;
    liveScenes.data = info.scenes || {};
    if (window.OffBrandSceneEdit && window.OffBrandSceneEdit.userSources && info.scenes) {
      let dirty = false;
      for (const id of Object.keys(info.scenes)) {
        const rows = info.scenes[id] || [];
        const kept = window.OffBrandSceneEdit.userSources(rows);
        if (kept.length !== rows.length) { info.scenes[id] = kept; dirty = true; }
      }
      if (dirty) window.bc.overlaySave({ scenes: info.scenes }).catch(() => {});
    }
    const scene = state.sceneId || '';
    const layers = scene ? ((info.scenes && info.scenes[scene]) || []) : [];
    add.textContent = '';
    const types = [
      ['Camera/Video Capture Device', 'capture'],
      ['Screen Capture', 'screen'],
      ['Window Capture', 'window'],
      ['Audio Input', 'audio-in'],
      ['Audio Output', 'audio-out'],
      ['Browser/Widget', 'browser'],
      ['Image', 'image'],
      ['Text', 'text'],
      ['Media', 'media'],
      ['Color', 'color'],
    ];
    types.forEach(([label, id]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', () => addTypedSource(info, scene, label, id));
      add.append(b);
    });
    if (!layers.length) {
      const empty = document.createElement('p');
      empty.className = 'fine';
      empty.textContent = 'No sources yet. Press + to add one.';
      list.appendChild(empty);
    }
    if (settings && !layers.length) settings.textContent = 'No sources yet. The widget switches add Alerts, Chat, and the rest.';
    if (window.OffBrandSceneEdit) {
      window.OffBrandSceneEdit.install({
        canvas: $('frame'),
        editor: $('overlay-editor'),
        list: $('overlay-list'),
        sceneId: () => state.sceneId || '',
        seed: false,
        faceOn: () => false,
        preferId: () => state.pendingLayer || '',
        getLayers: () => {
          const id = state.sceneId || '';
          const rows = (id && liveScenes.data[id]) || [];
          return window.OffBrandSceneEdit && window.OffBrandSceneEdit.userSources ? window.OffBrandSceneEdit.userSources(rows) : rows;
        },
        save: (next) => {
          const id = state.sceneId || '';
          if (!id) return;
          const scenes = liveScenes.data;
          scenes[id] = next;
          window.bc.overlaySave({ scene: id, scenes });
        },
        onSelect: (layer) => {
          if (!layer) { showProps(state.source === 'capture' ? 'program' : state.source); return; }
          showProps(layer.kind === 'program' ? (state.source === 'camera' ? 'face' : state.source === 'screen' || state.source === 'window' ? state.source : 'program') : layer.kind);
          if (layer.kind !== 'program' && layer.kind !== 'face') showLayerSettings(info, state.sceneId || '', layer);
        },
        onOpen: (layer) => {
          if (!layer) return;
          showProps(layer.kind === 'face' ? 'camera' : layer.kind === 'program' ? (state.source === 'camera' ? 'face' : state.source) : layer.kind);
          openSourceProperties();
        },
        onFilters: () => openSourceFilters(),
        onRename: async (layer) => {
          const name = await askName('Rename source', layer.name || '');
          if (!name) return;
          layer.name = name;
          if (layer.kind === 'text') layer.text = name;
          saveSelected(layer);
          paintOverlayDesk();
        },
        onRemove: (layer) => releaseSource(layer),
        onDelete: async () => {
          const ok = await askConfirm('Remove source', 'Remove the selected source?');
          if (!ok) return;
          const api = $('overlay-editor') && $('overlay-editor')._sceneEdit;
          if (api) api.removeSelected();
        },
      });
      if (state.pendingLayer) {
        state.pendingLayer = '';
        openSourceProperties();
      }
    }
    applyWidgetSwitches(info);
    if (!layers.length && list && !list.childElementCount) {
      const empty = document.createElement('p');
      empty.className = 'fine';
      empty.textContent = 'No sources yet. Press + to add one.';
      list.appendChild(empty);
    }
  }).catch(() => {});
}

function applyWidgetSwitches(info) {
  if (!info || !info.hosted) return;
  const boxes = info.layout && info.layout.boxes;
  if (!boxes) return;
  for (const id of Object.keys(boxes)) {
    const button = document.querySelector(`[data-widget="${id}"]`);
    if (button && !button.dataset.user) button.setAttribute('aria-pressed', boxes[id] && boxes[id].on ? 'true' : 'false');
  }
  const sceneId = state.sceneId || '';
  if (!sceneId || applyWidgetSwitches.done || !window.OffBrandWidgets || !window.bc || !window.bc.overlaySave) return;
  let seeded = '';
  try { seeded = localStorage.getItem('ob-widgets-seeded') || ''; } catch { seeded = ''; }
  if (seeded === sceneId) { applyWidgetSwitches.done = true; return; }
  let rows = (info.scenes && info.scenes[sceneId]) || [];
  for (const id of Object.keys(boxes)) {
    if (!(boxes[id] && boxes[id].on)) continue;
    const item = (info.catalog || []).find((row) => row.id === id);
    if (!item || !item.url) continue;
    rows = window.OffBrandWidgets.toggleWidget(rows, { ...item, layout: info.layout, scene: { w: 1920, h: 1080 } }, true);
  }
  const scenes = info.scenes || {};
  scenes[sceneId] = rows;
  info.scenes = scenes;
  window.bc.overlaySave({ scene: sceneId, scenes }).catch(() => {});
  try { localStorage.setItem('ob-widgets-seeded', sceneId); } catch { /* the switches still show the saved state */ }
  applyWidgetSwitches.done = true;
}

function releaseSource(layer) {
  if (!layer) return;
  const kind = layer.kind === 'face' || layer.kind === 'camera' ? 'camera'
    : layer.kind === 'window' ? 'window'
      : (layer.kind === 'screen' || layer.name === 'Game capture') ? 'screen'
        : layer.kind === 'program' ? (state.source === 'window' ? 'window' : state.source === 'screen' ? 'screen' : 'capture')
          : '';
  if (kind === 'screen' || kind === 'window' || layer.name === 'Game capture') stopDesktopStream();
  if (kind && window.bc && window.bc.stopFeed) window.bc.stopFeed(kind);
  if ((kind === 'screen' || kind === 'window') && window.bc && window.bc.cancelPick) window.bc.cancelPick();
  if (kind === 'screen' || kind === 'window' || kind === 'camera' || kind === 'capture') {
    state.previewKey = '';
    if (kind === 'screen' || kind === 'window') state.desktop = null;
  }
}

function addLayer(info, scene, extra) {
  const scenes = info.scenes || {};
  const layers = (scenes[scene] || []).slice();
  const id = extra && extra.id ? extra.id : 'L' + Date.now().toString(36);
  layers.push(Object.assign({ id, userAdded: true, x: 80, y: 40, w: 640, h: 360, scale: 1, opacity: 1, visible: true, volume: 100, muted: false, shutdownWhenHidden: false, css: '', fit: 'fill', crop: { l: 0, t: 0, r: 0, b: 0 } }, extra, { id }));
  scenes[scene] = layers;
  state.pendingLayer = id;
  window.bc.overlaySave({ scene, scenes }).then(() => paintOverlayDesk());
}

async function addTypedSource(info, scene, label, id) {
  scene = state.sceneId || scene || '';
  if (state.live) return;
  if (!scene) { toast('Add a scene first.'); return; }
  const menu = $('source-menu');
  if (menu) menu.hidden = true;
  const fallback = label === 'Text' ? 'Text' : label.split('/')[0];
  const name = await askName('Create source', fallback);
  if (!name) return;
  const picked = chosenDevice(state.faceDevice) || chosenDevice(state.videoDevice);
  const cameraOnTop = id === 'camera' || (id === 'capture' && (state.source === 'screen' || state.source === 'window' || (picked && picked.role === 'camera')));
  if (cameraOnTop) {
    const scenes = info.scenes || {};
    const rows = (scenes[scene] || []).slice();
    const placed = window.OffBrandSceneEdit && window.OffBrandSceneEdit.addCameraLayer
      ? window.OffBrandSceneEdit.addCameraLayer(rows, { name })
      : { layers: rows.concat([{ id: 'face', kind: 'face', name, userAdded: true, locked: false, opacity: 1, cutout: false }]), camera: { id: 'face' } };
    scenes[scene] = placed.layers;
    info.scenes = scenes;
    state.pendingLayer = placed.camera.id;
    if (state.source !== 'screen' && state.source !== 'window') state.source = 'camera';
    window.bc.overlaySave({ scene, scenes }).then(() => paintOverlayDesk());
    const cam = Object.assign({}, currentOpts(), { source: 'camera', faceCutout: false, replace: false });
    if (window.bc && window.bc.watchPreview && cam.faceDevice) window.bc.watchPreview(cam).catch((e) => toast(e && e.message ? e.message : 'The camera preview did not start.'));
    return;
  }
  if (id === 'capture' || id === 'screen' || id === 'window') {
    state.source = id === 'capture' ? 'capture' : id;
    paintScenes();
    if (id === 'screen' || id === 'window') beginDesktopPick(id);
    else ensureStagePreview();
  }
  if (id === 'audio-in' || id === 'audio-out') {
    const sel = $(id === 'audio-in' ? 'mic-audio' : 'desktop-audio');
    if (sel) sel.focus();
    toast(id === 'audio-in' ? 'Audio Input uses the microphone in the mixer.' : 'Audio Output uses Desktop Audio in the mixer.');
  }
  const extra = { kind: id === 'capture' ? 'program' : id, name };
  if (id === 'text') Object.assign(extra, { text: name, x: 80, y: 80, w: 480, h: 120 });
  if (id === 'color') Object.assign(extra, { kind: 'color', colorFill: '#7c5cff', x: 200, y: 200, w: 480, h: 270 });
  if (id === 'image' || id === 'media' || id === 'browser') Object.assign(extra, { url: id === 'browser' ? '' : 'https://' });
  if (id === 'audio-in' || id === 'audio-out') Object.assign(extra, { w: 320, h: 48, x: 40, y: id === 'audio-in' ? 40 : 100 });
  addLayer(info, scene, extra);
}

function field(label, value, onChange, type) {
  const wrap = document.createElement('label');
  wrap.textContent = label;
  const input = document.createElement(type === 'area' ? 'textarea' : 'input');
  if (type !== 'area') input.type = type || 'text';
  input.value = value == null ? '' : String(value);
  input.addEventListener('change', () => onChange(input.value));
  wrap.append(input);
  return wrap;
}

function showLayerSettings(info, scene, layer) {
  const settings = $('overlay-settings');
  if (!settings) return;
  settings.textContent = '';
  const box = document.createElement('div');
  box.className = 'layer-fields';
  const visible = document.createElement('button');
  visible.type = 'button';
  visible.className = 'switch';
  visible.setAttribute('aria-pressed', layer.visible === false ? 'false' : 'true');
  visible.textContent = layer.visible === false ? 'Hidden' : 'Visible';
  visible.addEventListener('click', () => { layer.visible = layer.visible === false; saveLayer(info, scene, layer); });
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = 'Refresh page';
  refresh.addEventListener('click', () => window.bc.overlayRefresh(layer.id));
  const shutdown = document.createElement('button');
  shutdown.type = 'button';
  shutdown.className = 'switch';
  shutdown.setAttribute('aria-pressed', layer.shutdownWhenHidden ? 'true' : 'false');
  shutdown.textContent = 'Shutdown when hidden';
  shutdown.addEventListener('click', () => { layer.shutdownWhenHidden = !layer.shutdownWhenHidden; saveLayer(info, scene, layer); });
  const mute = document.createElement('button');
  mute.type = 'button';
  mute.className = 'switch';
  mute.setAttribute('aria-pressed', layer.muted ? 'true' : 'false');
  mute.textContent = layer.muted ? 'Muted' : 'Audio on';
  mute.addEventListener('click', () => { layer.muted = !layer.muted; saveLayer(info, scene, layer); });
  box.append(
    field('URL', layer.url, (v) => { layer.url = v; saveLayer(info, scene, layer); }),
    field('Width', layer.w || 1920, (v) => { layer.w = Number(v) || 1920; saveLayer(info, scene, layer); }, 'number'),
    field('Height', layer.h || 1080, (v) => { layer.h = Number(v) || 1080; saveLayer(info, scene, layer); }, 'number'),
    field('Opacity', Math.round((layer.opacity == null ? 1 : layer.opacity) * 100), (v) => { layer.opacity = Math.max(0, Math.min(100, Number(v) || 0)) / 100; saveLayer(info, scene, layer); }, 'number'),
    field('Volume', layer.volume == null ? 100 : layer.volume, (v) => { layer.volume = Math.max(0, Math.min(100, Number(v) || 0)); saveLayer(info, scene, layer); }, 'number'),
    field('Crop left', layer.crop && layer.crop.l || 0, (v) => { layer.crop = Object.assign({ l: 0, t: 0, r: 0, b: 0 }, layer.crop, { l: Number(v) || 0 }); saveLayer(info, scene, layer); }, 'number'),
    field('Crop top', layer.crop && layer.crop.t || 0, (v) => { layer.crop = Object.assign({ l: 0, t: 0, r: 0, b: 0 }, layer.crop, { t: Number(v) || 0 }); saveLayer(info, scene, layer); }, 'number'),
    field('Crop right', layer.crop && layer.crop.r || 0, (v) => { layer.crop = Object.assign({ l: 0, t: 0, r: 0, b: 0 }, layer.crop, { r: Number(v) || 0 }); saveLayer(info, scene, layer); }, 'number'),
    field('Crop bottom', layer.crop && layer.crop.b || 0, (v) => { layer.crop = Object.assign({ l: 0, t: 0, r: 0, b: 0 }, layer.crop, { b: Number(v) || 0 }); saveLayer(info, scene, layer); }, 'number'),
    field('Custom CSS', layer.css || '', (v) => { layer.css = v; saveLayer(info, scene, layer); }, 'area'),
    visible, refresh, shutdown, mute,
  );
  settings.append(box);
}

function stageMetrics() {
  const canvas = $('frame');
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const scale = Math.min(rect.width / 1920, rect.height / 1080);
  const width = 1920 * scale;
  const height = 1080 * scale;
  return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, scale, width, height, parent: canvas.parentElement.getBoundingClientRect() };
}

function placeLayerBoxes(info, scene, layers) {
  const editor = $('overlay-editor');
  const metrics = stageMetrics();
  if (!editor || !metrics) return;
  editor.textContent = '';
  for (const layer of layers) {
    if (layer.visible === false) continue;
    const box = document.createElement('div');
    box.className = 'layer-box';
    const scale = (layer.scale || 1) * metrics.scale;
    box.style.left = (metrics.left - metrics.parent.left + (layer.x || 0) * metrics.scale) + 'px';
    box.style.top = (metrics.top - metrics.parent.top + (layer.y || 0) * metrics.scale) + 'px';
    box.style.width = Math.max(24, (layer.w || 1920) * scale) + 'px';
    box.style.height = Math.max(24, (layer.h || 1080) * scale) + 'px';
    const handle = document.createElement('div');
    handle.className = 'handle';
    box.append(handle);
    const drag = (el, mode) => {
      el.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const startX = ev.clientX;
        const startY = ev.clientY;
        const origin = { x: layer.x || 0, y: layer.y || 0, w: layer.w || 1920, h: layer.h || 1080 };
        const move = (e) => {
          const dx = (e.clientX - startX) / metrics.scale;
          const dy = (e.clientY - startY) / metrics.scale;
          if (mode === 'move') { layer.x = Math.round(origin.x + dx); layer.y = Math.round(origin.y + dy); }
          else { layer.w = Math.max(16, Math.round(origin.w + dx)); layer.h = Math.max(16, Math.round(origin.h + dy)); }
          placeLayerBoxes(info, scene, layers);
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          saveLayer(info, scene, layer);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
    };
    drag(box, 'move');
    drag(handle, 'resize');
    editor.append(box);
  }
}

function saveLayer(info, scene, layer) {
  const scenes = info.scenes || {};
  scenes[scene] = (scenes[scene] || []).map((row) => row.id === layer.id ? layer : row);
  window.bc.overlaySave({ scene, scenes }).then(() => paintOverlayDesk());
}

function copySelect(from, to) {
  if (!from || !to) return;
  const current = to.value;
  to.textContent = '';
  for (const opt of from.options) {
    const next = document.createElement('option');
    next.value = opt.value;
    next.textContent = opt.textContent;
    to.appendChild(next);
  }
  if ([...to.options].some((opt) => opt.value === (from.value || current))) to.value = from.value || current;
}

function paintWizardPreview(canvas) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const main = $('frame');
  ctx.fillStyle = '#0b0b0b';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (main && main.width) {
    try { ctx.drawImage(main, 0, 0, canvas.width, canvas.height); } catch { /* an empty canvas stays the gray frame */ }
  }
}

let wizardStep = 0;
function dismissWizard() {
  const dlg = $('setup-wizard');
  if (!dlg) return;
  state.memory = Object.assign({}, state.memory, { done: true });
  dlg.dataset.dismissed = '1';
  try { if (window.bc && window.bc.rememberDevices) window.bc.rememberDevices({ done: true }).catch(() => {}); } catch { /* the dialog still closes */ }
  try { dlg.close(); } catch { /* already closed */ }
  dlg.removeAttribute('open');
  dlg.hidden = true;
}
function openWizard() {
  const dlg = $('setup-wizard');
  if (!dlg || dlg.dataset.dismissed === '1' || (state.memory && state.memory.done)) {
    if (dlg && state.memory && state.memory.done) dismissWizard();
    return;
  }
  const steps = ['card', 'camera', 'mic', 'levels'];
  const show = () => {
    for (const id of steps) {
      const pane = document.querySelector(`[data-wizard="${id}"]`);
      if (pane) pane.hidden = id !== steps[wizardStep];
    }
    document.querySelectorAll('#wizard-steps li').forEach((li) => li.classList.toggle('on', Number(li.dataset.step) === wizardStep));
    copySelect($('capture-select'), $('wizard-card'));
    copySelect($('camera-select'), $('wizard-camera'));
    copySelect($('mic-audio'), $('wizard-mic'));
    paintWizardPreview(wizardStep === 0 ? $('wizard-preview') : $('wizard-preview-cam'));
    const back = $('wizard-back');
    if (back) back.disabled = wizardStep === 0;
    const next = $('wizard-next');
    if (next) next.textContent = wizardStep === steps.length - 1 ? 'Done' : 'Next';
  };
  if (!dlg.dataset.bound) {
    dlg.dataset.bound = '1';
    const next = $('wizard-next');
    const back = $('wizard-back');
    const skip = $('wizard-skip');
    const close = $('wizard-close');
    if (next) next.addEventListener('click', () => {
      if (wizardStep >= steps.length - 1) { dismissWizard(); return; }
      wizardStep += 1;
      show();
    });
    if (back) back.addEventListener('click', () => { if (wizardStep > 0) { wizardStep -= 1; show(); } });
    if (skip) skip.addEventListener('click', () => dismissWizard());
    if (close) close.addEventListener('click', () => dismissWizard());
    dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); dismissWizard(); });
    dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dismissWizard(); });
  }
  dlg.hidden = false;
  show();
  try { if (!dlg.open) dlg.showModal(); } catch { dismissWizard(); }
}

function tipDismissed() {
  if (state.memory && state.memory.tip) return true;
  try { return localStorage.getItem('ob-studio-tip') === '1'; } catch { return false; }
}

function applyTip() {
  const tip = $('studio-tip');
  if (!tip) return;
  tip.hidden = tipDismissed();
}

function csrfToken() {
  const meta = document.querySelector('meta[name="csrf"]');
  return meta ? meta.getAttribute('content') || '' : '';
}

function streamHasWriter(res) {
  const platforms = res && res.json && res.json.platforms;
  if (!platforms) return false;
  return ['kick', 'twitch', 'youtube'].some((id) => platforms[id] && platforms[id].connected);
}

async function streamCall(path, method, body) {
  const headers = { accept: 'application/json' };
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = csrfToken();
  }
  let local = { status: 0, json: null };
  try {
    const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    local = { status: res.status, json: await res.json().catch(() => null) };
  } catch { local = { status: 0, json: null }; }
  if (method === 'POST' || streamHasWriter(local) || !(window.bc && window.bc.streamInfo)) return local;
  const via = await window.bc.streamInfo({ path, method, body });
  if (via && via.status === 200 && streamHasWriter(via)) return via;
  return local.status ? local : (via && via.status ? via : local);
}

function bindStreamInfo() {
  const title = $('stream-title');
  const category = $('stream-category');
  const list = $('stream-category-list');
  const save = $('stream-info-save');
  const note = $('stream-info-note');
  const manual = $('stream-manual');
  if (!title || !category || title.dataset.bound) return;
  title.dataset.bound = '1';
  const picked = {};
  let info = null;
  const connected = () => {
    const out = {};
    const platforms = (info && info.platforms) || {};
    for (const id of ['kick', 'twitch', 'youtube', 'rumble', 'x']) out[id] = !!(platforms[id] && platforms[id].connected);
    return out;
  };
  const showNote = (text) => { if (note) note.textContent = text || ''; };
  streamCall('/api/stream-info', 'GET').then((res) => {
    info = res && res.json;
    const platforms = (info && info.platforms) || {};
    const current = ['kick', 'twitch', 'youtube'].map((id) => platforms[id]).find((row) => row && row.title);
    if (current && current.title) title.value = current.title;
    const cat = ['kick', 'twitch'].map((id) => platforms[id] && platforms[id].category).find((row) => row && row.name && !row.remembered);
    if (cat && cat.name) category.value = cat.name;
  }).catch(() => {});
  let timer = 0;
  category.addEventListener('input', () => {
    category.setAttribute('aria-expanded', 'true');
    clearTimeout(timer);
    const q = category.value.trim();
    if (!list) return;
    if (q.length < 2) { list.hidden = true; list.textContent = ''; return; }
    timer = setTimeout(async () => {
      const fresh = await streamCall('/api/stream-info', 'GET');
      if (fresh && fresh.json && fresh.json.platforms) info = fresh.json;
      const results = {};
      const on = connected();
      for (const platform of ['twitch', 'kick', 'youtube']) {
        if (!on[platform]) continue;
        const res = await streamCall('/api/stream-info/categories?platform=' + platform + '&q=' + encodeURIComponent(q), 'GET');
        results[platform] = (res && res.json && res.json.items) || [];
      }
      const built = streamFormApi && streamFormApi.categoryChoices
        ? streamFormApi.categoryChoices({ query: q, connected: on, results })
        : { items: [], note: 'Category search is not available.' };
      list.textContent = '';
      for (const item of built.items) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = item.name + ' · ' + item.platform;
        button.addEventListener('mousedown', (ev) => ev.preventDefault());
        button.addEventListener('click', () => {
          category.value = item.name;
          picked[item.platform] = { id: String(item.id), name: item.name };
          list.hidden = true;
          category.setAttribute('aria-expanded', 'false');
          publish().catch(() => {});
        });
        list.appendChild(button);
      }
      if (built.note) {
        const line = document.createElement('p');
        line.className = 'fine';
        line.textContent = built.note;
        list.appendChild(line);
      }
      list.hidden = !list.childElementCount;
      if (!list.hidden) placeCategoryList();
    }, 250);
  });
  const publish = async () => {
    const form = streamFormApi ? streamFormApi.buildStreamUpdate({
      title: title.value,
      game: category.value.trim(),
      picked,
      connected: connected(),
    }) : { title: title.value.trim(), platforms: [], category: picked, game: category.value.trim() ? { name: category.value.trim() } : undefined };
    if (!form.platforms.length) { showNote('Connect Kick, Twitch, or YouTube to update them. Rumble and X open in the browser.'); return; }
    const res = await streamCall('/api/stream-info', 'POST', form);
    const results = (res && res.json && res.json.results) || {};
    const lines = [];
    if (manual) manual.textContent = '';
    for (const [id, row] of Object.entries(results)) {
      if (row && row.ok) lines.push(id + ' updated');
      else if (row && row.manual) {
        lines.push(row.note || (id + ' needs a paste'));
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn secondary';
        button.textContent = id === 'x' ? 'Copy title and open Rumble Studio' : 'Copy title and open Rumble';
        button.addEventListener('click', async () => {
          if (window.bc && window.bc.copyDiagnostics) await window.bc.copyDiagnostics(title.value);
          if (window.bc && window.bc.openExternal) window.bc.openExternal(row.manual);
        });
        if (manual) manual.appendChild(button);
      } else if (row && row.error) lines.push(id + ': ' + row.error);
    }
    if (res && res.json && res.json.error) lines.push(res.json.error);
    showNote(lines.join(' · ') || 'Nothing was updated.');
  };
  if (save) save.addEventListener('click', () => { publish().catch((e) => showNote(e && e.message ? e.message : 'The update did not send.')); });
  title.addEventListener('change', () => { publish().catch(() => {}); });
  category.addEventListener('change', () => { publish().catch(() => {}); });
}

function placeCategoryList() {
  const input = $('stream-category');
  const list = $('stream-category-list');
  if (!input || !list) return;
  const rect = input.getBoundingClientRect();
  const width = Math.max(220, Math.round(rect.width));
  const pos = window.OffBrandSceneEdit && window.OffBrandSceneEdit.clampPopup
    ? window.OffBrandSceneEdit.clampPopup(rect.left, rect.bottom + 4, width, 220, { width: window.innerWidth, height: window.innerHeight })
    : { left: rect.left, top: rect.bottom + 4, maxHeight: 220 };
  list.style.left = Math.round(pos.left) + 'px';
  list.style.top = Math.round(pos.top) + 'px';
  list.style.width = width + 'px';
  list.style.maxHeight = pos.maxHeight + 'px';
}

function selectCaptureCard(dev) {
  state.source = 'capture';
  state.videoDevice = dev.path;
  const cut = $('face-cutout');
  if (cut) cut.setAttribute('aria-pressed', 'false');
  if (dev.stableId) rememberNow({ cardId: dev.stableId });
  const sel = $('capture-select');
  if (sel) sel.value = dev.path;
  showProps('program');
  paintModes();
  ensureStagePreview();
}

function selectKnownScreen(row) {
  state.source = 'screen';
  state.desktop = {
    id: row.id || row.name,
    name: row.name || 'Screen',
    kind: 'screen',
    backend: row.backend || 'x11',
    picker: false,
    width: row.width,
    height: row.height,
    x: row.x || 0,
    y: row.y || 0,
  };
  paintScenes();
  refreshPreview();
}

function openDisplayPicker() {
  let menu = $('display-picker');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'display-picker';
    menu.className = 'source-menu';
    menu.hidden = true;
    menu.style.position = 'fixed';
    menu.style.zIndex = '70';
    document.body.appendChild(menu);
  }
  if (!menu.hidden) { menu.hidden = true; return; }
  menu.textContent = '';
  const add = (label, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', (ev) => {
      ev.stopPropagation();
      menu.hidden = true;
      onClick();
    });
    menu.appendChild(button);
  };
  const cards = (state.captureDevices || []).filter((d) => d.role === 'capture-card' && !d.hidden && !d.metadata && d.selectable !== false);
  if (!cards.length) {
    const empty = document.createElement('p');
    empty.className = 'fine';
    empty.textContent = 'No capture card connected';
    menu.appendChild(empty);
  }
  for (const dev of cards) add(deviceName(dev), () => selectCaptureCard(dev));
  const screens = (state.screens || []).filter((row) => Number(row.width) > 1 && Number(row.height) > 1);
  if (screens.length) {
    for (const row of screens) add(row.name || 'Screen', () => selectKnownScreen(row));
  } else add('Screen', () => beginDesktopPick('screen'));
  add('Window', () => beginDesktopPick('window'));
  menu.hidden = false;
  const anchor = $('choose-card');
  const rect = anchor ? anchor.getBoundingClientRect() : { left: 24, bottom: 24, width: 160 };
  if (window.OffBrandSceneEdit && window.OffBrandSceneEdit.clampPopup) {
    const pos = window.OffBrandSceneEdit.clampPopup(rect.left, rect.bottom + 4, 240, 280, { width: window.innerWidth, height: window.innerHeight });
    menu.style.left = pos.left + 'px';
    menu.style.top = pos.top + 'px';
    menu.style.maxHeight = pos.maxHeight + 'px';
    menu.style.overflow = 'auto';
  }
}

function selectedLayer() {
  const editor = $('overlay-editor');
  const api = editor && editor._sceneEdit;
  return api && api.selected ? api.selected() : null;
}

function applyLiveLook(layer) {
  const canvas = $('frame');
  if (!canvas || !layer) return;
  const color = layer.color || {};
  const bright = 1 + (Number(color.brightness) || 0);
  const contrast = Number(color.contrast) || 1;
  const saturation = Number(color.saturation) || 1;
  canvas.style.filter = `brightness(${bright}) contrast(${contrast}) saturate(${saturation})`;
  canvas.style.objectFit = layer.fit === 'fit' ? 'contain' : 'fill';
}

function saveSelected(layer) {
  const id = state.sceneId || '';
  if (!id || !window.bc || !window.bc.overlayState) return;
  window.bc.overlayState().then((info) => {
    if (!info || !info.scenes) return;
    const rows = (info.scenes[id] || []).map((row) => row.id === layer.id ? layer : row);
    if (!rows.some((row) => row.id === layer.id)) rows.push(layer);
    info.scenes[id] = rows;
    window.bc.overlaySave({ scene: id, scenes: info.scenes }).catch(() => {});
    applyLiveLook(layer);
    const editor = $('overlay-editor');
    if (editor && editor._sceneEdit) editor._sceneEdit.refresh();
  }).catch(() => {});
}

function openSourceProperties() {
  const layer = selectedLayer();
  const dlg = $('source-properties-dialog');
  if (!layer) { toast('Select a source first.'); return; }
  if (!dlg) { toast('Properties are not available.'); return; }
  const kind = $('prop-kind');
  if (kind) kind.textContent = layer.name || layer.kind;
  const textWrap = $('prop-text-fields');
  const videoWrap = $('prop-video-fields');
  const isText = layer.kind === 'text';
  if (textWrap) textWrap.hidden = !isText;
  if (videoWrap) videoWrap.hidden = isText;
  const text = $('prop-text');
  if (text) text.value = layer.text || '';
  const font = $('prop-font');
  if (font) font.value = layer.font || 'sans-serif';
  const color = $('prop-color');
  if (color) color.value = layer.fontColor || '#ffffff';
  const fit = $('prop-fit');
  if (fit) fit.value = layer.fit === 'fit' ? 'fit' : 'fill';
  const mode = $('prop-mode');
  if (mode) {
    const current = layer.kind === 'camera' ? ($('face-mode') && $('face-mode').value) : ($('capture-mode') && $('capture-mode').value);
    mode.value = layer.modeId || current || '';
  }
  const cropL = $('prop-crop-l');
  if (cropL) cropL.value = layer.crop && layer.crop.l || 0;
  dlg.dataset.id = layer.id;
  try { dlg.showModal(); } catch { /* already open */ }
}

function openSourceFilters() {
  const layer = selectedLayer();
  const dlg = $('source-filters-dialog');
  if (!layer) { toast('Select a source first.'); return; }
  if (!dlg) { toast('Filters are not available.'); return; }
  const camera = layer.kind === 'camera' || layer.kind === 'face';
  const card = layer.kind === 'capture' || layer.kind === 'program' && state.source === 'capture';
  const note = $('filter-note');
  if (note) note.textContent = card ? 'Background removal stays off for a capture card.' : camera ? 'Background removal applies to this camera only.' : 'Background removal is only for a camera.';
  const cut = $('filter-cutout');
  if (cut) {
    cut.disabled = !camera;
    cut.checked = camera && $('face-cutout') && $('face-cutout').getAttribute('aria-pressed') === 'true';
  }
  const bright = $('filter-bright');
  if (bright) bright.value = layer.color && layer.color.brightness || 0;
  const contrast = $('filter-contrast');
  if (contrast) contrast.value = layer.color && layer.color.contrast || 1;
  const sat = $('filter-sat');
  if (sat) sat.value = layer.color && layer.color.saturation || 1;
  const chroma = $('filter-chroma');
  if (chroma) chroma.checked = !!(layer.chroma && layer.chroma.on);
  dlg.dataset.id = layer.id;
  try { dlg.showModal(); } catch { /* already open */ }
}

function bindStudioChrome() {
  bindStreamInfo();
  const propSave = $('prop-save');
  if (propSave && !propSave.dataset.bound) {
    propSave.dataset.bound = '1';
    propSave.addEventListener('click', () => {
      const layer = selectedLayer();
      if (!layer) { toast('Select a source first.'); return; }
      if (layer.kind === 'text') {
        layer.text = ($('prop-text') && $('prop-text').value) || 'Text';
        layer.font = ($('prop-font') && $('prop-font').value) || 'sans-serif';
        layer.fontColor = ($('prop-color') && $('prop-color').value) || '#ffffff';
      } else {
        layer.fit = $('prop-fit') && $('prop-fit').value === 'fit' ? 'fit' : 'fill';
        const mode = $('prop-mode') && $('prop-mode').value;
        if (mode) {
          layer.modeId = mode;
          const sel = layer.kind === 'camera' ? $('face-mode') : $('capture-mode');
          if (sel) sel.value = mode;
        }
      }
      layer.crop = Object.assign({ l: 0, t: 0, r: 0, b: 0 }, layer.crop, { l: Number($('prop-crop-l') && $('prop-crop-l').value) || 0 });
      saveSelected(layer);
      const dlg = $('source-properties-dialog');
      if (dlg) dlg.close();
      toast('Properties saved.');
    });
  }
  const filterSave = $('filter-save');
  if (filterSave && !filterSave.dataset.bound) {
    filterSave.dataset.bound = '1';
    filterSave.addEventListener('click', () => {
      const layer = selectedLayer();
      if (!layer) { toast('Select a source first.'); return; }
      const camera = layer.kind === 'camera' || layer.kind === 'face';
      const cut = $('filter-cutout');
      if (camera && cut && $('face-cutout')) {
        $('face-cutout').setAttribute('aria-pressed', cut.checked ? 'true' : 'false');
        layer.backgroundRemoval = cut.checked;
      }
      if (!camera && cut && cut.checked) toast('Background removal stays off for this source.');
      layer.color = {
        brightness: Number($('filter-bright') && $('filter-bright').value) || 0,
        contrast: Number($('filter-contrast') && $('filter-contrast').value) || 1,
        saturation: Number($('filter-sat') && $('filter-sat').value) || 1,
      };
      layer.chroma = { on: !!($('filter-chroma') && $('filter-chroma').checked), color: '0x00FF00' };
      saveSelected(layer);
      const dlg = $('source-filters-dialog');
      if (dlg) dlg.close();
      toast('Filters saved.');
    });
  }
  const propClose = $('prop-close');
  if (propClose && !propClose.dataset.bound) {
    propClose.dataset.bound = '1';
    propClose.addEventListener('click', () => { const dlg = $('source-properties-dialog'); if (dlg) dlg.close(); });
  }
  const filterClose = $('filter-close');
  if (filterClose && !filterClose.dataset.bound) {
    filterClose.dataset.bound = '1';
    filterClose.addEventListener('click', () => { const dlg = $('source-filters-dialog'); if (dlg) dlg.close(); });
  }
  const tip = $('studio-tip');
  applyTip();
  const dismiss = $('tip-dismiss');
  if (tip && dismiss && !dismiss.dataset.bound) {
    dismiss.dataset.bound = '1';
    dismiss.addEventListener('click', () => {
      tip.hidden = true;
      state.memory = Object.assign({}, state.memory, { tip: true });
      try { localStorage.setItem('ob-studio-tip', '1'); } catch { /* profile memory still records it */ }
      rememberNow({ tip: true });
    });
  }
  const help = $('help-open');
  if (help && $('help-note')) help.addEventListener('click', () => { try { $('help-note').showModal(); } catch { /* already open */ } });
  const obstcut = $('obstcut-open');
  if (obstcut && !obstcut.dataset.bound) {
    obstcut.dataset.bound = '1';
    obstcut.addEventListener('click', () => { if (window.bc && window.bc.openObstcut) window.bc.openObstcut(); });
  }
  const helpClose = $('help-close');
  if (helpClose) helpClose.addEventListener('click', () => $('help-note').close());
  const sendLogs = $('help-send-logs');
  if (sendLogs && !sendLogs.dataset.bound) {
    sendLogs.dataset.bound = '1';
    sendLogs.addEventListener('click', async () => {
      const res = window.bc && window.bc.sendLogs ? await window.bc.sendLogs() : null;
      toast(res && res.ok ? 'Logs sent.' : 'The account server did not store the log yet.');
    });
  }
  const add = $('add-source');
  const menu = $('source-menu');
  if (add && menu && !add.dataset.bound) {
    add.dataset.bound = '1';
    add.addEventListener('click', () => {
      menu.hidden = !menu.hidden;
      if (menu.hidden) return;
      const rect = add.getBoundingClientRect();
      menu.style.position = 'fixed';
      menu.style.zIndex = '60';
      if (window.OffBrandSceneEdit && window.OffBrandSceneEdit.clampPopup) {
        const pos = window.OffBrandSceneEdit.clampPopup(rect.left, rect.bottom + 4, Math.max(220, rect.width), Math.min(360, window.innerHeight - 24), { width: window.innerWidth, height: window.innerHeight });
        menu.style.left = pos.left + 'px';
        menu.style.top = pos.top + 'px';
        menu.style.maxHeight = pos.maxHeight + 'px';
        menu.style.overflow = 'auto';
      }
    });
  }
  const choose = $('choose-card');
  if (choose && !choose.dataset.bound) {
    choose.dataset.bound = '1';
    choose.addEventListener('click', () => openDisplayPicker());
  }
  const chooseScreen = $('choose-screen');
  if (chooseScreen) chooseScreen.addEventListener('click', () => beginDesktopPick('screen'));
  const chooseWindow = $('choose-window');
  if (chooseWindow) chooseWindow.addEventListener('click', () => loadDesktop('window'));
  const game = $('game-capture');
  if (game && !game.dataset.bound) {
    game.dataset.bound = '1';
    game.addEventListener('click', async () => {
      if (!state.sceneId) { toast('Add a scene first.'); return; }
      toast('Game capture uses the full screen. Crop it to the window on the preview.');
      if (window.bc && window.bc.overlayState) {
        const info = await window.bc.overlayState();
        if (info && !info.error) addLayer(info, state.sceneId, { kind: 'screen', name: 'Game capture', userAdded: true, x: 0, y: 0, w: 1920, h: 1080 });
      }
      beginDesktopPick('screen');
    });
  }
  const cameraRetry = $('camera-retry');
  if (cameraRetry && !cameraRetry.dataset.bound) {
    cameraRetry.dataset.bound = '1';
    cameraRetry.addEventListener('click', () => {
      hideCameraBusy();
      const cam = Object.assign({}, currentOpts(), { source: 'camera', replace: true });
      state.previewKey = '';
      if (window.bc && window.bc.watchPreview) window.bc.watchPreview(cam).catch((e) => toast(e && e.message ? e.message : 'The camera preview did not start.'));
    });
  }
  const screenRetry = $('screen-retry');
  if (screenRetry && !screenRetry.dataset.bound) {
    screenRetry.dataset.bound = '1';
    screenRetry.addEventListener('click', () => {
      hideScreenProblem();
      beginDesktopPick(state.source === 'window' ? 'window' : 'screen');
    });
  }
  const portalRestart = $('screen-portal-restart');
  if (portalRestart && !portalRestart.dataset.bound) {
    portalRestart.dataset.bound = '1';
    portalRestart.addEventListener('click', async () => {
      if (!window.confirm('Restart the screen-sharing service? This closes the KDE picker if it is open.')) return;
      if (!window.bc || !window.bc.restartPortals) return;
      const result = await window.bc.restartPortals();
      if ($('status')) $('status').textContent = result && result.ok ? 'Screen sharing restarted. Press Retry.' : 'The screen-sharing service did not restart.';
    });
  }
  const forceShm = $('force-shm');
  if (forceShm && !forceShm.dataset.bound) {
    forceShm.dataset.bound = '1';
    if (window.bc && window.bc.screenPref) {
      window.bc.screenPref().then((pref) => {
        if (!pref) return;
        forceShm.setAttribute('aria-pressed', pref.forceShm ? 'true' : 'false');
        const note = $('force-shm-note');
        if (note && pref.nvidia) note.textContent = pref.forceShm ? 'Shared memory is on. Turn it off and restart to use DMA-BUF.' : 'DMA-BUF stays on for this NVIDIA machine until shared memory is saved.';
      }).catch(() => {});
    }
    forceShm.addEventListener('click', async () => {
      const on = forceShm.getAttribute('aria-pressed') !== 'true';
      forceShm.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (window.bc && window.bc.setScreenPref) await window.bc.setScreenPref(on);
    });
  }
  const cancelPick = $('pick-cancel');
  if (cancelPick && !cancelPick.dataset.bound) {
    cancelPick.dataset.bound = '1';
    cancelPick.addEventListener('click', () => {
      state.previewKey = '';
      if (window.bc && window.bc.cancelPick) window.bc.cancelPick();
      else if (window.bc && window.bc.stopPreview) window.bc.stopPreview();
      stopDesktopStream();
      cancelPick.hidden = true;
      if ($('status')) $('status').textContent = 'Cancelled. Broadcast is still usable.';
    });
  }
  const editorApi = () => {
    const editor = $('overlay-editor');
    return editor && editor._sceneEdit;
  };
  const removeSource = $('source-remove');
  if (removeSource) removeSource.addEventListener('click', async () => {
    const api = editorApi();
    if (!api || !api.selected()) { toast('Select a source first.'); return; }
    const ok = await askConfirm('Remove source', 'Remove the selected source?');
    if (ok) api.removeSelected();
  });
  const sourceProps = $('source-properties');
  if (sourceProps && !sourceProps.dataset.bound) {
    sourceProps.dataset.bound = '1';
    sourceProps.addEventListener('click', () => openSourceProperties());
  }
  const sourceFilters = $('source-filters');
  if (sourceFilters && !sourceFilters.dataset.bound) {
    sourceFilters.dataset.bound = '1';
    sourceFilters.addEventListener('click', () => openSourceFilters());
  }
  const sourceUp = $('source-up');
  if (sourceUp) sourceUp.addEventListener('click', () => { const api = editorApi(); if (api) api.order(1); });
  const sourceDown = $('source-down');
  if (sourceDown) sourceDown.addEventListener('click', () => { const api = editorApi(); if (api) api.order(-1); });
  const sceneRemove = $('scene-remove');
  if (sceneRemove) sceneRemove.addEventListener('click', () => { removeScene(); });
  const moveScene = (dir) => {
    const rows = (state.sceneList || []).slice();
    const index = rows.findIndex((row) => row.id === state.sceneId);
    const next = index + dir;
    if (index < 0 || next < 0 || next >= rows.length) return;
    const [row] = rows.splice(index, 1);
    rows.splice(next, 0, row);
    saveScenes(rows);
    paintScenes();
  };
  const sceneUp = $('scene-up');
  if (sceneUp) sceneUp.addEventListener('click', () => moveScene(-1));
  const sceneDown = $('scene-down');
  if (sceneDown) sceneDown.addEventListener('click', () => moveScene(1));
  const transCut = $('trans-cut');
  const transFade = $('trans-fade');
  const pressTrans = (which) => {
    if (transCut) transCut.setAttribute('aria-pressed', which === 'cut' ? 'true' : 'false');
    if (transFade) transFade.setAttribute('aria-pressed', which === 'fade' ? 'true' : 'false');
  };
  if (transCut) transCut.addEventListener('click', () => pressTrans('cut'));
  if (transFade) transFade.addEventListener('click', () => pressTrans('fade'));
  const record = $('record-toggle');
  if (record && !record.dataset.bound) {
    record.dataset.bound = '1';
    record.addEventListener('click', async () => {
      const on = record.getAttribute('aria-pressed') === 'true';
      if (!window.bc || !window.bc.record) return;
      if (on) {
        const stopped = await window.bc.stopRecord();
        record.setAttribute('aria-pressed', 'false');
        record.textContent = 'Start Recording';
        if (stopped && stopped.file) toast('Recording saved. ' + stopped.file);
        return;
      }
      const started = await window.bc.record(currentOpts());
      if (started && started.error) { toast(started.error); return; }
      record.setAttribute('aria-pressed', 'true');
      record.textContent = 'Stop Recording';
      if (started && started.file) toast('Recording to ' + started.file);
    });
  }
  const studioMode = $('studio-mode');
  if (studioMode && !studioMode.dataset.bound) {
    studioMode.dataset.bound = '1';
    studioMode.addEventListener('click', () => {
      const on = studioMode.getAttribute('aria-pressed') !== 'true';
      studioMode.setAttribute('aria-pressed', on ? 'true' : 'false');
      document.getElementById('studio').classList.toggle('studio-mode', on);
      const api = studioApi();
      if (api) api.setStudio(on);
      const monitor = $('program-monitor');
      if (monitor) monitor.hidden = !on;
      paintProgram();
    });
  }
  const take = $('take');
  if (take && !take.dataset.bound) {
    take.dataset.bound = '1';
    take.addEventListener('click', () => {
      const api = studioApi();
      if (!api) return;
      const fade = $('trans-fade') && $('trans-fade').getAttribute('aria-pressed') === 'true';
      const ms = fade && $('trans-ms') ? Number($('trans-ms').value) || 0 : 0;
      const step = api.take(ms);
      const monitor = $('program-monitor');
      const apply = () => {
        paintProgram();
        const preview = $('frame');
        const program = $('program-frame');
        if (preview && program) {
          program.width = preview.width;
          program.height = preview.height;
          program.getContext('2d').drawImage(preview, 0, 0);
        }
      };
      if (step.kind === 'fade' && monitor) {
        monitor.style.transition = `opacity ${step.ms}ms linear`;
        monitor.style.opacity = '0.25';
        setTimeout(() => { step.commit(); monitor.style.opacity = '1'; apply(); }, step.ms);
      } else apply();
    });
  }
  const dockSettings = $('dock-settings');
  if (dockSettings && $('settings-open')) dockSettings.addEventListener('click', () => $('settings-open').click());
  const gear = $('mix-gear');
  if (gear && $('audio-filters') && !gear.dataset.bound) {
    gear.dataset.bound = '1';
    gear.addEventListener('click', (ev) => openAudioGear('mic', ev.clientX, ev.clientY));
  }
  document.querySelectorAll('[data-audio]').forEach((button) => {
    if (button.dataset.bound) return;
    button.dataset.bound = '1';
    button.addEventListener('click', (ev) => openAudioGear(button.dataset.audio, ev.clientX, ev.clientY));
  });
  const advancedSave = $('advanced-audio-save');
  if (advancedSave && !advancedSave.dataset.bound) {
    advancedSave.dataset.bound = '1';
    advancedSave.addEventListener('click', () => {
      const which = $('advanced-audio') && $('advanced-audio').dataset.which;
      const offset = $('advanced-offset');
      const field = $(which + '-offset');
      if (field && offset) field.value = offset.value;
      const vol = $(which + '-volume');
      if (vol) {
        vol.dataset.mono = $('advanced-mono') && $('advanced-mono').checked ? '1' : '';
        vol.dataset.monitor = $('advanced-monitor') ? $('advanced-monitor').value : 'off';
      }
      if (which === 'mic' && $('mic-monitor') && $('advanced-monitor')) $('mic-monitor').value = $('advanced-monitor').value;
      if ($('advanced-audio')) $('advanced-audio').close();
      toast('Advanced audio saved.');
    });
  }
  const advancedClose = $('advanced-audio-close');
  if (advancedClose) advancedClose.addEventListener('click', () => $('advanced-audio').close());
  const exit = $('studio-exit');
  if (exit && !exit.dataset.bound) {
    exit.dataset.bound = '1';
    exit.addEventListener('click', async () => {
      const ok = await askConfirm('Exit', 'Exit Off-Brand Stream Tools? A live stream stops.');
      if (!ok) return;
      if (window.bc && window.bc.quit) await window.bc.quit();
      if ($('status')) $('status').textContent = 'Exit';
    });
  }
  const filtersClose = $('audio-filters-close');
  if (filtersClose && !filtersClose.dataset.bound) {
    filtersClose.dataset.bound = '1';
    filtersClose.addEventListener('click', () => { rememberMix(); $('audio-filters').close(); });
  }
  for (const id of ['mic-rnnoise', 'mic-gate', 'mic-comp']) wireSwitch(id);
  const vulkanCopy = $('vulkan-copy');
  if (vulkanCopy && !vulkanCopy.dataset.bound) {
    vulkanCopy.dataset.bound = '1';
    vulkanCopy.addEventListener('click', async () => {
      const text = ($('vulkan-launch') && $('vulkan-launch').textContent) || 'OB_VKCAPTURE=1 %command%';
      if (window.bc && window.bc.copyDiagnostics) await window.bc.copyDiagnostics(text);
      toast('Copied launch option');
    });
  }
  const alertVolume = $('alert-volume');
  if (alertVolume && !alertVolume.dataset.bound) {
    alertVolume.dataset.bound = '1';
    alertVolume.addEventListener('input', () => {
      if ($('alert-volume-read')) $('alert-volume-read').textContent = alertVolume.value;
    });
  }
  document.querySelectorAll('[data-widget]').forEach((button) => {
    if (button.dataset.bound) return;
    button.dataset.bound = '1';
    button.addEventListener('click', () => {
      const on = button.getAttribute('aria-pressed') !== 'true';
      button.dataset.user = '1';
      setWidget(button.dataset.widget, on);
    });
  });
  bindWidgetVoice();
  document.querySelectorAll('[data-widget-gear]').forEach((button) => {
    if (button.dataset.bound) return;
    button.dataset.bound = '1';
    button.addEventListener('click', () => {
      const dlg = $('widget-settings');
      if (!dlg) return;
      dlg.dataset.widget = button.dataset.widgetGear;
      try { dlg.showModal(); } catch { /* already open */ }
    });
  });
  const widgetClose = $('widget-settings-close');
  if (widgetClose && !widgetClose.dataset.bound) {
    widgetClose.dataset.bound = '1';
    widgetClose.addEventListener('click', () => $('widget-settings').close());
  }
  const gameHook = $('game-hook');
  if (gameHook && !gameHook.dataset.bound) {
    gameHook.dataset.bound = '1';
    gameHook.addEventListener('click', async () => {
      let plan = { mode: 'portal', note: 'No hook frames. The desktop window picker is the fallback.' };
      if (window.bc && window.bc.gameCapture) plan = await window.bc.gameCapture();
      const note = $('game-hook-note');
      if (note) note.textContent = plan.note || '';
      if (plan.mode === 'screen-crop') beginDesktopPick('screen');
      else if (plan.mode !== 'hook') beginDesktopPick('window');
      else toast(plan.note);
    });
  }
  if (!bindStudioChrome.clock) {
    bindStudioChrome.clock = setInterval(() => {
      const clock = $('status-clock');
      if (!clock) return;
      const start = state.liveAt || 0;
      const elapsed = start ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : 0;
      const hh = String(Math.floor(elapsed / 3600)).padStart(2, '0');
      const mm = String(Math.floor(elapsed / 60) % 60).padStart(2, '0');
      const ss = String(elapsed % 60).padStart(2, '0');
      clock.textContent = state.live ? hh + ':' + mm + ':' + ss : '00:00:00';
    }, 1000);
  }
  const sceneAdd = $('scene-add');
  if (sceneAdd && !sceneAdd.dataset.bound) {
    sceneAdd.dataset.bound = '1';
    sceneAdd.addEventListener('click', () => openSceneForm(null));
  }
  const sceneCancel = $('scene-cancel');
  if (sceneCancel) sceneCancel.addEventListener('click', () => { if ($('scene-form')) $('scene-form').hidden = true; });
  const form = $('scene-form');
  if (form && !form.dataset.bound) {
    form.dataset.bound = '1';
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const label = ($('scene-name') && $('scene-name').value.trim()) || 'Scene';
      const rows = state.sceneList || sceneStore();
      const id = form.dataset.id;
      if (id) {
        saveScenes(rows.map((row) => row.id === id ? { ...row, label } : row));
      } else {
        const made = { id: 's' + Date.now().toString(36), label, source: 'capture' };
        saveScenes(rows.concat(made));
        activateScene(made);
      }
      form.hidden = true;
      paintScenes();
      paintOverlayDesk();
    });
  }
}

async function runPreviewProbe(device) {
  if (device === 'test' || device === 'bgr') {
    state.source = 'test';
    paintScenes();
    await window.bc.watchPreview({ source: device });
    return;
  }
  state.source = 'capture';
  state.videoDevice = device;
  paintScenes();
  paintCaptureList();
  paintModes();
}

if (location.search.includes('stub=1') && !window.bc) {
  const scenes = {};
  window.bc = {
    overlayState: async () => ({ scenes, catalog: [], hosted: false, layout: { boxes: {} } }),
    overlaySave: async (body) => { if (body && body.scenes) Object.assign(scenes, body.scenes); return { ok: true, scenes }; },
    watchPreview: async () => ({ ok: true }),
    stopPreview() {},
    load: async () => ({
      machine: { captureDevices: [], audioDevices: [], session: { kind: 'wayland' }, screens: [], x11Windows: [], deviceMemory: { done: true, tip: true } },
      sinks: [{ id: 'kick', label: 'Kick' }],
      platforms: [],
      destinations: { platforms: [] },
      customs: [],
      outputs: [],
      report: { hardware: [], leftUnused: [] },
      sourceNotes: {},
      diagnostics: '',
      backgroundRemoval: { available: false },
      update: null,
      osTargets: [{ label: 'linux' }],
      platform: 'linux',
    }),
    streamInfo: async () => ({ status: 200, json: { platforms: {} } }),
    onStatus() {}, onPreviewFrame() {}, onOverlayFrame() {}, onUpdate() {}, onScreenHealth() {}, onDevices() {}, onDemo() {},
    openPreviewPort() {}, previewReport() {}, log() {}, painted() {},
    record: async () => ({ error: 'Add a picture before recording.' }),
    stopRecord: async () => ({ ok: true }),
    go: async () => { const err = new Error('Add a picture first.'); throw err; },
    outputSet: async () => ({ ok: true }),
    customAdd: async () => ({ ok: true, customs: [] }),
    copyDiagnostics: async () => ({ ok: true }),
    preflight: async () => ({ checks: [{ name: 'Encoder', status: 'pass', detail: 'Ready' }] }),
    quit() { const el = document.getElementById('status'); if (el) el.textContent = 'Exit'; return { ok: true }; },
    openObstcut() { window.__obstcutClicks = (window.__obstcutClicks || 0) + 1; return { ok: true }; },
  };
}
if (location.search.includes('studio=1')) {
  paintStudioFixture();
  if (location.search.includes('stub=1')) paintOverlayDesk();
  if (location.search.includes('wizard=1')) { state.memory.done = false; openWizard(); }
} else if (window.bc) boot();
else {
  const gap = document.getElementById('broadcast-gap');
  if (gap) gap.textContent = 'This page is not the desktop app, so capture stays off. Sign in on the account site for Dashboard. Nothing starts sending from here.';
}

function paintFixtureLayers() {
  const list = $('overlay-list');
  if (!list) return;
  list.textContent = '';
  for (const name of ['Gameplay', 'Face camera']) {
    const row = document.createElement('div');
    row.className = 'layer-row' + (name === 'Gameplay' ? ' on' : '');
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'layer-eye';
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'layer-name';
    label.textContent = name;
    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'layer-lock';
    row.append(eye, label, lock);
    list.appendChild(row);
  }
}

function paintStudioFixture() {
  bindStudioChrome();
  const gap = document.getElementById('broadcast-gap');
  if (gap) gap.hidden = true;
  const card = { path: '/dev/video6', friendly: 'MiraBox Video Capture', role: 'capture-card', selectable: true, stableId: 'usb:534d:2109:MB1', cardAudioId: 'pulse:mirabox', modes: [{ id: 'bgr60', label: '1080p 60fps BGR3 (emulated)', ffmpegFormat: 'bgr24', width: 1920, height: 1080, fps: 60, suggested: true, selectable: true }] };
  const cam = { path: '/dev/video4', friendly: 'HD Pro Webcam C920', role: 'camera', selectable: true, stableId: 'usb:046d:082d:C920', modes: [{ id: 'mj30', label: '1080p 30fps', ffmpegFormat: 'mjpeg', width: 1920, height: 1080, fps: 30, suggested: true, selectable: true }] };
  state.memory = { cardId: card.stableId, cameraId: cam.stableId, micId: 'pulse:snowball', done: true, tip: true };
  paintScenes();
  paintCapture({
    captureDevices: [card, cam, { path: '/dev/video2', friendly: 'Integrated Camera IR', role: 'camera', hidden: true, selectable: false, metadata: false }],
    deviceMemory: state.memory,
    audioDevices: [
      { id: 'pulse:mirabox', label: 'MiraBox audio', selectable: true, monitor: false },
      { id: 'pulse:snowball', label: 'Blue Snowball mic', selectable: true, monitor: false },
    ],
  });
  paintFaceList();
  paintFixtureLayers();
  if ($('status')) $('status').textContent = 'Idle';
  if ($('capture-note')) $('capture-note').textContent = 'MiraBox Video Capture connected - 1080p60';
  if (location.search.includes('scene=screen')) {
    const screen = (state.sceneList || []).find((row) => row.source === 'screen');
    if (screen) activateScene(screen);
  }
  if (location.search.includes('layered=1') && window.OffBrandSceneEdit) {
    state.source = 'window';
    state.sceneId = 'live';
    saveScenes([{ id: 'live', label: 'Live', source: 'window' }]);
    paintScenes();
    window.OffBrandSceneEdit.install({
      canvas: $('frame'),
      editor: $('overlay-editor'),
      list: $('overlay-list'),
      sceneId: () => 'window',
      faceOn: () => true,
      getLayers: () => [{ id: 'browser', kind: 'browser', name: 'OffBrandTools', x: 40, y: 40, w: 640, h: 200, visible: true, locked: false, keepAspect: true, crop: { l: 0, t: 0, r: 0, b: 0 } }],
      save: () => {},
      onSelect: (layer) => { if (layer) showProps(layer.kind === 'face' ? 'camera' : 'window'); },
    });
    const canvas = $('frame');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      canvas.width = 960;
      canvas.height = 540;
      ctx.fillStyle = '#1a2744';
      ctx.fillRect(0, 0, 960, 540);
      ctx.fillStyle = '#c9a227';
      ctx.fillRect(80, 160, 280, 180);
      ctx.fillStyle = '#222';
      ctx.fillRect(960 - 240 - 16, 540 - 135 - 16, 240, 135);
      ctx.fillStyle = '#8b5cf6';
      ctx.fillRect(960 - 240 - 16, 540 - 135 - 16, 240, 28);
    }
    const empty = $('empty-preview');
    if (empty) empty.hidden = true;
    if ($('preview-rate')) $('preview-rate').textContent = '30 fps';
    if ($('stage-scene')) $('stage-scene').textContent = 'Live';
    if (location.search.includes('menu=1')) {
      const openMenu = () => {
        const editor = $('overlay-editor');
        const box = editor && editor.querySelector('.layer-box');
        const rect = box ? box.getBoundingClientRect() : { left: 240, top: 220, width: 40, height: 40 };
        if (editor) editor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + Math.max(8, rect.width / 2), clientY: rect.top + Math.max(8, rect.height / 2) }));
      };
      requestAnimationFrame(() => requestAnimationFrame(openMenu));
    }
  }
  if (location.search.includes('stats=1')) {
    if ($('stat-fps')) $('stat-fps').textContent = '60';
    if ($('stat-dropped')) $('stat-dropped').textContent = '0';
    if ($('stat-lagged')) $('stat-lagged').textContent = '1';
    if ($('stat-bitrate')) $('stat-bitrate').textContent = '6000kbits/s';
    if ($('stat-cpu')) $('stat-cpu').textContent = '12%';
    if ($('stat-reconnects')) $('stat-reconnects').textContent = '1';
    if ($('status')) $('status').textContent = 'Reconnecting. Capture and the preview stay up.';
    const health = $('output-health');
    if (health) {
      const dot = document.createElement('i');
      dot.className = 'health-dot wait';
      dot.title = 'ingest: reconnecting';
      health.appendChild(dot);
    }
    const record = $('record-toggle');
    if (record) { record.setAttribute('aria-pressed', 'true'); record.textContent = 'Stop Recording'; }
  }
  if (location.search.includes('signal=1')) {
    const canvas = $('frame');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      const colors = ['#1d4ed8', '#dc2626', '#16a34a', '#eab308', '#9333ea', '#0ea5e9'];
      colors.forEach((color, i) => {
        ctx.fillStyle = color;
        ctx.fillRect(i * (canvas.width / colors.length), 0, canvas.width / colors.length, canvas.height);
      });
    }
    const empty = $('empty-preview');
    if (empty) empty.hidden = true;
    if ($('preview-rate')) $('preview-rate').textContent = '30 fps';
  }
  if (location.search.includes('studioMode=1')) {
    const btn = $('studio-mode');
    if (btn) btn.click();
    paintProgram();
  }
  if (location.search.includes('widgets=1')) {
    document.body.classList.add('shot-widgets');
    const alerts = document.querySelector('[data-widget="alerts"]');
    if (alerts) alerts.setAttribute('aria-pressed', 'true');
    const canvas = $('frame');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#111';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#8b5cf6';
      ctx.fillRect(80, 48, 420, 160);
      ctx.fillStyle = '#fff';
      ctx.font = '28px sans-serif';
      ctx.fillText('Alerts', 108, 140);
    }
    const empty = $('empty-preview');
    if (empty) empty.hidden = true;
    if ($('stage-scene')) $('stage-scene').textContent = 'Live';
  }
  if (location.search.includes('game=1')) {
    document.body.classList.add('shot-game');
    const dock = $('widget-dock');
    if (dock) dock.hidden = true;
    const layers = $('overlay-list');
    if (layers) layers.hidden = true;
    const card = document.querySelector('[data-props="card"]');
    const windowProps = document.querySelector('[data-props="window"]');
    if (card) card.hidden = true;
    if (windowProps) windowProps.hidden = false;
    const list = $('hooked-games');
    if (list) {
      const li = document.createElement('li');
      li.textContent = 'wine-game.exe';
      list.appendChild(li);
    }
  }
  if (location.search.includes('preflight=1')) {
    const list = $('preflight-list');
    if (list) {
      list.textContent = '';
      for (const row of [
        ['pass', 'Capture card: pass. 1920x1080 at 60 fps'],
        ['pass', 'Microphone: pass. Signal present.'],
        ['warn', 'Encoder: warn. Opened libx264 after NVENC did not open.'],
        ['pass', 'Recording disk: pass. 20.0 GB free.'],
        ['warn', 'Upload: warn. Upload was not measured.'],
        ['pass', 'Custom RTMP: pass. Handshake completed. Nothing was published.'],
      ]) {
        const li = document.createElement('li');
        li.dataset.status = row[0];
        li.textContent = row[1];
        list.appendChild(li);
      }
    }
    const dlg = $('preflight-dialog');
    if (dlg) dlg.setAttribute('open', '');
  }
  if (location.search.includes('screenError=1')) {
    state.source = 'screen';
    showScreenProblem('screen list timed out');
    const badge = $('screen-badge');
    if (badge) { badge.hidden = false; badge.textContent = 'Screen capture lost, reconnecting…'; }
  }
  if (location.search.includes('filters=1')) {
    if ($('mic-rnnoise')) $('mic-rnnoise').setAttribute('aria-pressed', 'true');
    if ($('mic-gate')) $('mic-gate').setAttribute('aria-pressed', 'true');
    if ($('mic-comp')) $('mic-comp').setAttribute('aria-pressed', 'true');
    const dlg = $('audio-filters');
    if (dlg) { try { dlg.showModal(); } catch { /* already open */ } }
  }
}
})();
