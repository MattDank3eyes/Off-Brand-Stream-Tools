'use strict';
// "Monitor by username": strict input validation, payload parsing, the shared watcher (one poll + one chat
// subscription per channel however many users watch it, channel cap, blocked / not found handling), and the app
// integration (Settings -> Connected accounts, combined chat, viewers, no double chat with the Kick login).
// Everything runs against local mocks of kick.com, rumble.com and Kick's Pusher chat socket.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, waitFor, sleep, Client } = require('../testlib/helpers');
const { chatSocket, startMockKick, kickCfg, connectKick } = require('../testlib/chat-helpers');
const { startMonitorMocks, rumblePage } = require('../testlib/monitor-mocks');
const M = require('../src/chat/monitor');

test('validation: Kick / Rumble / X usernames are strict, links are accepted', () => {
  assert.deepStrictEqual(M.parseKickChannel('XqC'), { value: 'xqc' });
  assert.deepStrictEqual(M.parseKickChannel('https://kick.com/Some_User'), { value: 'some_user' });
  assert.deepStrictEqual(M.parseKickChannel('@abc'), { value: 'abc' });
  for (const bad of ['', 'ab', 'a'.repeat(26), 'has space', '../etc', 'x?y', 'kick.com/a/b', 'https://evil.com/xqc', '<script>', 'é-user']) assert.ok(M.parseKickChannel(bad).error, bad);
  assert.deepStrictEqual(M.parseRumbleChannel('Bongino'), { value: 'c/Bongino' });
  assert.deepStrictEqual(M.parseRumbleChannel('https://rumble.com/c/Bongino/livestreams'), { value: 'c/Bongino' });
  assert.deepStrictEqual(M.parseRumbleChannel('rumble.com/user/someone'), { value: 'user/someone' });
  for (const bad of ['', 'a b', 'https://rumble.com/v123-video.html', '../x', 'c/', 'x'.repeat(61), 'https://evil.com/c/x']) assert.ok(M.parseRumbleChannel(bad).error, bad);
  assert.deepStrictEqual(M.parseXHandle('@jack'), { value: 'jack' });
  assert.deepStrictEqual(M.parseXHandle('https://x.com/Some_One'), { value: 'Some_One' });
  for (const bad of ['', 'a'.repeat(16), 'a-b', 'a b']) assert.ok(M.parseXHandle(bad).error, bad);
  assert.ok(M.parseChannel('youtube', 'x').error);
});

test('parsing: Kick channel JSON, Kick chat events, Rumble channel page', () => {
  const k = M.parseKickChannelJson({ id: 1, user_id: 9, slug: 'abc', followers_count: 50, user: { username: 'Abc' }, chatroom: { id: 77 }, livestream: { is_live: true, viewer_count: 12, session_title: 'Hi' } });
  assert.deepStrictEqual([k.chatroomId, k.broadcasterUserId, k.username, k.live, k.viewers, k.title, k.followers], [77, 9, 'Abc', true, 12, 'Hi', 50]);
  assert.strictEqual(M.parseKickChannelJson({ livestream: null, chatroom: { id: 5 } }).live, false);
  assert.strictEqual(M.parseKickChannelJson({ nope: 1 }), null);
  const msg = M.kickPusherMessage({ id: 'u-1', content: 'hi [emote:37226:KEKW] there', created_at: '2026-10-07T23:52:43+00:00', sender: { id: 5, username: 'Hodduk', slug: 'hodduk', identity: { color: '#1475E1', badges: [{ type: 'subscriber', text: 'Sub', count: 3 }] } } });
  assert.strictEqual(msg.platform, 'kick'); assert.strictEqual(msg.id, 'u-1'); assert.strictEqual(msg.user, 'hodduk'); assert.strictEqual(msg.text, 'hi KEKW there');
  assert.ok(msg.fragments.some((f) => f.type === 'emote' && f.url === 'https://files.kick.com/emotes/37226/fullsize'));
  assert.strictEqual(M.kickPusherMessage({ content: 5 }), null);
  const r = M.parseRumbleChannelPage(rumblePage('c/Mock', { live: true, viewers: 88 }), 'c/Mock');
  assert.deepStrictEqual([r.found, r.live, r.viewers, r.name, r.followers, r.embedId], [true, true, 88, 'Mock Rumbler', 1234, 'v' + (447391478).toString(36)]);
  const off = M.parseRumbleChannelPage(rumblePage('c/Mock', { live: false }), 'c/Mock');
  assert.deepStrictEqual([off.found, off.live, off.viewers], [true, false, 0], "another channel's live video on the page is ignored");
  assert.strictEqual(M.parseRumbleChannelPage('<html>no data</html>', 'c/x').found, false);
});

