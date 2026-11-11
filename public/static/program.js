'use strict';
// Desktop program panel on the existing dashboard. It paints the same preview
// frames Broadcast already receives. It does not open the capture card again.
(function () {
  if (!window.bc || !window.bc.onPreviewFrame) return;
  const card = document.getElementById('program-card');
  const canvas = document.getElementById('program-preview');
  const rate = document.getElementById('program-rate');
  if (!card || !canvas) return;
  card.hidden = false;
  const api = window.OffBrandPreview;
  const received = [];
  const painted = [];
  let framesPainted = 0;
  let liveSince = 0;
  let overlay = null;
  const fps = (marks) => {
    const now = Date.now();
    while (marks.length && marks[0] < now - 1000) marks.shift();
    return marks.length;
  };
  const two = (n) => String(n).padStart(2, '0');
  setInterval(() => {
    const el = document.getElementById('prog-timer');
    if (!el) return;
    if (!liveSince) { el.textContent = '--:--'; return; }
    const t = Math.max(0, Math.floor((Date.now() - liveSince) / 1000));
    el.textContent = (t >= 3600 ? Math.floor(t / 3600) + ':' : '') + two(Math.floor(t / 60) % 60) + ':' + two(t % 60);
  }, 1000);

  function report() {
    const pixels = api && api.sampleCanvas ? api.sampleCanvas(canvas) : {};
    if (rate) rate.textContent = `receiving ${fps(received)} fps · painted ${fps(painted)} fps`;
    if (window.bc.previewReport) {
      window.bc.previewReport({
        view: 'dashboard',
        framesPainted,
        receivingFps: fps(received),
        paintedFps: fps(painted),
        nonBlackPixelPercent: pixels.nonBlackPixelPercent || 0,
        averageLuma: pixels.averageLuma || 0,
      });
    }
  }

  window.bc.onPreviewFrame(async (frame) => {
    received.push(Date.now());
    if (frame && frame.overlayBase64) overlay = frame;
    const merged = Object.assign({}, frame || {});
    if (overlay && !merged.overlayBase64) {
      merged.overlayBase64 = overlay.overlayBase64;
      merged.overlayWidth = overlay.overlayWidth;
      merged.overlayHeight = overlay.overlayHeight;
    }
    if (!api) return;
    const sceneApi = window.OffBrandSceneEdit;
    if (sceneApi) {
      merged.programBox = sceneApi.programBox();
      merged.faceBox = sceneApi.faceBox();
    }
    const drawn = await api.applyPreviewFrame(merged, { canvas });
    if (drawn && drawn.drawn) {
      painted.push(Date.now());
      framesPainted += 1;
    }
    report();
  });
  if (window.bc.openPreviewPort) window.bc.openPreviewPort();

  let machine = null;
  let source = 'capture';
  let videoDevice = '';
  let modeId = '';
  let faceDevice = '';
  let faceModeId = '';
  let faceCutout = false;
  let cardAudio = '';
  let micAudio = '';
  let cardMuted = false;
  let micMuted = false;
  let live = false;
  let allowSoftware = false;

  function scenes() {
    const box = document.getElementById('prog-scenes');
    if (!box || !machine) return;
    const rows = [
      { id: 'capture', label: 'Capture card' },
      { id: 'camera', label: 'Camera' },
      { id: 'screen', label: 'Screen' },
      { id: 'window', label: 'Window' },
      { id: 'test', label: 'Test media' },
    ];
    box.textContent = '';
    const addLabel = document.createElement('p');
    addLabel.className = 'muted small';
    addLabel.textContent = 'Add source';
    box.appendChild(addLabel);
    for (const scene of rows) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'obs-scene' + (scene.id === source ? ' on' : '');
      b.textContent = scene.label;
      b.addEventListener('click', () => {
        source = scene.id;
        scenes();
        if (source === 'capture' && videoDevice && modeId) window.bc.watchPreview(payload());
        else if (source === 'test') window.bc.watchPreview({ source: 'test' }).catch(() => {});
      });
      box.appendChild(b);
    }
    const editor = document.getElementById('program-editor');
    if (editor && editor._sceneEdit) editor._sceneEdit.refresh();
    if (window.bc && window.bc.overlayState) {
      window.bc.overlayState().then((info) => {
        if (!info || !info.catalog) return;
        const url = document.createElement('input');
        url.type = 'url';
        url.placeholder = 'Browser source URL';
        url.setAttribute('aria-label', 'Browser source URL');
        const browser = document.createElement('button');
        browser.type = 'button';
        browser.className = 'obs-scene';
        browser.textContent = 'Browser Source';
        browser.addEventListener('click', () => {
          if (!url.value || !window.bc.overlaySave) return;
          const scenes = info.scenes || {};
          const layers = (scenes.capture || []).slice();
          layers.push({ id: 'L' + Date.now().toString(36), kind: 'browser', name: 'Browser source', url: url.value, x: 0, y: 0, w: 1920, h: 1080, opacity: 1, visible: true, volume: 100, muted: false });
          scenes.capture = layers;
          window.bc.overlaySave({ scene: 'capture', scenes });
        });
        box.append(url, browser);
        for (const item of info.catalog) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'obs-scene';
          b.textContent = 'Off-Brand ' + item.name;
          b.addEventListener('click', () => {
            const scenes = info.scenes || {};
            const layers = (scenes.capture || []).slice();
            layers.push({ id: 'L' + Date.now().toString(36), kind: 'builtin', builtinId: item.id, name: item.name, url: item.url, x: 0, y: 0, w: 1920, h: 1080, opacity: 1, visible: true, volume: 100 });
            scenes.capture = layers;
            window.bc.overlaySave({ scene: 'capture', scenes });
          });
          box.appendChild(b);
        }
      }).catch(() => {});
    }
  }

  function payload() {
    return {
      source,
      sinks: ['kick', 'rumble', 'twitch', 'x', 'youtube'],
      videoDevice, modeId, faceDevice, faceModeId, faceCutout,
      cardAudio, micAudio, cardMuted, micMuted,
      cardVolume: 100, micVolume: 100, muted: false, allowSoftware,
      desktop: null,
    };
  }

  function mixer() {
    const list = document.getElementById('prog-mix');
    if (!list || !machine) return;
    const audio = (machine.audioDevices || []).filter((d) => d.selectable && !d.monitor);
    list.textContent = '';
    for (const row of [
      { key: 'card', label: 'Capture-card audio' },
      { key: 'mic', label: 'Microphone' },
    ]) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'obs-src';
      name.textContent = row.label;
      const meter = document.createElement('span');
      meter.className = 'meter';
      meter.id = `prog-${row.key}-meter`;
      const bar = document.createElement('span');
      meter.appendChild(bar);
      const mute = document.createElement('button');
      mute.type = 'button';
      mute.className = 'obs-master';
      mute.textContent = 'Mute';
      mute.addEventListener('click', () => {
        if (row.key === 'card') cardMuted = !cardMuted;
        else micMuted = !micMuted;
        mute.classList.toggle('on', row.key === 'card' ? cardMuted : micMuted);
        mute.textContent = (row.key === 'card' ? cardMuted : micMuted) ? 'Muted' : 'Mute';
      });
      li.append(name, meter, mute);
      list.appendChild(li);
    }
    if (!audio.length) {
      const li = document.createElement('li');
      li.className = 'muted small';
      li.textContent = 'No microphone was listed.';
      list.appendChild(li);
    }
  }

  window.bc.load().then((info) => {
    machine = info.machine || {};
    allowSoftware = !info.hardwareChosen;
    const devices = machine.captureDevices || [];
    const card = devices.find((d) => d.selectable && d.role === 'capture-card') || devices.find((d) => d.selectable);
    const face = devices.find((d) => d.selectable && d.role === 'camera' && (!card || d.path !== card.path));
    if (card) {
      videoDevice = card.path;
      const mode = (card.modes || []).find((m) => m.suggested) || (card.modes || [])[0];
      modeId = mode ? mode.id : '';
      cardAudio = card.cardAudioId || '';
    }
    if (face) {
      faceDevice = face.path;
      const mode = (face.modes || []).find((m) => m.suggested) || (face.modes || [])[0];
      faceModeId = mode ? mode.id : '';
    }
    const usable = (machine.audioDevices || []).filter((d) => d.selectable && !d.monitor && d.id !== cardAudio);
    micAudio = usable.length ? usable[0].id : '';
    scenes();
    mixer();
    mountSceneEditor();
    if (!info.previewing && !info.live && source === 'capture' && videoDevice && modeId) window.bc.watchPreview(payload()).catch(() => {});
  }).catch(() => {});

  function mountSceneEditor() {
    if (!window.OffBrandSceneEdit || !window.bc.overlayState) return;
    window.bc.overlayState().then((info) => {
      if (!info || info.error) return;
      window.OffBrandSceneEdit.install({
        canvas,
        editor: document.getElementById('program-editor'),
        list: document.getElementById('prog-layers'),
        sceneId: () => source,
        faceOn: () => !!faceDevice && faceDevice !== videoDevice,
        getLayers: () => (info.scenes && info.scenes[source]) || [],
        save: (next) => {
          const scenes = info.scenes || {};
          scenes[source] = next;
          info.scenes = scenes;
          window.bc.overlaySave({ scene: source, scenes });
        },
      });
    }).catch(() => {});
  }

  function bindOutputs(rows) {
    for (const id of ['dash-output-rows', 'prog-output-rows', 'output-rows']) {
      const box = document.getElementById(id);
      if (!box) continue;
      if (rows && rows.length && !box.querySelector('.output-row')) {
        for (const row of rows) {
          const el = document.createElement('div');
          el.className = 'output-row';
          el.dataset.output = row.id;
          el.innerHTML = '<button type="button" class="switch" data-output-toggle="' + row.id + '" aria-label="' + row.label + '"><i></i></button><span class="output-name"></span><span class="output-state"></span><button type="button" class="secondary small" data-output-act="' + row.id + '"></button>';
          box.appendChild(el);
        }
      }
      for (const el of box.querySelectorAll('.output-row')) {
        if (!el.dataset.bound) {
          el.dataset.bound = '1';
          const flip = () => {
            const tog = el.querySelector('[data-output-toggle]');
            const on = tog.getAttribute('aria-pressed') !== 'true';
            tog.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (window.bc && window.bc.outputSet) window.bc.outputSet(el.dataset.output, on).catch(() => {});
          };
          const tog = el.querySelector('[data-output-toggle]');
          const act = el.querySelector('[data-output-act]');
          if (tog) tog.addEventListener('click', flip);
          if (act) act.addEventListener('click', flip);
        }
        const row = (rows || []).find((item) => item.id === el.dataset.output);
        if (!row) continue;
        const name = el.querySelector('.output-name');
        if (name) name.textContent = row.label;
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

  const DEFAULT_OUTPUTS = [
    { id: 'antislave', label: 'AntiSlave' },
    { id: 'custom-1', label: 'Custom RTMP' },
    { id: 'custom-2', label: 'Custom RTMP 2' },
    { id: 'kick', label: 'Kick' },
    { id: 'rumble', label: 'Rumble' },
    { id: 'twitch', label: 'Twitch' },
    { id: 'x', label: 'X' },
    { id: 'youtube', label: 'YouTube' },
  ].map((row) => Object.assign({ enabled: true, state: 'off' }, row));
  bindOutputs(DEFAULT_OUTPUTS);

  const go = document.getElementById('prog-go');
  if (go) go.addEventListener('click', async () => {
    if (live) { await window.bc.stop(); return; }
    try { await window.bc.go(payload()); } catch (e) { rate.textContent = e && e.message ? e.message : 'Send did not start.'; }
  });
  if (window.bc.onStatus) window.bc.onStatus((s) => {
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const stats = (s && s.stats) || {};
    if (s && s.phase === 'live') {
      set('prog-bitrate', stats.bitrate || '—');
      set('prog-fps', stats.fps == null ? '—' : Number(stats.fps).toFixed(1));
      set('prog-dropped', stats.dropped == null ? '—' : String(stats.dropped));
      set('prog-cpu', s.cpu && s.cpu.percent != null ? `${s.cpu.percent}%` : '—');
    }
    const on = s.phase === 'live';
    if (on && !liveSince) liveSince = Date.now();
    if (!on) liveSince = 0;
    live = on;
    if (go) go.textContent = on ? 'End Stream' : 'Go Live';
    bindOutputs(s && s.outputs);
    const note = document.getElementById('dash-outputs');
    if (note && s && s.outputs) {
      const live = s.outputs.filter((row) => row.state === 'live').map((row) => row.label);
      note.textContent = live.length ? live.join(', ') + ' live.' : 'No output is live.';
    }
    if (s.levels) {
      for (const key of ['card', 'mic']) {
        const bar = document.querySelector(`#prog-${key}-meter > span`);
        const db = s.levels[key];
        if (bar && typeof db === 'number') bar.style.width = `${Math.max(0, Math.min(100, (db + 60) * (100 / 60)))}%`;
      }
    }
  });
})();
