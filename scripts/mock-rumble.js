#!/usr/bin/env node
'use strict';
// Local mock of Rumble's Live Stream API (v1.1 shape from rumble.support/help/how-to-use-rumble-s-live-stream-api).
// NOT Rumble: fake data only, fake key. Use it to try the poller without going live.
//
//   node scripts/mock-rumble.js [--port 9099] [--key mockkey] [--auto 8]
//   then start the app with RUMBLE_ALLOW_LOOPBACK=1 and paste into Settings -> Rumble:
//                  http://127.0.0.1:9099/-livestream-api/get-data?key=mockkey
//                  RUMBLE_POLL_INTERVAL_SEC=1        (allowed < 5 s only for loopback URLs)
//
// API:   GET  /-livestream-api/get-data?key=<key>        (403 on wrong key)
// Control (POST/GET, query params):
//   /mock/rant?user=A&cents=500&text=hi     add a rant        /mock/chat?user=A&text=!tts hello   add a chat message
//   /mock/live  /mock/offline               toggle is_live (offline => "livestreams": [])
//   /mock/fail?code=500&n=3                 next n API requests fail with that HTTP code (n omitted = until /mock/ok)
//   /mock/ok   /mock/reset                  clear failure / wipe all items and go offline
// --auto N adds a random chat message every N seconds and a rant every ~4th tick.
const http = require('http');

const iso = (d = new Date()) => d.toISOString().replace(/\.\d+Z$/, '+00:00');   // e.g. 2023-09-18T17:51:08+00:00

function createMockRumble({ key = 'mockkey', startLive = true, seedHistory = true } = {}) {
  const state = { live: startLive, chat: [], rants: [], failCode: 0, failLeft: 0, hits: 0, streamId: 'abc123' };
  const badges = ['premium'];
  function addChat(username, text, createdOn = iso()) {
    state.chat.push({ username, badges, text, created_on: createdOn });
    if (state.chat.length > 50) state.chat.shift();               // real API caps at 50
  }
  function addRant(username, cents, text, createdOn = iso()) {
    const d = new Date(createdOn);
    state.rants.push({ username, badges, text, created_on: createdOn, expires_on: iso(new Date(d.getTime() + 120000)), amount_cents: cents, amount_dollars: cents / 100 });
    if (state.rants.length > 50) state.rants.shift();
  }
  function reset() { state.chat = []; state.rants = []; state.live = false; state.failCode = 0; state.failLeft = 0; }
  if (seedHistory) {
    const t = Date.now();
    addChat('OldViewer1', 'old message before we connected', iso(new Date(t - 600000)));
    addChat('OldViewer2', '!tts old tts that must not replay', iso(new Date(t - 590000)));
    addRant('OldTipper', 1000, 'old rant that must not replay', iso(new Date(t - 580000)));
  }
  function body() {
    const last = (a) => (a.length ? a[a.length - 1] : null);
    const base = {
      now: Math.floor(Date.now() / 1000), type: 'user', user_id: 'MOCK1', channel_id: null, since: null, max_num_results: 50,
      followers: { num_followers: 165, num_followers_total: 362, latest_follower: { username: 'UserNameA', followed_on: '2023-09-17T20:43:56-04:00' }, recent_followers: [] },
      subscribers: { num_subscribers: 5, latest_subscriber: { username: 'UserNameD', user: 'UserNameD', amount_cents: 500, amount_dollars: 5, subscribed_on: '2023-09-15T21:03:05+00:00' }, recent_subscribers: [] },
      gifted_subs: { num_gifted_subs: 0, latest_gifted_sub: null, recent_gifted_subs: [] },
      livestreams: [],
    };
    if (state.live) {
      base.livestreams.push({
        id: state.streamId, title: 'Mock Live Stream', created_on: '2023-09-18T17:51:19+00:00', is_live: true,
        categories: { primary: { slug: 'gaming', title: 'Gaming' }, secondary: { slug: 'simulators', title: 'Simulators' } },
        stream_key: 'MOCK_STREAM_KEY_DO_NOT_LOG', likes: 3, dislikes: 1, watching_now: 19,
        chat: { latest_message: last(state.chat), recent_messages: state.chat.slice(), latest_rant: last(state.rants), recent_rants: state.rants.slice() },
      });
    }
    return base;
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const q = (k, d) => (u.searchParams.has(k) ? u.searchParams.get(k) : d);
    if (u.pathname === '/-livestream-api/get-data') {
      state.hits++;
      if (u.searchParams.get('key') !== key) return send(403, { error: 'bad key' });
      if (state.failCode && state.failLeft > 0) {
        const c = state.failCode;
        if (--state.failLeft <= 0) state.failCode = 0;
        return send(c, { error: 'mock failure' });
      }
      return send(200, body());
    }
    switch (u.pathname) {
      case '/mock/rant': addRant(q('user', 'Tipper'), Number(q('cents', 500)), q('text', 'mock rant')); return send(200, { ok: true });
      case '/mock/chat': addChat(q('user', 'Viewer'), q('text', 'hello chat')); return send(200, { ok: true });
      case '/mock/live': state.live = true; return send(200, { ok: true });
      case '/mock/offline': state.live = false; return send(200, { ok: true });
      case '/mock/fail': { state.failCode = Number(q('code', 500)); state.failLeft = u.searchParams.has('n') ? Number(q('n')) : Infinity; return send(200, { ok: true }); }
      case '/mock/ok': state.failCode = 0; state.failLeft = 0; return send(200, { ok: true });
      case '/mock/reset': reset(); return send(200, { ok: true });
      case '/mock/hits': return send(200, { hits: state.hits });
      default: return send(404, { error: 'not found' });
    }
  });
  return { server, state, addChat, addRant };
}

module.exports = { createMockRumble };

if (require.main === module) {
  const a = process.argv.slice(2);
  const opt = (k, d) => { const i = a.indexOf('--' + k); return i >= 0 && a[i + 1] ? a[i + 1] : d; };
  const port = Number(opt('port', 9099)), key = opt('key', 'mockkey'), auto = Number(opt('auto', 0));
  const m = createMockRumble({ key });
  m.server.listen(port, '127.0.0.1', () => {
    console.log(`mock Rumble API: http://127.0.0.1:${port}/-livestream-api/get-data?key=${key}`);
    console.log('control: /mock/rant?user=A&cents=500&text=hi  /mock/chat?user=A&text=!tts+hi  /mock/offline  /mock/live  /mock/fail?code=500&n=3  /mock/reset');
  });
  if (auto > 0) {
    let n = 0;
    setInterval(() => {
      n++;
      m.addChat(`Viewer${n % 5}`, n % 2 ? `!tts auto message number ${n}` : `plain chat ${n}`);
      if (n % 4 === 0) m.addRant(`Tipper${n}`, 100 * (1 + (n % 10)), `auto rant ${n}`);
    }, auto * 1000);
  }
}
