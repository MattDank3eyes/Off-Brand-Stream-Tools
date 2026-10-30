'use strict';
// Tiny mock obs-websocket v5 server (tests + screenshots). Scenes, audio inputs with mute, stream/record outputs, auth.
const crypto = require('crypto'); const { WebSocketServer } = require('ws');
const b64sha = (s) => crypto.createHash('sha256').update(s).digest('base64');
function startMockObs({ port = 0, password = 'secret-pass', scenes = ['Starting Soon', 'Just Chatting', 'Gameplay', 'BRB', 'Ending'], audio = ['Desktop Audio', 'Mic/Aux', 'Music'], video = ['Webcam'] } = {}) {
  const st = { scene: scenes[1], scenes: [...scenes], inputs: Object.fromEntries(audio.map((n) => [n, false])), video, stream: false, record: false, requests: [] };
  const wss = new WebSocketServer({ port, host: '127.0.0.1', handleProtocols: (p) => (p.has('obswebsocket.json') ? 'obswebsocket.json' : false) });
  const clients = new Set();
  const event = (eventType, eventData) => { for (const c of clients) c.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } })); };
  wss.on('connection', (ws) => {
    const salt = crypto.randomBytes(8).toString('base64'), challenge = crypto.randomBytes(8).toString('base64');
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1, ...(password ? { authentication: { salt, challenge } } : {}) } }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.op === 1) {
        if (password && m.d.authentication !== b64sha(b64sha(password + salt) + challenge)) return ws.close(4009, 'Authentication failed.');
        clients.add(ws); ws.on('close', () => clients.delete(ws)); return ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
      }
      if (m.op !== 6 || !clients.has(ws)) return;
      const { requestType: t, requestId, requestData: q = {} } = m.d; st.requests.push(t);
      let data = {}, ok = true, comment;
      if (t === 'GetSceneList') data = { currentProgramSceneName: st.scene, scenes: st.scenes.map((n, i) => ({ sceneName: n, sceneIndex: st.scenes.length - 1 - i })) };
      else if (t === 'SetCurrentProgramScene') { if (!st.scenes.includes(q.sceneName)) { ok = false; comment = 'No source was found'; } else { st.scene = q.sceneName; setTimeout(() => event('CurrentProgramSceneChanged', { sceneName: st.scene })); } }
      else if (t === 'GetInputList') data = { inputs: [...Object.keys(st.inputs), ...st.video].map((n) => ({ inputName: n, inputKind: 'x' })) };
      else if (t === 'GetInputMute') { if (!(q.inputName in st.inputs)) { ok = false; comment = 'not an audio input'; } else data = { inputMuted: st.inputs[q.inputName] }; }
      else if (t === 'SetInputMute' || t === 'ToggleInputMute') { if (!(q.inputName in st.inputs)) ok = false; else { st.inputs[q.inputName] = t === 'ToggleInputMute' ? !st.inputs[q.inputName] : !!q.inputMuted; data = { inputMuted: st.inputs[q.inputName] }; setTimeout(() => event('InputMuteStateChanged', { inputName: q.inputName, inputMuted: st.inputs[q.inputName] })); } }
      else if (t === 'GetStreamStatus') data = { outputActive: st.stream };
      else if (t === 'GetRecordStatus') data = { outputActive: st.record };
      else if (/^(Start|Stop)(Stream|Record)$/.test(t)) { const on = t.startsWith('Start'); const k = t.endsWith('Stream') ? 'stream' : 'record'; st[k] = on; setTimeout(() => event(k === 'stream' ? 'StreamStateChanged' : 'RecordStateChanged', { outputActive: on })); }
      else { ok = false; comment = 'unknown request'; }
      ws.send(JSON.stringify({ op: 7, d: { requestType: t, requestId, requestStatus: { result: ok, code: ok ? 100 : 600, ...(comment ? { comment } : {}) }, responseData: data } }));
    });
  });
  return new Promise((r) => wss.on('listening', () => r({ port: wss.address().port, state: st, event, close: () => new Promise((d) => { for (const c of wss.clients) c.terminate(); wss.close(d); }) })));
}
module.exports = { startMockObs };
if (require.main === module) startMockObs({ port: Number(process.argv[2]) || 4455, password: process.argv[3] || '' }).then((m) => console.log('mock OBS on', m.port));
