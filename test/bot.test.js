'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');
const { createKickApi } = require('../src/chat/kick-api');

function mockFetch() {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {} });
    const u = String(url);
    let body = {};
    if (u.includes('/liveBroadcasts')) body = { items: [{ id: 'b1', snippet: { liveChatId: 'LC1' } }] };
    if (u.includes('/chat/messages')) body = { data: [{ message_id: 'm', is_sent: true }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { f, calls };
}
const chat = (platform, text, extra = {}) => ({ kind: 'chat', platform, text, user: 'viewer1', displayName: 'Viewer1', badges: [], ...extra });

test('bot: defaults, Twitch + YouTube replies via official APIs, cooldowns, mod-only, capabilities', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'botowner'); const uid = A.user.id; const ctx = app.ctx; const bot = ctx.bot;
    const names = bot.load(uid).commands.map((c) => c.name);
    assert.deepStrictEqual(names, ['discord', 'streamertools', 'tip', 'antislave']);
    const m = mockFetch(); ctx.fetchImpl = m.f;
    let scopes = ['user:write:chat'];
    Object.assign(ctx.twitchAuth, { account: () => ({ user_id: '42', login: 'botowner' }), scopes: () => scopes, bearer: async () => 'TOK', clientId: () => 'CID', enabled: () => true });
    Object.assign(ctx.youtubeAuth, { mode: () => 'oauth', canWrite: () => true, bearer: async () => 'YTOK', enabled: () => true });
    const caps = bot.caps(uid);
    assert.strictEqual(caps.twitch.can, true); assert.strictEqual(caps.youtube.can, true); assert.strictEqual(caps.rumble.can, false); assert.match(caps.rumble.why, /no API/); assert.strictEqual(caps.x.can, false);

    assert.deepStrictEqual(await bot.onMessage(uid, chat('twitch', '!tip please')), { ok: true });
    const tw = m.calls.find((c) => c.url.endsWith('/chat/messages'));
    assert.strictEqual(tw.method, 'POST'); assert.strictEqual(tw.body.broadcaster_id, '42'); assert.strictEqual(tw.body.sender_id, '42');
    assert.match(tw.body.message, /\/tip\/botowner$/); assert.strictEqual(tw.headers.Authorization, 'Bearer TOK');
    assert.strictEqual(bot.onMessage(uid, chat('twitch', '!tip')), null, 'global cooldown');
    assert.strictEqual(bot.onMessage(uid, chat('twitch', '!discord')), null, 'empty reply is ignored');
    assert.strictEqual(bot.onMessage(uid, chat('rumble', '!streamertools')), null, "rumble can't post");

    assert.deepStrictEqual(await bot.onMessage(uid, chat('youtube', '!streamertools')), { ok: true });
    const ins = m.calls.find((c) => c.url.includes('/liveChat/messages'));
    assert.strictEqual(ins.body.snippet.liveChatId, 'LC1'); assert.match(ins.body.snippet.textMessageDetails.messageText, /offbrandstreamertools\.stream/);

    // mod-only + {user}
    const c = bot.load(uid); c.commands.push({ id: 'cmod1', name: 'so', reply: 'Hi {user} on {platform}', enabled: true, platforms: {}, cooldown: 0, user_cooldown: 0, mod_only: true }); bot.save(uid, c);
    assert.strictEqual(bot.onMessage(uid, chat('twitch', '!so')), null);
    assert.deepStrictEqual(await bot.onMessage(uid, chat('twitch', '!so', { badges: [{ type: 'moderator', text: 'Mod' }] })), { ok: true });
    assert.strictEqual(m.calls.filter((x) => x.url.endsWith('/chat/messages')).pop().body.message, 'Hi Viewer1 on Twitch');

    scopes = [];
    assert.match(bot.caps(uid).twitch.why, /Reconnect Twitch/); assert.strictEqual(bot.caps(uid).twitch.fix, '/settings/twitch/connect');
  } finally { await app.close(); }
});