test('shared watcher: one poll + one chat subscription per channel, fan-out to every watcher, cap, cleanup', async () => {
  const mk = await startMonitorMocks();
  mk.kickChannel('shared', { chatroomId: 61, viewers: 500 });
  const hub = M.createMonitorHub({ kickWebBase: mk.base, rumbleBase: mk.base, pusherUrl: mk.pusher.url, kickPollMs: 100, rumblePollMs: 100, minGapMs: 0, maxChannels: 2 });
  try {
    const got = { a: [], b: [] }; const infos = [];
    const a = hub.watch('kick', 'Shared', { onMessage: (m) => got.a.push(m), onInfo: (i) => infos.push(i) });
    const b = hub.watch('kick', 'https://kick.com/shared', { onMessage: (m) => got.b.push(m) });
    await waitFor(() => mk.pusher.subscribers('chatrooms.61.v2') === 1 && a.status().chat === 'connected', 10000, 'chat subscribed');
    assert.strictEqual(hub.stats().channels, 1, 'same channel watched once');
    assert.strictEqual(mk.pusher.connections, 1);
    assert.deepStrictEqual([a.status().state, a.status().viewers, a.status().watchers], ['live', 500, 2]);
    assert.ok(infos.length && infos[0].chatroomId === 61);
    mk.pusher.chat(61, { id: 'x1', user: 'Fan', text: 'gg' });
    await waitFor(() => got.a.length === 1 && got.b.length === 1, 10000, 'fan-out');
    assert.strictEqual(got.a[0].text, 'gg');
    mk.pusher.emit('chatrooms.61.v2', 'App\\Events\\GiftedSubscriptionsEvent', { gifter_username: 'x', gifted_usernames: ['a'] });
    await sleep(100); assert.strictEqual(got.a.length, 1, 'unverified event types are not turned into chat');
    // polls are shared too: after a few cycles the number of HTTP hits stays one per cycle, not per watcher
    const hits0 = mk.st.hits.length; await sleep(450); const per = mk.st.hits.length - hits0;
    assert.ok(per >= 2 && per <= 7, `one request per poll cycle (${per})`);
    // the cap: one more channel fits, the third is refused with a clear status
    mk.kickChannel('second', { chatroomId: 62, live: false });
    const c = hub.watch('kick', 'second', {});
    const d = hub.watch('kick', 'third', {});
    assert.strictEqual(d.status().state, 'limit'); assert.match(d.status().lastError, /maximum of 2 channels/);
    await waitFor(() => c.status().state === 'offline', 10000, 'second offline');
    // cleanup: the last watcher leaving unsubscribes
    a.stop(); await sleep(50);
    assert.strictEqual(mk.pusher.subscribers('chatrooms.61.v2'), 1, 'b still watching');
    b.stop();
    await waitFor(() => mk.pusher.unsubscribeCalls.includes('chatrooms.61.v2'), 10000, 'unsubscribed');
    assert.strictEqual(hub.stats().channels, 1);
  } finally { hub.close(); await mk.close(); }
});

