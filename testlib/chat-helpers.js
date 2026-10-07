'use strict';
// Helpers for the chat tests (kept separate from testlib/helpers.js).
const WebSocket = require('ws');
const { createMockKick } = require('../scripts/mock-kick');

function chatSocket(app, token, { role = 'chat', tts, voices } = {}) {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ role }); if (tts !== undefined) q.set('tts', tts ? '1' : '0');
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/chat/${token}?${q}`); const msgs = [];
    ws.on('message', (d) => { try { msgs.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
    ws.on('open', () => {
      if (voices !== undefined) ws.send(JSON.stringify({ type: 'hello', voices }));
      resolve({ ws, msgs, of: (t) => msgs.filter((m) => m.type === t), chat: () => msgs.filter((m) => m.type === 'msg').map((m) => m.msg), send: (o) => ws.send(JSON.stringify(o)), close: () => ws.close() });
    });
    ws.on('error', reject);
    ws.on('unexpected-response', (req, res) => reject(Object.assign(new Error('ws rejected ' + res.statusCode), { status: res.statusCode })));
  });
}

async function startMockKick(opts) {
  const m = createMockKick(opts);
  await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  m.url = `http://127.0.0.1:${m.server.address().port}`;
  return m;
}
const kickCfg = (m, extra = {}) => ({ kickClientId: 'mock-client', kickClientSecret: 'mock-secret', kickRedirectUri: 'http://127.0.0.1:1/auth/kick/callback', kickApiBase: m.url, kickIdBase: m.url, kickViewerPollSec: 0.2, ...extra });

// Run the whole OAuth dance: app -> mock id.kick.com -> app callback. Returns the final callback response.
async function connectKick(U, form = {}) {
  const r1 = await U.settings('/settings/kick/connect', form);
  if (r1.status !== 303) throw new Error('connect: ' + r1.status + ' ' + r1.text.slice(0, 300));
  const r2 = await fetch(r1.location, { redirect: 'manual' });
  if (r2.status !== 302) throw new Error('authorize: ' + r2.status + ' ' + (await r2.text()));
  const back = new URL(r2.headers.get('location'));
  return { authorizeUrl: new URL(r1.location), callback: await U.client.get(back.pathname + back.search), back };
}

module.exports = { chatSocket, startMockKick, kickCfg, connectKick };
