'use strict';
// OBS scene selector / audio client (public/static/obs-ws.js) against a mock obs-websocket v5 server.
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const path = require('path'); const vm = require('vm');
const WS = require('ws'); const { startMockObs } = require('../testlib/mock-obs');
const views = require('../src/views');
function client() {
  const g = { WebSocket: WS, crypto: globalThis.crypto, TextEncoder, btoa, setTimeout, Promise, JSON, Map, Uint8Array, String, Error };
  g.window = g; vm.createContext(g); vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/static/obs-ws.js'), 'utf8'), g);
  return new g.ObsWs();
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('obs-ws: auth, scene list, switch + live event, audio mute + events, outputs', async () => {
  const m = await startMockObs({ password: 'pw123' });
  const obs = client(); const seen = [];
  obs.on('CurrentProgramSceneChanged', (d) => seen.push(['scene', d.sceneName]));
  obs.on('InputMuteStateChanged', (d) => seen.push(['mute', d.inputName, d.inputMuted]));
  try {
    await obs.connect(`ws://127.0.0.1:${m.port}`, 'pw123');
    const list = await obs.call('GetSceneList');
    assert.strictEqual(list.currentProgramSceneName, 'Just Chatting');
    assert.deepStrictEqual(list.scenes.slice().sort((a, b) => b.sceneIndex - a.sceneIndex).map((s) => s.sceneName)[0], 'Starting Soon');
    await obs.call('SetCurrentProgramScene', { sceneName: 'Gameplay' });
    assert.strictEqual(m.state.scene, 'Gameplay');
    m.event('CurrentProgramSceneChanged', { sceneName: 'BRB' }); await wait(50);
    assert.ok(seen.some((x) => x[0] === 'scene' && x[1] === 'BRB'));
    const inputs = (await obs.call('GetInputList')).inputs.map((i) => i.inputName);
    const audio = []; for (const n of inputs) { try { audio.push([n, (await obs.call('GetInputMute', { inputName: n })).inputMuted]); } catch { /* video */ } }
    assert.deepStrictEqual(audio.map((a) => a[0]), ['Desktop Audio', 'Mic/Aux', 'Music']);
    await obs.call('SetInputMute', { inputName: 'Mic/Aux', inputMuted: true }); await wait(50);
    assert.strictEqual(m.state.inputs['Mic/Aux'], true);
    assert.ok(seen.some((x) => x[0] === 'mute' && x[1] === 'Mic/Aux' && x[2] === true));
    await obs.call('ToggleInputMute', { inputName: 'Music' }); assert.strictEqual(m.state.inputs.Music, true);
    await assert.rejects(obs.call('SetCurrentProgramScene', { sceneName: 'Nope' }));
    await obs.call('StartStream'); assert.strictEqual((await obs.call('GetStreamStatus')).outputActive, true);
  } finally { obs.disconnect(); await m.close(); }
});

test('obs-ws: wrong password is rejected as auth', async () => {
  const m = await startMockObs({ password: 'right' });
  try { await assert.rejects(client().connect(`ws://127.0.0.1:${m.port}`, 'wrong'), /auth/); } finally { await m.close(); }
});

test('dashboard HTML: studio bar, scene selector with gear, audio card; CSP allows only local OBS ws', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/views.js'), 'utf8');
  for (const s of ['studio-top', 'data-obs-gear', 'data-obs-scenes', 'data-obs-master', 'Mute stream audio', 'WebSocket Server Settings', 'obs-studio.js']) assert.ok(src.includes(s), s);
  assert.ok(views.dashboardPage);
  const pages = fs.readFileSync(path.join(__dirname, '../src/routes/pages.js'), 'utf8');
  assert.ok(pages.includes("connect: ['ws://localhost:*', 'ws://127.0.0.1:*']"));
  const js = fs.readFileSync(path.join(__dirname, '../public/static/obs-studio.js'), 'utf8');
  assert.ok(!/fetch\([^)]*password/.test(js), 'OBS password never sent to our server');
});