test('watcher: not found, Cloudflare block (backoff, cached chatroom keeps chat), Rumble c/ -> user/ fallback, socket reconnect', async () => {
  const mk = await startMonitorMocks();
  const hub = M.createMonitorHub({ kickWebBase: mk.base, rumbleBase: mk.base, pusherUrl: mk.pusher.url, kickPollMs: 100, rumblePollMs: 100, minGapMs: 0 });
  try {
    const nf = hub.watch('kick', 'nobody_here', {});
    await waitFor(() => nf.status().state === 'not_found', 10000, 'not found');
    assert.ok(mk.st.hits.includes('/api/v2/channels/nobody-here'), 'underscore slug retried with a dash');
    assert.ok(nf.status().nextCheckAt - Date.now() > 20 * 60e3, 'not hammered');

    mk.blockKick('walled');
    const got = [];
    const bl = hub.watch('kick', 'walled', { onMessage: (m) => got.push(m) }, { chatroomId: 71 });
    await waitFor(() => bl.status().state === 'blocked', 10000, 'blocked');
    assert.match(bl.status().lastError, /blocked this server's request \(HTTP 403, Cloudflare\)/);
    assert.match(bl.status().lastError, /Chat keeps running/);
    assert.ok(bl.status().nextCheckAt - Date.now() >= 60e3, 'backs off for minutes');
    await waitFor(() => mk.pusher.subscribers('chatrooms.71.v2') === 1, 10000, 'chat from cached chatroom id');
    mk.pusher.chat(71, { text: 'still here' });
    await waitFor(() => got.length === 1, 10000, 'chat while blocked');

    // socket drops -> reconnect + resubscribe
    mk.pusher.dropAll();
    await waitFor(() => mk.pusher.connections >= 2 && mk.pusher.subscribers('chatrooms.71.v2') === 1, 8000, 'resubscribed');

    mk.rumbleChannel('user/OldSchool', { live: true, viewers: 42 });
    const ru = hub.watch('rumble', 'OldSchool', {});
    await waitFor(() => ru.status().state === 'live', 10000, 'rumble live via user/');
    assert.deepStrictEqual([ru.status().viewers, ru.status().chat, ru.status().url], [42, 'unavailable', 'https://rumble.com/user/OldSchool']);
  } finally { hub.close(); await mk.close(); }
});

const monCfg = (mk, extra = {}) => ({ kickWebBase: mk.base, rumbleWebBase: mk.base, kickPusherUrl: mk.pusher.url, monitorKickPollSec: 0.2, monitorRumblePollSec: 0.2, monitorMinGapMs: 0, ...extra });

test('app: Channel username in Settings feeds the combined chat, viewers and stats; X pending; remove stops watching', async () => {
  const mk = await startMonitorMocks();
  mk.kickChannel('mockstreamer', { chatroomId: 81, viewers: 1234, username: 'MockStreamer' });
  mk.rumbleChannel('c/MockRumble', { live: true, viewers: 56 });
  const app = await startApp(monCfg(mk));
  try {
    const A = await newUser(app, 'alice');
    let page = (await A.client.get('/settings')).text;
    for (const id of ['kick', 'rumble', 'x', 'antislave']) assert.match(page, new RegExp(`<article class="card acct" id="${id}"`), id + ' card');
    assert.match(page, /same<\/b> combined chat/);
    assert.match(page, /Chat and Rants need your Rumble Live Stream API key/);
    assert.match(page, /Not available by username yet/);
    assert.match(page, /name="platform" value="x"/, 'X username field');

    assert.strictEqual((await A.settings('/settings/monitor', { platform: 'kick', channel: 'not valid!' })).status, 400);
    assert.strictEqual((await A.settings('/settings/monitor', { platform: 'youtube', channel: 'abc' })).status, 400);
    assert.strictEqual((await A.client.post('/settings/monitor', { form: { _csrf: 'bad', platform: 'kick', channel: 'mockstreamer' } })).status, 403);
    let r = await A.settings('/settings/monitor', { platform: 'kick', channel: 'https://kick.com/MockStreamer' });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/settings?saved=monitor#kick');
    const sock = await chatSocket(app, A.user.overlay_token, { tts: false });
    await waitFor(() => mk.pusher.subscribers('chatrooms.81.v2') === 1, 10000, 'subscribed');
    mk.pusher.chat(81, { id: 'k-1', user: 'Viewer', text: 'hello from kick https://example.com/clip' });
    await waitFor(() => sock.chat().some((m) => m.id === 'k-1'), 10000, 'chat in the combined chat overlay');
    assert.strictEqual(sock.chat().find((m) => m.id === 'k-1').platform, 'kick');
    await waitFor(() => app.ctx.chat.chatStore.listLinks(A.user.id).length === 1, 10000, 'link catcher');
    mk.pusher.chat(81, { id: 'k-1', user: 'Viewer', text: 'hello from kick https://example.com/clip' });   // same id again
    await sleep(150);
    assert.strictEqual(sock.chat().filter((m) => m.id === 'k-1').length, 1, 'no duplicates');
    mk.pusher.emit('chatrooms.81.v2', 'App\\Events\\MessageDeletedEvent', { id: 'd', message: { id: 'k-1' } });
    await waitFor(() => sock.of('delete').some((m) => m.id === 'k-1'), 10000, 'deletion forwarded');
    await waitFor(() => app.ctx.chat.viewersPayload(A.user.id).platforms.kick && app.ctx.chat.viewersPayload(A.user.id).platforms.kick.count === 1234, 10000, 'kick viewers');
    assert.strictEqual(app.ctx.chat.liveStatus(A.user.id).kick, true, 'tip page LIVE badge');

    assert.strictEqual((await A.settings('/settings/monitor', { platform: 'rumble', channel: 'rumble.com/c/MockRumble' })).status, 303);
    await waitFor(() => (app.ctx.chat.viewersPayload(A.user.id).platforms.rumble || {}).count === 56, 10000, 'rumble viewers');
    assert.strictEqual(app.ctx.chat.viewersPayload(A.user.id).total, 1234 + 56, 'one combined viewer total');
    assert.strictEqual((await A.settings('/settings/monitor', { platform: 'x', channel: '@alice_x' })).location, '/settings?saved=monitor_x#x');

    page = (await A.client.get('/settings')).text;
    assert.match(page, /<span class="chip on">Username: mockstreamer<\/span>/);
    assert.match(page, /Live · 1,234 watching/);
    assert.match(page, /chat connected/);
    assert.match(page, /<span class="chip on">Channel: MockRumble<\/span>/);
    assert.match(page, /data-x-state="keys_missing"/); assert.match(page, /@alice_x/);
    const st = (await A.client.get('/api/chat/status')).json();
    assert.strictEqual(st.monitors.kick.state, 'live'); assert.strictEqual(st.monitors.x.state, 'pending');
    const dash = (await A.client.get('/dashboard')).text;
    assert.match(dash, /Watching MockStreamer \(username\)/);
    // a second user watching the same channel shares the watcher
    const B = await newUser(app, 'bob');
    await B.settings('/settings/monitor', { platform: 'kick', channel: 'mockstreamer' });
    await sleep(200);
    assert.strictEqual(app.ctx.chat.monitorHub.stats().channels, 2, 'kick + rumble, not 3');
    assert.strictEqual(mk.pusher.subscribeCalls.filter((c) => c === 'chatrooms.81.v2').length, 1);
    // remove
    r = await A.settings('/settings/monitor', { platform: 'kick', action: 'remove' });
    assert.strictEqual(r.location, '/settings?saved=monitor_removed#kick');
    assert.ok(!app.ctx.chat.chatStore.listMonitors(A.user.id).kick);
    assert.ok(!app.ctx.chat.viewersPayload(A.user.id).platforms.kick, 'viewers cleared');
    await B.settings('/settings/monitor', { platform: 'kick', action: 'remove' });
    await waitFor(() => mk.pusher.unsubscribeCalls.includes('chatrooms.81.v2'), 10000, 'unsubscribed when nobody watches');
    sock.close();
  } finally { await app.close(); await mk.close(); }
});

test('app: with the Kick login connected, the username monitor does not double-ingest chat', async () => {
  const mk = await startMonitorMocks();
  const kick = await startMockKick();                 // OAuth mock: broadcaster 4242 "mockstreamer"
  mk.kickChannel('mockstreamer', { chatroomId: 91, userId: 4242 });
  const app = await startApp({ ...kickCfg(kick), ...monCfg(mk) });
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/monitor', { platform: 'kick', channel: 'mockstreamer' });
    const sock = await chatSocket(app, A.user.overlay_token, { tts: false });
    await waitFor(() => mk.pusher.subscribers('chatrooms.91.v2') === 1, 10000, 'subscribed');
    mk.pusher.chat(91, { id: 'before', text: 'monitor only' });
    await waitFor(() => sock.chat().some((m) => m.id === 'before'), 10000, 'monitor chat while not logged in');
    const { callback } = await connectKick(A);
    assert.strictEqual(callback.status, 303);
    const st = app.ctx.chat.ensureUser(A.user.id);
    await waitFor(() => st.adapters.kick.state === 'connected', 10000, 'kick login connected');
    await waitFor(() => st.monitors.kick.handle.info() && st.monitors.kick.handle.info().broadcasterUserId === 4242, 10000, 'monitor resolved');
    assert.strictEqual(app.ctx.chat.kickOfficialChat(A.user.id), true);
    mk.pusher.chat(91, { id: 'after', text: 'should come from the webhook instead' });
    await sleep(300);
    assert.ok(!sock.chat().some((m) => m.id === 'after'), 'not ingested twice');
    const page = (await A.client.get('/settings')).text;
    assert.match(page, /<span class="chip on">Username: mockstreamer<\/span>/);
    assert.match(page, /Kick login: mockstreamer/);
    assert.match(page, /chat comes from your Kick login/);
    sock.close();
  } finally { await app.close(); await mk.close(); await new Promise((r) => kick.server.close(r)); }
});

