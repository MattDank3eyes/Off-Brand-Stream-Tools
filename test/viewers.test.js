'use strict';
const test = require('node:test'); const assert = require('node:assert');
const Database = require('better-sqlite3');
const { createViewers, normName, normCfg } = require('../src/viewers');

function mk(over = {}) {
  const db = new Database(':memory:'); const routes = {}; const posts = []; const calls = []; let t = 1e12;
  const kickBans = [];
  const ctx = { store: { db }, cfg: {}, now: () => t, addRoutes: (r) => Object.assign(routes, r),
    bot: { post: async (uid, p, text, why) => { posts.push({ p, text, why }); return { ok: true }; } },
    fetchImpl: async (u, o) => { calls.push({ u: String(u), body: o && o.body ? JSON.parse(o.body) : null }); return new Response('{}', { status: 200 }); },
    chat: { ensureUser: () => ({ adapters: { kick: { account: () => ({ broadcaster_user_id: 1 }), capabilities: () => ({ ban: true }), ban: async (id, m) => kickBans.push([id, m]) }, youtube: { chatId: 'LC9' } } }) },
    twitchAuth: { account: () => ({ user_id: '55' }), scopes: () => ['moderator:manage:banned_users'], bearer: async () => 'tok', clientId: () => 'cid' },
    youtubeAuth: { mode: () => 'oauth', canWrite: () => true, bearer: async () => 'ytok' }, ...over };
  const v = createViewers(ctx);
  return { v, posts, calls, kickBans, tick: (ms) => { t += ms; } };
}
const m = (platform, user, userId, extra = {}) => ({ platform, user, displayName: user, userId, kind: 'chat', text: 'hi', ...extra });

