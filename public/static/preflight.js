'use strict';
// Pre-flight checklist. It stays hidden on the website, where window.bc is absent.
(function () {
  function ensureDialog() {
    let dlg = document.getElementById('preflight-dialog');
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'preflight-dialog';
    const title = document.createElement('h2');
    title.textContent = 'Pre-flight';
    const note = document.createElement('p');
    note.className = 'fine';
    note.textContent = 'This does not go live and does not publish a stream.';
    const list = document.createElement('ul');
    list.id = 'preflight-list';
    const close = document.createElement('button');
    close.type = 'button';
    close.id = 'preflight-close';
    close.textContent = 'Close';
    close.addEventListener('click', () => dlg.close());
    dlg.append(title, note, list, close);
    document.body.appendChild(dlg);
    return dlg;
  }
  function paint(report) {
    const list = document.getElementById('preflight-list');
    if (!list) return;
    list.textContent = '';
    for (const row of (report && report.items) || []) {
      const li = document.createElement('li');
      li.dataset.status = row.status;
      li.textContent = row.name + ': ' + row.status + '. ' + row.detail + (row.fix ? ' ' + row.fix : '');
      list.appendChild(li);
    }
  }
  function selected(id) {
    const el = document.getElementById(id);
    if (!el || !el.value) return null;
    const option = el.selectedOptions && el.selectedOptions[0];
    return { id: el.value, name: option ? option.textContent : el.value, path: el.value };
  }
  function payload() {
    const devices = [];
    const card = selected('capture-select');
    const camera = selected('camera-select');
    if (card) devices.push({ ...card, width: 1920, height: 1080, fps: 60, wantedFps: 60 });
    if (camera) devices.push({ ...camera, width: 1920, height: 1080, fps: 30, wantedFps: 30 });
    const micEl = document.getElementById('mic-audio');
    const mics = micEl && micEl.value ? [{ id: micEl.value, name: micEl.selectedOptions[0] ? micEl.selectedOptions[0].textContent : 'Microphone', signal: false }] : [];
    const outputs = [];
    const url = document.getElementById('rtmp-url');
    const key = document.getElementById('rtmp-key');
    const kbps = document.getElementById('video-kbps');
    if (url && url.value && key && key.value) {
      outputs.push({ id: 'custom-1', label: 'Custom RTMP', url: url.value, key: key.value, videoKbps: Number(kbps && kbps.value) || 2500, audioKbps: 160 });
    }
    const url2 = document.getElementById('rtmp-url-2');
    const key2 = document.getElementById('rtmp-key-2');
    if (url2 && url2.value && key2 && key2.value) {
      outputs.push({ id: 'custom-2', label: 'Second custom RTMP', url: url2.value, key: key2.value, videoKbps: Number(kbps && kbps.value) || 2500, audioKbps: 160 });
    }
    return { devices, mics, outputs, recordDir: '.' };
  }
  async function run() {
    const dlg = ensureDialog();
    try { dlg.showModal(); } catch { /* already open */ }
    if (!window.bc || !window.bc.preflight) {
      paint({ items: [{ name: 'Desktop app', status: 'fail', detail: 'Pre-flight runs in the desktop app.', fix: '' }] });
      return;
    }
    paint({ items: [{ name: 'Pre-flight', status: 'warn', detail: 'Checking devices and outputs.', fix: '' }] });
    try {
      paint(await window.bc.preflight(payload()));
    } catch (err) {
      paint({ items: [{ name: 'Pre-flight', status: 'fail', detail: err && err.message ? err.message : 'The check stopped.', fix: '' }] });
    }
  }
  function bind(id) {
    const button = document.getElementById(id);
    if (!button || button.dataset.bound) return;
    button.dataset.bound = '1';
    if (window.bc && window.bc.preflight) button.hidden = false;
    button.addEventListener('click', () => { run(); });
  }
  bind('preflight');
  bind('dash-preflight');
  const close = document.getElementById('preflight-close');
  if (close && !close.dataset.bound) {
    close.dataset.bound = '1';
    close.addEventListener('click', () => {
      const dlg = document.getElementById('preflight-dialog');
      if (dlg) dlg.close();
    });
  }
})();
