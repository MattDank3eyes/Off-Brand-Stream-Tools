'use strict';
// Kick Pusher key rotation (4001 -> refetch key from Kick's realtime endpoint), Rumble Cloudflare backoff,
// and /auth/<provider>/start aliases for the Connect buttons.
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const M = require('../src/chat/monitor');
const { startApp } = require('../testlib/helpers');

const OLD = M.pusherUrlFor('32cbd69e4b950bf97679', 'us2');
const NEW = M.pusherUrlFor('abcdef0123456789abcd', 'us3');
const wait = (fn, ms = 3000) => new Promise((res, rej) => { const t0 = Date.now(); (function loop() { if (fn()) return res(); if (Date.now() - t0 > ms) return rej(new Error('timeout')); setTimeout(loop, 10); })(); });

test('default Kick chat key is no longer the rotated 32cbd69e key', () => {
  assert.ok(!M.DEFAULT_PUSHER.includes('32cbd69e4b950bf97679'));
  assert.match(M.DEFAULT_PUSHER, /^wss:\/\/ws-us2\.pusher\.com\/app\/[a-f0-9]{20}\?protocol=7/);
});

test('Kick: 4001 "app key not in this cluster" refetches the key and reconnects with it', async () => {
  const urls = []; const posts = [];
  class FakeWS extends EventEmitter {
    constructor(url) {
      super(); this.url = url; this.readyState = 1; urls.push(url);
      setImmediate(() => {
        this.emit('message', JSON.stringify({ event: 'pusher:connection_established', data: JSON.stringify({ socket_id: '1.1', activity_timeout: 120 }) }));
        if (url === OLD) {
          this.emit('message', JSON.stringify({ event: 'pusher:error', data: { code: 4001, message: 'App key 32cbd69e4b950bf97679 not in this cluster.' } }));
          setTimeout(() => { this.readyState = 3; this.emit('close', 4001); }, 30);
        }
      });
    }
    send(d) { const j = JSON.parse(d); if (j.event === 'pusher:subscribe') setImmediate(() => this.emit('message', JSON.stringify({ event: 'pusher_internal:subscription_succeeded', channel: j.data.channel }))); }
    terminate() { this.readyState = 3; this.emit('close', 1006); } close() { this.terminate(); }
  }
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'POST') { posts.push({ url, body: JSON.parse(opts.body) }); return new Response(JSON.stringify({ data: { connections: [{ provider: 'pusher', credentials: { app_key: 'abcdef0123456789abcd', cluster: 'us3' } }] } }), { headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ id: 4242, slug: 'matt', user_id: 9, chatroom: { id: 77 }, livestream: null, user: { username: 'Matt' } }), { headers: { 'content-type': 'application/json' } });
  };
  const hub = M.createMonitorHub({ fetchImpl, WebSocketImpl: FakeWS, pusherUrl: OLD, kickRealtimeBase: 'https://web.kick.test' });
  try {
    const h = hub.watch('kick', 'matt', {});
    await wait(() => h.status().chat === 'connected' && urls.includes(NEW));
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].url, 'https://web.kick.test/api/v1/realtime/channels/4242/chat/connection');
    assert.deepStrictEqual(posts[0].body.capabilities, { accepted_providers: [{ provider: 'pusher' }] });
    assert.strictEqual(hub.pusherUrl(), NEW);
  } finally { hub.close(); }
});

test('Rumble: a Cloudflare 403 backs off for 15+ minutes and tells the user to use the API key', async () => {
  const delays = [];
  const timers = { setTimeout: (fn, ms) => { delays.push(ms); return ms === 0 ? setTimeout(fn, 0) : { unref() {} }; }, clearTimeout: () => {} };
  let hits = 0;
  const fetchImpl = async () => { hits++; return new Response('blocked', { status: 403, headers: { 'content-type': 'text/html', 'cf-ray': 'x' } }); };
  const hub = M.createMonitorHub({ fetchImpl, timers, minGapMs: 0 });
  try {
    const h = hub.watch('rumble', 'https://rumble.com/c/MattDank3eyes', {});
    await wait(() => h.status().state === 'blocked');
    assert.strictEqual(hits, 1);
    assert.ok(Math.max(...delays) >= 15 * 60e3, `backoff ${Math.max(...delays)}`);
    assert.match(h.status().lastError, /Live Stream API key/);
  } finally { hub.close(); }
});

test('/auth/youtube/start and /auth/twitch/start work like the Connect buttons (login first when signed out)', async () => {
  const app = await startApp();
  try {
    for (const p of ['/auth/youtube/start', '/auth/twitch/start']) {
      const r = await fetch(app.url + p, { redirect: 'manual' });
      assert.notStrictEqual(r.status, 404, p);
      assert.match(r.headers.get('location') || '', /\/login/, p);
    }
  } finally { await app.close(); }
});

test('/auth/youtube/start sends Google the exact PUBLIC_URL callback as redirect_uri', async () => {
  const { newUser } = require('../testlib/helpers');
  const app = await startApp({ publicUrl: 'https://off-brand-stream-tools-production.up.railway.app', googleOAuth: { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'x' } });
  try {
    const A = await newUser(app, 'ytuser');
    const loc = new URL((await A.client.get('/auth/youtube/start')).location);
    assert.strictEqual(loc.origin + loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.strictEqual(loc.searchParams.get('redirect_uri'), 'https://off-brand-stream-tools-production.up.railway.app/auth/youtube/callback');
    assert.strictEqual(loc.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube');
    assert.ok(loc.searchParams.get('state'));
  } finally { await app.close(); }
});

test('/privacy and /terms are public, linked from the footer, and carry the Google Limited Use statement', async () => {
  const app = await startApp();
  try {
    const p = await (await fetch(app.url + '/privacy')).text();
    assert.match(p, /Limited Use/); assert.match(p, /youtube\.readonly/); assert.match(p, /Mattdanknetwork@outlook\.com/);
    assert.strictEqual((await fetch(app.url + '/terms')).status, 200);
    const login = await (await fetch(app.url + '/login')).text();
    assert.match(login, /href="\/privacy"/); assert.match(login, /href="\/terms"/);
  } finally { await app.close(); }
});
