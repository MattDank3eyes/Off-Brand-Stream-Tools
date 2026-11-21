'use strict';
// Read-only Program on the dashboard. It paints the encode preview the
// broadcaster is already sending. It does not open a camera, a capture card,
// or the screen portal, and it does not add sources.
(function () {
  if (!window.bc || !window.bc.onPreviewFrame) return;
  const card = document.getElementById('program-card');
  const canvas = document.getElementById('program-preview');
  const empty = document.getElementById('program-empty');
  const rate = document.getElementById('program-rate');
  if (!card || !canvas) return;
  card.hidden = false;
  const api = window.OffBrandPreview;
  const received = [];
  const painted = [];
  let framesPainted = 0;
  let liveSince = 0;
  let live = false;
  const fps = (marks) => {
    const now = Date.now();
    while (marks.length && marks[0] < now - 1000) marks.shift();
    return marks.length;
  };
  const two = (n) => String(n).padStart(2, '0');
  function showEmpty(on) {
    if (empty) empty.hidden = !on;
    if (!on) return;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (rate) rate.textContent = 'Not live';
  }
  showEmpty(true);
  setInterval(() => {
    const el = document.getElementById('prog-timer');
    if (!el) return;
    if (!liveSince) { el.textContent = '--:--'; return; }
    const t = Math.max(0, Math.floor((Date.now() - liveSince) / 1000));
    el.textContent = (t >= 3600 ? Math.floor(t / 3600) + ':' : '') + two(Math.floor(t / 60) % 60) + ':' + two(t % 60);
  }, 1000);

  function report() {
    if (rate) rate.textContent = `receiving ${fps(received)} fps · painted ${fps(painted)} fps`;
    const now = Date.now();
    if (now - (report.sampledAt || 0) < 1000) return;
    report.sampledAt = now;
    const pixels = api && api.sampleCanvas ? api.sampleCanvas(canvas) : {};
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
    if (!live || !frame || !frame.program || !frame.jpeg) return;
    received.push(Date.now());
    showEmpty(false);
    if (!api) return;
    const drawn = await api.applyPreviewFrame({ jpeg: frame.jpeg, source: 'program', sample: false }, { canvas });
    if (drawn && drawn.drawn) {
      painted.push(Date.now());
      framesPainted += 1;
    }
    report();
  });
  if (window.bc.openPreviewPort) window.bc.openPreviewPort();

  function bindOutputs(rows) {
    for (const id of ['dash-output-rows', 'prog-output-rows', 'output-rows']) {
      const box = document.getElementById(id);
      if (!box) continue;
      if (rows && rows.length && !box.querySelector('.output-row')) {
        for (const row of rows) {
          const el = document.createElement('div');
          el.className = 'output-row';
          el.dataset.output = row.id;
          el.innerHTML = '<button type="button" class="switch" data-output-toggle="' + row.id + '" aria-label="' + row.label + '"><i></i></button><span class="output-name"></span><span class="output-state"></span>';
          box.appendChild(el);
        }
      }
      for (const el of box.querySelectorAll('.output-row')) {
        if (!el.dataset.bound) {
          el.dataset.bound = '1';
          const flip = () => {
            const tog = el.querySelector('[data-output-toggle]');
            if (!tog) return;
            const on = tog.getAttribute('aria-pressed') !== 'true';
            tog.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (!window.bc || !window.bc.outputSet) return;
            window.bc.outputSet(el.dataset.output, on).then((res) => {
              if (!res || res.ok !== false) return;
              tog.setAttribute('aria-pressed', on ? 'false' : 'true');
            }).catch(() => {
              tog.setAttribute('aria-pressed', on ? 'false' : 'true');
            });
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
  ].map((row) => Object.assign({ enabled: true, state: 'off', resolution: '' }, row));
  bindOutputs(DEFAULT_OUTPUTS);

  const go = document.getElementById('prog-go');
  if (go) go.addEventListener('click', async () => {
    if (!live) {
      showEmpty(true);
      return;
    }
    await window.bc.stop();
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
    const on = !!(s && s.phase === 'live');
    if (on && !liveSince) liveSince = Date.now();
    if (!on) {
      liveSince = 0;
      showEmpty(true);
    }
    live = on;
    if (go) go.textContent = on ? 'End Stream' : 'Go Live';
    bindOutputs(s && s.outputs);
    const note = document.getElementById('dash-outputs');
    if (note && s && s.outputs) {
      const names = s.outputs.filter((row) => row.state === 'live').map((row) => row.label);
      note.textContent = names.length ? names.join(', ') + ' live.' : 'No output is live.';
    }
  });
})();