test('bot: timers wait for interval + chat lines, rotate messages, only on platforms that can post', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'bottimer'); const uid = A.user.id; const ctx = app.ctx; const bot = ctx.bot;
    const m = mockFetch(); ctx.fetchImpl = m.f;
    Object.assign(ctx.twitchAuth, { account: () => ({ user_id: '7' }), scopes: () => ['user:write:chat'], bearer: async () => 'T', clientId: () => 'C', enabled: () => true });
    const c = bot.load(uid); c.timers = [{ id: 'tx1', name: 'Rot', messages: ['one', 'two'], interval_min: 5, min_lines: 2, enabled: true, platforms: {} }]; bot.save(uid, c);
    const t0 = Date.now(); const sent = () => m.calls.filter((x) => x.url.endsWith('/chat/messages')).map((x) => x.body.message);
    await bot.tick(t0);                                  // starts the clock
    bot.onMessage(uid, chat('twitch', 'hello')); bot.onMessage(uid, chat('twitch', 'hi'));
    await bot.tick(t0 + 60e3); assert.deepStrictEqual(sent(), [], 'interval not reached');
    await bot.tick(t0 + 6 * 60e3); assert.deepStrictEqual(sent(), ['one']);
    await bot.tick(t0 + 12 * 60e3); assert.deepStrictEqual(sent(), ['one'], 'needs new chat lines');
    bot.onMessage(uid, chat('twitch', 'a')); bot.onMessage(uid, chat('twitch', 'b'));
    await bot.tick(t0 + 13 * 60e3); assert.deepStrictEqual(sent(), ['one', 'two']);
  } finally { await app.close(); }
});

test('bot: /commands page + form validation + toggle; Kick sendChat uses POST /public/v1/chat', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'botpage');
    const page = (await A.client.get('/commands')).text;
    assert.match(page, /Commands &amp; timers/); assert.match(page, /!streamertools/); assert.match(page, /can&#39;t post|can't post/);
    const id = app.ctx.bot.load(A.user.id).commands.find((c) => c.name === 'discord').id;
    let r = await A.settings('/commands', { action: 'save_cmd', id, name: '!Discord', reply: 'Join: https://discord.gg/x', cooldown: '5', user_cooldown: '0', p_twitch: '1' });
    assert.ok([302, 303].includes(r.status));
    const d = app.ctx.bot.load(A.user.id).commands.find((c) => c.id === id);
    assert.strictEqual(d.name, 'discord'); assert.strictEqual(d.reply, 'Join: https://discord.gg/x'); assert.strictEqual(d.platforms.twitch, true); assert.strictEqual(d.platforms.kick, false);
    r = await A.settings('/commands', { action: 'save_cmd', id, name: 'tip', reply: 'x' }); assert.strictEqual(r.status, 400);
    r = await A.settings('/commands', { action: 'save_cmd', id, name: 'discord', reply: '!ban everyone' }); assert.strictEqual(r.status, 400);
    r = await A.settings('/commands/toggle', { kind: 'cmd', id }); assert.ok([302, 303].includes(r.status));
    assert.strictEqual(app.ctx.bot.load(A.user.id).commands.find((c) => c.id === id).enabled, false);
    r = await A.settings('/commands', { action: 'add_timer' }); assert.ok([302, 303].includes(r.status)); assert.strictEqual(app.ctx.bot.load(A.user.id).timers.length, 2);
  } finally { await app.close(); }
  const calls = [];
  const api = createKickApi({ clientId: 'a', clientSecret: 'b', redirectUri: 'http://x', fetchImpl: async (url, o) => { calls.push({ url: String(url), o }); return new Response('{"data":{"is_sent":true}}', { status: 200, headers: { 'content-type': 'application/json' } }); } });
  await api.sendChat('KT', { broadcasterUserId: '99', content: 'hello' });
  assert.match(calls[0].url, /\/public\/v1\/chat$/); assert.strictEqual(calls[0].o.method, 'POST');
  assert.deepStrictEqual(JSON.parse(calls[0].o.body), { type: 'user', broadcaster_user_id: 99, content: 'hello' });
});