test('normName strips @, case and symbols; cfg is clamped', () => {
  assert.strictEqual(normName('@Matt_Dank'), 'mattdank');
  const c = normCfg({ greet: { enabled: 1, message: '!hello {user}', gap_h: 999 } });
  assert.strictEqual(c.greet.gap_h, 168); assert.strictEqual(c.greet.message, 'hello {user}'); assert.strictEqual(c.autolink, true);
});
test('same name on two platforms links automatically; manual unlink and link', () => {
  const { v } = mk();
  const a = v.seen(1, m('kick', 'MattDank', '123')); const b = v.seen(1, m('twitch', 'mattdank', '456'));
  assert.strictEqual(a.viewerId, b.viewerId);
  const id = v.identity(1, a.viewerId); assert.deepStrictEqual(id.ids.map((i) => i.platform), ['kick', 'twitch']); assert.strictEqual(id.msgs, 2);
  const nv = v.unlink(1, a.viewerId, 'twitch', 'mattdank'); assert.ok(nv);
  assert.strictEqual(v.identity(1, a.viewerId).ids.length, 1);
  assert.ok(v.link(1, a.viewerId, nv)); assert.strictEqual(v.identity(1, a.viewerId).ids.length, 2); assert.strictEqual(v.identity(1, nv), null);
  const c = v.seen(1, m('youtube', 'Someone Else', 'UCaaaaaaaaaaaaaaaaaaaaaa')); assert.notStrictEqual(c.viewerId, a.viewerId);
});
test('autolink off keeps platforms apart; viewers are per channel', () => {
  const { v } = mk(); v.saveCfg(1, { autolink: false });
  assert.notStrictEqual(v.seen(1, m('kick', 'ann')).viewerId, v.seen(1, m('twitch', 'ann')).viewerId);
  assert.ok(v.seen(2, m('kick', 'ann')).isNew);
});
test('greets a returning viewer once after the gap, never the broadcaster', async () => {
  const { v, posts, tick } = mk(); v.saveCfg(1, { greet: { enabled: true, message: 'Welcome back {user} on {platform}', gap_h: 12 } });
  v.onMessage(1, m('kick', 'ann')); tick(3600e3); v.onMessage(1, m('kick', 'ann')); assert.strictEqual(posts.length, 0);
  tick(13 * 3600e3); v.onMessage(1, m('twitch', 'ann')); v.onMessage(1, m('twitch', 'ann'));
  assert.strictEqual(posts.length, 1); assert.deepStrictEqual(posts[0], { p: 'twitch', text: 'Welcome back ann on Twitch', why: 'greeting' });
  v.onMessage(1, m('kick', 'boss', null, { badges: ['broadcaster'] })); tick(20 * 3600e3); v.onMessage(1, m('kick', 'boss', null, { badges: ['broadcaster'] }));
  assert.strictEqual(posts.length, 1);
});
test('ban everywhere hits Kick, Twitch and YouTube; Rumble is skipped with a reason', async () => {
  const { v, calls, kickBans } = mk();
  v.seen(1, m('kick', 'troll', '77')); v.seen(1, m('twitch', 'troll', '88')); v.seen(1, m('youtube', 'troll', 'UCbbbbbbbbbbbbbbbbbbbbbb')); v.seen(1, m('rumble', 'troll'));
  const id = v.lookup(1, 'kick', 'troll');
  const r = await v.modEverywhere(1, id.id, { action: 'timeout', minutes: 10 });
  const by = Object.fromEntries(r.results.map((x) => [x.platform, x]));
  assert.ok(by.kick.ok && by.twitch.ok && by.youtube.ok); assert.ok(by.rumble.skipped);
  assert.deepStrictEqual(kickBans, [['77', 10]]);
  const tw = calls.find((c) => c.u.includes('/moderation/bans')); assert.match(tw.u, /broadcaster_id=55&moderator_id=55/); assert.deepStrictEqual(tw.body, { data: { user_id: '88', duration: 600 } });
  const yt = calls.find((c) => c.u.includes('/liveChat/bans')); assert.deepStrictEqual(yt.body.snippet, { liveChatId: 'LC9', type: 'temporary', banDurationSeconds: '600', bannedUserDetails: { channelId: 'UCbbbbbbbbbbbbbbbbbbbbbb' } });
  const ban = await v.modEverywhere(1, id.id, { action: 'ban' }); assert.strictEqual(calls.filter((c) => c.u.includes('/liveChat/bans')).pop().body.snippet.type, 'permanent'); assert.strictEqual(ban.minutes, null);
});
test('missing Twitch ban scope is reported, not attempted', async () => {
  const { v, calls } = mk({ twitchAuth: { account: () => ({ user_id: '55' }), scopes: () => ['user:write:chat'], bearer: async () => 't', clientId: () => 'c' } });
  v.seen(1, m('twitch', 'x1', '9')); const r = await v.modEverywhere(1, v.lookup(1, 'twitch', 'x1').id, { action: 'ban' });
  assert.match(r.results[0].error, /Reconnect Twitch/); assert.strictEqual(calls.length, 0);
});
test('loyalty: chat earns once a minute, alerts add bonus by name, !points and !top reply', async () => {
  const { v, posts, tick } = mk();
  v.onMessage(1, m('kick', 'ann')); v.onMessage(1, m('kick', 'ann')); tick(61e3); v.onMessage(1, m('twitch', 'Ann'));
  const id = v.lookup(1, 'kick', 'ann'); assert.strictEqual(id.points, 20);
  assert.strictEqual(v.onAlert(1, { donor: 'ann', platform: 'youtube', event_type: 'tip', amount: 5 }), 500);
  assert.strictEqual(v.onAlert(1, { donor: 'ANN', platform: 'twitch', event_type: 'gift_sub', count: 3 }), 1500);
  assert.strictEqual(v.onAlert(1, { donor: 'nobody', event_type: 'tip', amount: 5 }), 0);
  v.onMessage(1, m('kick', 'bob')); tick(61e3);
  v.onMessage(1, m('kick', 'ann', null, { text: '!points' }));
  v.onMessage(1, m('kick', 'bob', null, { text: '!top' }));
  assert.match(posts[0].text, /^ann has 2,030 points \(#1\)$/);
  assert.match(posts[1].text, /^Top points: 1\. ann 2,030 · 2\. bob 20$/);
  assert.deepStrictEqual(v.top(1, 1).map((x) => x.display), ['ann']);
  v.resetPoints(1); assert.strictEqual(v.top(1).length, 0);
});
test('loyalty off: no points, no command replies; custom !points command wins', () => {
  const a = mk(); a.v.saveCfg(1, { loyalty: { enabled: false } }); a.v.onMessage(1, m('kick', 'z', null, { text: '!points' }));
  assert.strictEqual(a.v.lookup(1, 'kick', 'z').points, 0); assert.strictEqual(a.posts.length, 0);
  const b = mk({ bot: { post: async () => ({}), load: () => ({ commands: [{ name: 'points', enabled: true }] }) } });
  const r = b.v.onMessage(1, m('kick', 'z', null, { text: '!points' })); assert.strictEqual(r.command, undefined);
});
