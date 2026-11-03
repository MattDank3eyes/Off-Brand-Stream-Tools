'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { TwitchEvents, twitchEventToAlert } = require('../src/chat/adapters/twitch-events');
const { YouTubeAdapter } = require('../src/chat/adapters/youtube');
const alertCore = require('../public/static/alert-core.js');

const log = { warn() {}, info() {} };
class FakeWS extends EventEmitter { constructor(url) { super(); this.url = url; FakeWS.all.push(this); } close() { this.closed = true; } terminate() { this.closed = true; } }
FakeWS.all = [];
const resp = (status, body) => new Response(JSON.stringify(body || {}), { status });

test('Twitch raid -> raid alert with viewer count', () => {
  const a = twitchEventToAlert('channel.raid', { from_broadcaster_user_name: 'Raider', viewers: 42 });
  assert.deepStrictEqual({ t: a.event_type, d: a.donor, c: a.count }, { t: 'raid', d: 'Raider', c: 42 });
  assert.match(a.line, /raided with 42 viewers/);
  if (alertCore && alertCore.headline) assert.deepStrictEqual(alertCore.headline({ event_type: 'raid', count: 42 }), { verb: 'raided with', amount: '42 viewers' });
});

test('Twitch EventSub: subscribes raid with to_broadcaster condition, skips types missing scopes, flags reconnect', async () => {
  const posted = [];
  const auth = { account: () => ({ user_id: '9', login: 'm' }), bearer: async () => 'tok', clientId: () => 'cid', scopes: () => ['bits:read'] };
  const fetchImpl = async (u, o) => { if (o.method === 'POST') posted.push(JSON.parse(o.body)); return resp(202, {}); };
  const ev = new TwitchEvents({ uid: 1, auth, log, fetchImpl, WebSocketImpl: FakeWS, onAlert() {}, onViewers() {} });
  await ev.subscribe('s1');
  const types = posted.map((p) => p.type);
  assert.ok(types.includes('channel.raid') && types.includes('channel.cheer') && types.includes('stream.online'));
  assert.ok(!types.includes('channel.follow') && !types.includes('channel.subscribe'));
  assert.deepStrictEqual(posted.find((p) => p.type === 'channel.raid').condition, { to_broadcaster_user_id: '9' });
  assert.strictEqual(ev.status().needsReconnect, true);
});

test('Twitch EventSub: keepalive silence reconnects; revocation is reported', async () => {
  FakeWS.all = [];
  const auth = { account: () => ({ user_id: '9' }), bearer: async () => 'tok', clientId: () => 'cid', scopes: () => [] };
  const ev = new TwitchEvents({ uid: 1, auth, log, fetchImpl: async () => resp(200, { data: [] }), WebSocketImpl: FakeWS, onAlert() {}, onViewers() {}, onState() {} });
  ev.stopped = false; ev.open('wss://x');
  const ws = FakeWS.all[0];
  await ev.handle({ metadata: { message_type: 'session_welcome' }, payload: { session: { id: 's', status: 'connected', keepalive_timeout_seconds: 0.01 } } }, ws, null);
  ev.keepaliveMs = 20; ev.armKeepalive(ws);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(ws.closed); assert.strictEqual(ev.state, 'reconnecting'); assert.match(ev.lastError, /keepalive/);
  ev.subs = ['channel.cheer'];
  await ev.handle({ metadata: { message_type: 'revocation' }, payload: { subscription: { type: 'channel.cheer', status: 'authorization_revoked' } } }, ev.ws, null);
  assert.deepStrictEqual(ev.subs, []); assert.match(ev.lastError, /Reconnect Twitch/);
  ev.stop();
});

test('Twitch Helix 401 -> drops cached token and retries once', async () => {
  let n = 0, inval = 0;
  const auth = { account: () => ({ user_id: '9' }), bearer: async () => 'tok', clientId: () => 'cid', invalidate: () => { inval++; } };
  const ev = new TwitchEvents({ uid: 1, auth, log, fetchImpl: async () => (++n === 1 ? resp(401, {}) : resp(200, { data: [{ viewer_count: 5 }] })), WebSocketImpl: FakeWS, onAlert() {}, onViewers() {} });
  const j = await ev.helixCall('GET', '/streams?user_id=9');
  assert.strictEqual(j.data[0].viewer_count, 5); assert.strictEqual(inval, 1); assert.strictEqual(n, 2);
});

function yt(handlers, extra = {}) {
  const calls = [];
  const fetchImpl = async (u) => { const url = String(u); calls.push(url); for (const [k, h] of Object.entries(handlers)) if (url.includes(k)) { const r = typeof h === 'function' ? h(url) : h; return resp(200, r); } return resp(404, {}); };
  const msgs = [], alerts = [];
  const a = new YouTubeAdapter({ userId: 1, getLink: () => '', getCreds: async () => ({ bearer: 't' }), getMode: () => 'oauth', fetchImpl, onMessage: (m) => msgs.push(m), onAlert: (x) => alerts.push(x), onViewers() {}, ...extra });
  a.mode = 'oauth'; a.stopped = false; a.schedule = (ms) => { a.nextPollMs = ms; };
  return { a, calls, msgs, alerts };
}
const LIVE = { '/liveBroadcasts': { items: [{ id: 'abcdefghijk' }] }, '/videos': { items: [{ liveStreamingDetails: { activeLiveChatId: 'LC', actualStartTime: 'x', concurrentViewers: '3' } }] }, '/liveChat/messages': { pollingIntervalMillis: 10000, items: [] } };

test('YouTube: live recheck reuses the known video (no liveBroadcasts call), counts quota units', async () => {
  let now = 0; const { a, calls } = yt({ ...LIVE, '/subscriptions': { items: [] } }, { now: () => now, recheckMs: 60e3 });
  await a.tick(); const before = calls.filter((u) => u.includes('/liveBroadcasts')).length;
  now += 61e3; await a.tick();
  assert.strictEqual(calls.filter((u) => u.includes('/liveBroadcasts')).length, before);
  assert.ok(a.status().quotaUnitsToday > 0);
});

test('YouTube: new subscribers alert after a baseline, follow type', async () => {
  let subs = [{ subscriberSnippet: { channelId: 'UCold', title: 'Old' } }];
  let now = 5000; const { a, alerts, msgs } = yt({ ...LIVE, '/subscriptions': () => ({ items: subs }) }, { now: () => now, recheckMs: 1e9, subPollMs: 1000 });
  await a.tick(); assert.strictEqual(alerts.length, 0);
  subs = [{ subscriberSnippet: { channelId: 'UCnew', title: 'Newbie' } }, ...subs];
  now += 2000; await a.tick();
  assert.deepStrictEqual(alerts.map((x) => [x.event_type, x.donor]), [['follow', 'Newbie']]);
  assert.ok(msgs.some((m) => m.text === 'Newbie subscribed'));
  now += 2000; await a.tick(); assert.strictEqual(alerts.length, 1);
});

test('YouTube: chat poll floor stretches as the daily quota fills', () => {
  const { a } = yt(LIVE, { now: () => Date.parse('2026-11-03T18:00:00Z') });
  assert.strictEqual(a.floorMs(), 10e3);
  a.spend(6500); assert.strictEqual(a.floorMs(), 20e3);
  a.spend(2500); assert.strictEqual(a.floorMs(), 45e3);
});