test('app: monitoring can be switched off server-wide (MONITOR_ENABLED=0)', async () => {
  const app = await startApp({ monitorEnabled: '0' });
  try {
    const A = await newUser(app, 'alice');
    assert.strictEqual((await A.settings('/settings/monitor', { platform: 'kick', channel: 'someone' })).status, 400);
    assert.match((await A.client.get('/settings')).text, /id="mon-kick"[^>]*disabled/);
    assert.strictEqual((await A.settings('/settings/monitor', { platform: 'x', channel: 'someone' })).status, 303, 'X username can still be saved');
  } finally { await app.close(); }
});

test('tip page: player auto-picks the live platform from the monitored channels (no pasted links), offline card otherwise', async () => {
  const mk = await startMonitorMocks();
  mk.kickChannel('kickguy', { chatroomId: 95, live: false });
  mk.rumbleChannel('c/RumbleGuy', { live: true, viewers: 12, id: 1000 });
  const app = await startApp(monCfg(mk));
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '5' });
    assert.strictEqual((await A.settings('/settings/profile', { display_name: 'Alice', bio: '', accent: '#53fc18', link_rumble: '', link_kick: '', link_x: '', link_antislave: '', socials: '', embed_enabled: '1', embed_platform: 'auto', embed_show: 'live' })).status, 303);
    await A.settings('/settings/monitor', { platform: 'kick', channel: 'kickguy' });
    const get = () => new Client(app.url).get('/tip/alice');
    await waitFor(async () => (app.ctx.chat.monitorInfo(A.user.id, 'kick') || {}).checkedAt, 10000, 'kick checked');
    let r = await get();
    assert.match(r.text, /class="card player offline/); assert.match(r.text, /Alice is offline right now/);
    assert.match(r.text, /href="https:\/\/kick\.com\/kickguy"/, 'Kick chip from the monitored username');
    assert.ok(!r.text.includes('<iframe'));
    await A.settings('/settings/monitor', { platform: 'rumble', channel: 'RumbleGuy' });
    await waitFor(async () => (app.ctx.chat.monitorInfo(A.user.id, 'rumble') || {}).live, 10000, 'rumble live');
    r = await get();
    assert.match(r.text, /<iframe src="https:\/\/rumble\.com\/embed\/v(\w+)\/"/); assert.match(r.text, new RegExp(`rumble\\.com/embed/v${(1000).toString(36)}/`));
    assert.match(r.text, /Live now on <b>Rumble<\/b>/);
    mk.kickChannel('kickguy', { chatroomId: 95, live: true, viewers: 9 });
    await waitFor(async () => (app.ctx.chat.monitorInfo(A.user.id, 'kick') || {}).live, 10000, 'kick live');
    r = await get();
    assert.match(r.text, /<iframe src="https:\/\/player\.kick\.com\/kickguy\?autoplay=true&amp;muted=true"/, 'Kick first when both are live (auto)');
  } finally { await app.close(); await mk.close(); }
});
