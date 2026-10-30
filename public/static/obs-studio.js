'use strict';
// Studio dashboard: OBS scene selector + audio mixer (obs-websocket v5, straight from this browser to OBS),
// uptime ticker and the top-bar Test alert button. Settings incl. password live ONLY in localStorage ('obs-ws').
(function () {
  const card = document.getElementById('obs-scenes'); const mixCard = document.getElementById('obs-audio');
  const $ = (sel, r = document) => r.querySelector(sel);
  // uptime
  const up = document.getElementById('studio-uptime');
  const two = (n) => String(n).padStart(2, '0');
  if (up) setInterval(() => { const s = Number(up.dataset.since); if (!s) { up.textContent = '--:--'; return; } const t = Math.max(0, Math.floor((Date.now() - s) / 1000)); up.textContent = (t >= 3600 ? Math.floor(t / 3600) + ':' : '') + two(Math.floor(t / 60) % 60) + ':' + two(t % 60); }, 1000);
  const tb = $('[data-studio-test]'); const tf = document.getElementById('test-tip');
  if (tb && tf) tb.addEventListener('click', () => tf.requestSubmit());
  if (!card || !window.ObsWs) return;

  const KEY = 'obs-ws', PREV = 'obs-ws-prev-mutes';
  let cfg = { host: 'localhost', port: 4455, password: '', auto: true, outputs: false };
  try { cfg = { ...cfg, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* ignore */ }
  const obs = new window.ObsWs();
  const form = $('[data-obs-set]', card), gear = $('[data-obs-gear]', card), grid = $('[data-obs-scenes]', card), help = $('[data-obs-help]', card);
  const stateEl = $('[data-obs-state]', card), dot = $('[data-obs-dot]', card), outs = $('[data-obs-out]', card);
  const sBtn = $('[data-obs-stream]', card), rBtn = $('[data-obs-record]', card);
  const nameTop = $('[data-obs-scene-name]');
  const mix = mixCard && $('[data-obs-mix]', mixCard), master = mixCard && $('[data-obs-master]', mixCard);
  let connected = false, wantOpen = false, retry = null, current = '', inputs = [];
  for (const k of ['host', 'port', 'password']) form.elements[k].value = cfg[k];
  form.elements.auto.checked = !!cfg.auto; form.elements.outputs.checked = !!cfg.outputs;
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { /* ignore */ } };
  gear.addEventListener('click', () => { const on = form.hidden; form.hidden = !on; gear.setAttribute('aria-expanded', String(on)); });
  const el = (t, p, kids) => { const n = document.createElement(t); Object.assign(n, p || {}); for (const k of kids || []) if (k) n.append(k); return n; };

  function setState(txt, cls, helpTxt) {
    stateEl.textContent = txt; dot.className = 'obs-dot ' + (cls || ''); dot.title = txt;
    if (helpTxt === undefined) return;
    help.hidden = !helpTxt; if (helpTxt) help.innerHTML = helpTxt;
  }
  const HELP = 'Can\u2019t reach OBS. In OBS: <b>Tools &gt; WebSocket Server Settings &gt; Enable WebSocket server</b>, then open the gear here and paste the port and password (<b>Show Connect Info</b>). OBS must run on this computer; if Chrome asks to allow local network access, click Allow.';
  function renderScenes(list) {
    grid.replaceChildren(...list.map((n) => { const b = el('button', { type: 'button', className: 'obs-scene' + (n === current ? ' on' : ''), textContent: n, title: 'Switch to ' + n }); b.dataset.scene = n; b.setAttribute('aria-pressed', String(n === current)); return b; }));
  }
  function markCurrent(n) {
    current = n; if (nameTop) nameTop.textContent = n || '\u2013';
    for (const b of grid.querySelectorAll('[data-scene]')) { const on = b.dataset.scene === n; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
  }
  async function loadScenes() { const r = await obs.call('GetSceneList'); current = r.currentProgramSceneName; renderScenes((r.scenes || []).slice().sort((a, b) => b.sceneIndex - a.sceneIndex).map((s) => s.sceneName)); markCurrent(current); }
  grid.addEventListener('click', (e) => { const b = e.target.closest('[data-scene]'); if (!b || !connected) return; obs.call('SetCurrentProgramScene', { sceneName: b.dataset.scene }).then(() => markCurrent(b.dataset.scene)).catch(() => {}); });

  // outputs
  const outState = { stream: false, record: false };
  function renderOut() { outs.hidden = !(connected && cfg.outputs); sBtn.textContent = outState.stream ? 'Stop stream' : 'Start stream'; sBtn.classList.toggle('live', outState.stream); rBtn.textContent = outState.record ? 'Stop recording' : 'Start recording'; rBtn.classList.toggle('live', outState.record); }
  async function loadOut() { try { outState.stream = !!(await obs.call('GetStreamStatus')).outputActive; outState.record = !!(await obs.call('GetRecordStatus')).outputActive; } catch { /* ignore */ } renderOut(); }
  sBtn.addEventListener('click', () => { if (outState.stream && !confirm('Stop the stream in OBS?')) return; obs.call(outState.stream ? 'StopStream' : 'StartStream').catch(() => {}); });
  rBtn.addEventListener('click', () => obs.call(outState.record ? 'StopRecord' : 'StartRecord').catch(() => {}));
  obs.on('StreamStateChanged', (d) => { outState.stream = !!d.outputActive; renderOut(); });
  obs.on('RecordStateChanged', (d) => { outState.record = !!d.outputActive; renderOut(); });

  // audio
  function renderMix() {
    if (!mix) return;
    if (!inputs.length) { mix.replaceChildren(el('li', { className: 'muted small', textContent: connected ? 'No audio sources in OBS.' : 'Audio sources show up here once OBS is connected.' })); }
    else mix.replaceChildren(...inputs.map((i) => { const sw = el('input', { type: 'checkbox', checked: !i.muted }); sw.setAttribute('role', 'switch'); sw.dataset.input = i.name; sw.setAttribute('aria-label', (i.muted ? 'Unmute ' : 'Mute ') + i.name);
      return el('li', { className: i.muted ? 'muted-src' : '' }, [el('span', { className: 'obs-src', textContent: i.name }), el('span', { className: 'obs-src-st', textContent: i.muted ? 'Muted' : 'On' }), el('label', { className: 'switch' }, [sw, el('span', { className: 'switch-label sr', textContent: i.name })])]); }));
    const all = inputs.length && inputs.every((i) => i.muted);
    if (master) { master.disabled = !connected || !inputs.length; master.setAttribute('aria-pressed', String(!!all)); master.classList.toggle('on', !!all); master.lastElementChild.textContent = all ? 'Stream audio muted \u00b7 Unmute' : 'Mute stream audio'; }
  }
  async function loadInputs() {
    const r = await obs.call('GetInputList'); const out = [];
    for (const i of r.inputs || []) { try { const m = await obs.call('GetInputMute', { inputName: i.inputName }); out.push({ name: i.inputName, muted: !!m.inputMuted }); } catch { /* not an audio source */ } }
    inputs = out.sort((a, b) => a.name.localeCompare(b.name)); renderMix();
  }
  if (mix) mix.addEventListener('change', (e) => { const sw = e.target.closest('[data-input]'); if (!sw) return; obs.call('SetInputMute', { inputName: sw.dataset.input, inputMuted: !sw.checked }).catch(() => renderMix()); });
  obs.on('InputMuteStateChanged', (d) => { const i = inputs.find((x) => x.name === d.inputName); if (i) { i.muted = !!d.inputMuted; renderMix(); } });
  for (const ev of ['InputCreated', 'InputRemoved', 'InputNameChanged']) obs.on(ev, () => loadInputs().catch(() => {}));
  if (master) master.addEventListener('click', async () => {
    const all = inputs.every((i) => i.muted);
    if (!all) { try { localStorage.setItem(PREV, JSON.stringify(Object.fromEntries(inputs.map((i) => [i.name, i.muted])))); } catch { /* ignore */ }
      await Promise.all(inputs.map((i) => obs.call('SetInputMute', { inputName: i.name, inputMuted: true }).catch(() => {}))); }
    else { let prev = {}; try { prev = JSON.parse(localStorage.getItem(PREV) || '{}'); } catch { /* ignore */ }
      await Promise.all(inputs.map((i) => obs.call('SetInputMute', { inputName: i.name, inputMuted: prev[i.name] === true }).catch(() => {}))); }
  });

  obs.on('CurrentProgramSceneChanged', (d) => markCurrent(d.sceneName));
  for (const ev of ['SceneListChanged', 'SceneCreated', 'SceneRemoved', 'SceneNameChanged']) obs.on(ev, () => loadScenes().catch(() => {}));
  obs.on('close', () => { connected = false; inputs = []; renderMix(); renderOut(); setState('OBS disconnected', 'warn', HELP); if (wantOpen) { clearTimeout(retry); retry = setTimeout(connect, 5000); } });

  async function connect() {
    clearTimeout(retry); wantOpen = true; setState('Connecting to OBS\u2026', 'warn');
    try {
      await obs.connect(`ws://${cfg.host.includes(':') && !cfg.host.startsWith('[') ? '[' + cfg.host + ']' : cfg.host}:${Number(cfg.port) || 4455}`, cfg.password);
      connected = true; setState('OBS connected', 'ok', ''); form.hidden = true; gear.setAttribute('aria-expanded', 'false');
      await Promise.all([loadScenes(), loadInputs(), loadOut()]);
    } catch (e) {
      connected = false; renderMix(); renderOut();
      setState(e.message === 'auth' ? 'Wrong OBS password' : 'OBS not reachable', 'err', e.message === 'auth' ? 'OBS rejected the password. In OBS: <b>Tools &gt; WebSocket Server Settings &gt; Show Connect Info</b>, copy the password into the gear here.' : HELP);
      if (e.message !== 'auth' && wantOpen) retry = setTimeout(connect, 15000);
    }
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); cfg = { host: (form.elements.host.value.trim() || 'localhost'), port: Number(form.elements.port.value) || 4455, password: form.elements.password.value, auto: form.elements.auto.checked, outputs: form.elements.outputs.checked }; save(); connect(); });
  for (const k of ['auto', 'outputs']) form.elements[k].addEventListener('change', () => { cfg[k] = form.elements[k].checked; save(); renderOut(); });
  $('[data-obs-disconnect]', card).addEventListener('click', () => { wantOpen = false; clearTimeout(retry); obs.disconnect(); connected = false; inputs = []; renderMix(); renderOut(); setState('OBS not connected', '', HELP.replace('Can\u2019t reach OBS. ', '')); });
  renderMix();
  if (cfg.auto) connect();
})();
