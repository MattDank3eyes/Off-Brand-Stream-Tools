'use strict';
// Kick: webhook signature verification (generated RSA key pair), OAuth 2.1 + PKCE against a local mock of
// id.kick.com / api.kick.com, event subscriptions, webhook routing/dedupe, alerts, viewer polling, token
// refresh, moderation scopes, and the local-mode relay. No real Kick calls.
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { startApp, overlay, sleep, waitFor, newUser, Client } = require('../testlib/helpers');
const { chatSocket, startMockKick, kickCfg, connectKick } = require('../testlib/chat-helpers');
const { verifyKickSignature, createKeyCache } = require('../src/chat/kick-webhook');
const { handleKickEvent, KICK_EVENTS } = require('../src/chat/kick-events');
const { createMockKick } = require('../scripts/mock-kick');
const { makeMessage } = require('../src/chat/model');

const keypair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pemOf = (k) => k.publicKey.export({ type: 'spki', format: 'pem' });
const signWith = (k, id, ts, body) => crypto.sign('sha256', Buffer.from(`${id}.${ts}.${body}`), { key: k.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64');

test('signature verification: RSA PKCS#1 v1.5 SHA-256 over "id.timestamp.body"', () => {
  const k = keypair(), other = keypair();
  const id = '01JEXAMPLE', ts = '2026-10-07T12:00:00Z', body = '{"message_id":"x","content":"hi"}';
  const signature = signWith(k, id, ts, body);
  const v = (o) => verifyKickSignature({ messageId: id, timestamp: ts, rawBody: body, signature, publicKey: pemOf(k), ...o });
  assert.strictEqual(v({}), true);
  assert.strictEqual(v({ rawBody: Buffer.from(body) }), true, 'raw Buffer body');
  assert.strictEqual(v({ rawBody: body.replace('hi', 'ho') }), false, 'tampered body');
  assert.strictEqual(v({ rawBody: body + ' ' }), false, 're-serialized body');
  assert.strictEqual(v({ messageId: '01JOTHER' }), false, 'other message id');
  assert.strictEqual(v({ timestamp: '2026-10-07T12:00:01Z' }), false, 'other timestamp');
  assert.strictEqual(v({ publicKey: pemOf(other) }), false, 'wrong key');
  assert.strictEqual(v({ signature: signWith(other, id, ts, body) }), false, 'signed by someone else');
  assert.strictEqual(v({ signature: '' }), false);
  assert.strictEqual(v({ signature: 'not base64 !!' }), false);
  assert.strictEqual(v({ signature: 'A'.repeat(5000) }), false);
  assert.strictEqual(v({ publicKey: 'garbage' }), false, 'bad key does not throw');
  // SHA-1 or PSS signatures are not accepted
  const pss = crypto.sign('sha256', Buffer.from(`${id}.${ts}.${body}`), { key: k.privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }).toString('base64');
  assert.strictEqual(v({ signature: pss }), false);
});

test('public key cache: cached, re-fetched on rotation, refetch rate limited, unavailable key reported', async () => {
  let k = keypair(); let fetches = 0; let fail = false; let t = 0;
  const cache = createKeyCache({ fetchKey: async () => { fetches++; if (fail) throw new Error('down'); return pemOf(k); }, minRefetchMs: 60000, now: () => t });
  const parts = (key, id = 'm1') => ({ messageId: id, timestamp: 'ts', rawBody: 'b', signature: signWith(key, id, 'ts', 'b') });
  assert.strictEqual(await cache.verify(parts(k)), true);
  assert.strictEqual(await cache.verify(parts(k, 'm2')), true);
  assert.strictEqual(fetches, 1, 'cached');
  const old = k; k = keypair();                       // Kick rotates its key
  assert.strictEqual(await cache.verify(parts(k)), true, 'refetched on failure');
  assert.strictEqual(fetches, 2);
  assert.strictEqual(await cache.verify(parts(old)), false, 'old key no longer valid');
  assert.strictEqual(fetches, 2, 'refetch is rate limited (forged requests cannot amplify)');
  t += 61000;
  assert.strictEqual(await cache.verify(parts(old)), false);
  assert.strictEqual(fetches, 3);
  const cold = createKeyCache({ fetchKey: async () => { throw new Error('ECONNREFUSED'); } });
  await assert.rejects(cold.verify(parts(k)), (e) => e.keyUnavailable === true);
  fail = true;
  assert.strictEqual(await cache.verify(parts(k)), true, 'cached key still used when Kick is down');
});

test('event mapping: chat (emotes, badges, color), follow, subs, gifts, kicks, live status', () => {
  const m = createMockKick();
  const chat = m.payloads.chat('gg [emote:37226:KEKW]', { sender: 'Fan', color: '#00FF00', badges: [{ text: 'Moderator', type: 'moderator' }, { text: 'Subscriber', type: 'subscriber', count: 3 }] });
  const r = handleKickEvent('chat.message.sent', chat, 'mid1');
  r.message = makeMessage(r.message);
  assert.strictEqual(r.message.platform, 'kick'); assert.strictEqual(r.message.id, chat.message_id);
  assert.strictEqual(r.message.displayName, 'Fan'); assert.strictEqual(r.message.color, '#00ff00'); assert.strictEqual(r.message.userId, '777');
  assert.deepStrictEqual(r.message.fragments, [{ type: 'text', text: 'gg ' }, { type: 'emote', name: 'KEKW', url: 'https://files.kick.com/emotes/37226/fullsize' }]);
  assert.strictEqual(r.message.text, 'gg KEKW');
  assert.deepStrictEqual(r.message.badges.map((b) => b.type), ['moderator', 'subscriber']);
  assert.ok(require('../src/chat/model').isSubscriber(r.message), 'subscriber badge counts for subs-only TTS');
  assert.deepStrictEqual(handleKickEvent('channel.followed', m.payloads.follow('Neo')).alert, { source: 'follow', event_type: 'follow', donor: 'Neo', message: '' });
  assert.strictEqual(handleKickEvent('channel.subscription.new', m.payloads.sub('S1')).alert.event_type, 'sub');
  assert.strictEqual(handleKickEvent('channel.subscription.renewal', m.payloads.sub('S1', 3)).alert.count, 3);
  const gift = handleKickEvent('channel.subscription.gifts', { broadcaster: { user_id: 1 }, gifter: { is_anonymous: true, user_id: null, username: null }, giftees: [{ username: 'a' }, { username: 'b' }] });
  assert.deepStrictEqual([gift.alert.donor, gift.alert.count, gift.alert.event_type], ['Anonymous', 2, 'gift_sub']);
  const kicks = handleKickEvent('kicks.gifted', m.payloads.kicks('Whale', 500, 'w'));
  assert.deepStrictEqual([kicks.alert.event_type, kicks.alert.kicks, kicks.donor], ['kicks', 500, 'Whale']);
  assert.deepStrictEqual(handleKickEvent('livestream.status.updated', m.payloads.live(false)).live, { live: false, title: 'Stream Title' });
  assert.deepStrictEqual(handleKickEvent('unknown.event', {}), {});
  assert.deepStrictEqual(KICK_EVENTS.slice().sort(), ['channel.followed', 'channel.subscription.gifts', 'channel.subscription.new', 'channel.subscription.renewal', 'chat.message.sent', 'kicks.gifted', 'livestream.status.updated'].sort());
});

test('Kick end to end: OAuth+PKCE, encrypted tokens, subscriptions, signed webhooks routed per user, dedupe, alerts, viewers', async () => {
  const mk = await startMockKick({ broadcasterUserId: 4242, username: 'alicekick' });
  const app = await startApp(kickCfg(mk, { ttsEngines: { list: () => [], available: () => false, firstAvailable: () => null, synthesize: async () => { throw new Error('no'); } } }));
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const st0 = (await A.client.get('/api/chat/status')).json();
    assert.strictEqual(st0.adapters.kick.state, 'not_configured');

    // --- OAuth: state + PKCE S256, minimal scopes by default
    const { authorizeUrl, callback, back } = await connectKick(A);
    const q = authorizeUrl.searchParams;
    assert.strictEqual(authorizeUrl.pathname, '/oauth/authorize');
    assert.deepStrictEqual(q.get('scope').split(' '), ['user:read', 'channel:read', 'channel:write', 'events:subscribe', 'chat:write', 'streamkey:read']);
    assert.strictEqual(q.get('code_challenge_method'), 'S256'); assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(q.get('state').length >= 20); assert.strictEqual(q.get('redirect'), '127.0.0.1', '127.0.0.1 redirect workaround');
    assert.ok(!authorizeUrl.href.includes('mock-secret'), 'client secret never in the browser');
    assert.strictEqual(callback.status, 303, callback.text.slice(0, 500)); assert.strictEqual(callback.location, '/settings?saved=kick#kick', 'account linking lives on Settings');
    // replaying the callback (state is single-use) fails
    assert.strictEqual((await A.client.get(back.pathname + back.search)).status, 400);
    // tokens stored encrypted, never in pages or API
    const row = app.ctx.chat.chatStore.getKick(A.user.id);
    assert.strictEqual(row.broadcaster_user_id, 4242);
    const access = [...mk.state.tokens.keys()][0];
    assert.ok(!row.token_enc.includes(access));
    const raw = JSON.stringify(app.store.db.prepare('SELECT * FROM kick_accounts').all());
    assert.ok(!raw.includes(access) && !raw.includes('rt_'));
    for (const p of ['/settings', '/settings/chat', '/api/chat/status', '/dashboard', '/dashboard/chat']) assert.ok(!(await A.client.get(p)).text.includes(access), p);
    assert.ok(!app.logger.lines.join('\n').includes(access));

    // --- connected: all events subscribed, viewer count polled from /public/v1/users/livestreams
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.state === 'connected', 4000, 'kick connected');
    assert.deepStrictEqual(mk.state.subscriptions.map((s) => s.event).sort(), KICK_EVENTS.slice().sort());
    const v = await chatSocket(app, A.user.overlay_token, { role: 'viewers' });
    await waitFor(() => v.of('viewers').some((x) => x.platforms.kick && x.platforms.kick.count === 123), 4000, 'kick viewers');
    mk.state.viewers = 456;
    await waitFor(() => v.of('viewers').at(-1).total === 456, 4000, 'viewer update');
    assert.ok(mk.state.calls.includes('GET /public/v1/users/livestreams'));
    assert.ok(!mk.state.calls.includes('GET /public/v1/livestreams'), 'deprecated endpoint not used when the new one works');

    // --- webhooks
    const ca = await chatSocket(app, A.user.overlay_token), cb = await chatSocket(app, B.user.overlay_token);
    const tipA = await overlay(app, A.user.overlay_token);
    await sleep(100);
    const chatP = mk.payloads.chat('hi [emote:37226:KEKW]', { sender: 'KickFan' });
    const w1 = await mk.sendWebhook(app.url, 'chat.message.sent', chatP);
    assert.deepStrictEqual([w1.status, w1.json], [200, { ok: true }]);
    await waitFor(() => ca.chat().length === 1, 2000, 'kick chat on A');
    const msg = ca.chat()[0];
    assert.deepStrictEqual([msg.platform, msg.displayName, msg.text], ['kick', 'KickFan', 'hi KEKW']);
    assert.strictEqual(msg.fragments[1].url, 'https://files.kick.com/emotes/37226/fullsize');
    // same Message-Id again (Kick retries) -> deduped
    const dup = await mk.sendWebhook(app.url, 'chat.message.sent', chatP, { messageId: w1.messageId });
    assert.strictEqual(dup.json.duplicate, true);
    // bad signature, missing headers, unknown broadcaster
    assert.strictEqual((await mk.sendWebhook(app.url, 'chat.message.sent', chatP, { signature: signWith(keypair(), 'x', 'y', 'z') })).status, 401);
    assert.strictEqual((await mk.sendWebhook(app.url, 'chat.message.sent', null, { body: JSON.stringify(chatP).replace('KickFan', 'Forged') , signature: mk.sign('m', 't', JSON.stringify(chatP)) })).status, 401);
    assert.strictEqual((await fetch(app.url + '/webhook/kick', { method: 'POST', body: '{}' })).status, 400);
    const stranger = mk.payloads.chat('who am i'); stranger.broadcaster.user_id = 999999;
    assert.strictEqual((await mk.sendWebhook(app.url, 'chat.message.sent', stranger)).json.ignored, 'unknown broadcaster');
    await sleep(200);
    assert.strictEqual(ca.chat().length, 1); assert.strictEqual(cb.chat().length, 0, "nothing reaches B");

    // follows are off by default; subs + kicks become alerts on the tip overlay
    await mk.sendWebhook(app.url, 'channel.followed', mk.payloads.follow('Neo'));
    await mk.sendWebhook(app.url, 'kicks.gifted', mk.payloads.kicks('Whale', 500, 'take my kicks'));
    await mk.sendWebhook(app.url, 'channel.subscription.new', mk.payloads.sub('Subby'));
    await waitFor(() => tipA.tips().length === 2, 3000, 'kick alerts');
    const [k1, k2] = tipA.tips();
    assert.deepStrictEqual([k1.platform, k1.event_type, k1.kicks, k1.donor], ['kick', 'kicks', 500, 'Whale']);
    assert.deepStrictEqual([k2.event_type, k2.donor], ['sub', 'Subby']);
    await waitFor(() => ca.chat().some((m) => m.kind === 'event' && /Neo followed/.test(m.text)), 2000, 'follow shown in chat');
    // the follow never reached the overlay, but it is in the dashboard events feed and the statistics
    assert.ok(!tipA.tips().some((t) => t.event_type === 'follow'), 'silenced follow not sent to the overlay');
    assert.ok(app.store.recentAlerts(A.user.id, 10).some((a) => a.event_type === 'follow' && a.donor === 'Neo'), 'follow in the events feed');
    assert.strictEqual(require('../src/stats').dashboardStats(app.store, A.user.id, { platform: 'kick', period: 'day' }).events.follow, 1);

    // stream ends -> viewers 0
    mk.state.live = false;
    await mk.sendWebhook(app.url, 'livestream.status.updated', mk.payloads.live(false));
    await waitFor(() => v.of('viewers').at(-1).total === 0, 3000, 'offline');

    // a second account cannot claim the same Kick channel
    const dupConn = await connectKick(B);
    assert.strictEqual(dupConn.callback.status, 409);

    // public key fetched once and cached (bad signatures may refetch at most once per minute)
    assert.ok(mk.state.publicKeyHits <= 2, 'public key hits ' + mk.state.publicKeyHits);

    // disconnect: unsubscribes + revokes
    assert.strictEqual((await A.settings('/settings/kick/disconnect', {})).status, 303);
    assert.strictEqual(mk.state.subscriptions.length, 0);
    assert.ok(mk.state.calls.includes('POST /oauth/revoke'));
    assert.strictEqual(app.ctx.chat.chatStore.getKick(A.user.id), undefined);
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.state === 'not_configured', 2000);
    [v, ca, cb].forEach((s) => s.close()); tipA.ws.close();
  } finally { await app.close(); mk.server.close(); }
});

test('Kick OAuth: state bound to the session, errors, CSRF', async () => {
  const mk = await startMockKick();
  const app = await startApp(kickCfg(mk));
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const r1 = await A.settings('/settings/kick/connect', {});
    const loc = new URL(r1.location);
    const r2 = await fetch(loc, { redirect: 'manual' });
    const back = new URL(r2.headers.get('location'));
    // B tries to finish A's flow (login CSRF / account mix-up)
    assert.strictEqual((await B.client.get(back.pathname + back.search)).status, 400);
    // and A's state was consumed by the attempt
    assert.strictEqual((await A.client.get(back.pathname + back.search)).status, 400);
    // unknown state, user denied
    assert.strictEqual((await A.client.get('/auth/kick/callback?code=x&state=nope')).status, 400);
    const r3 = await A.settings('/settings/kick/connect', {});
    const st = new URL(r3.location).searchParams.get('state');
    assert.strictEqual((await A.client.get(`/auth/kick/callback?error=access_denied&state=${st}`)).status, 400);
    // no CSRF token
    assert.strictEqual((await A.client.post('/settings/kick/connect', { form: {} })).status, 403);
    // optional moderation scopes
    const r4 = await A.settings('/settings/kick/connect', { mod_delete: '1', mod_ban: '1' });
    assert.deepStrictEqual(new URL(r4.location).searchParams.get('scope').split(' '), ['user:read', 'channel:read', 'channel:write', 'events:subscribe', 'chat:write', 'streamkey:read', 'moderation:chat_message:manage', 'moderation:ban']);
    // not logged in
    assert.strictEqual((await new Client(app.url).get('/auth/kick/callback?code=x&state=y')).status, 302);
  } finally { await app.close(); mk.server.close(); }
  // Kick app not configured on the server
  const app2 = await startApp({});
  try {
    const A = await newUser(app2, 'alice');
    assert.strictEqual((await A.settings('/settings/kick/connect', {})).status, 400);
    assert.strictEqual(app2.ctx.chat.statusFor(A.user.id).adapters.kick.state, 'unavailable');
  } finally { await app2.close(); }
});

test('Kick: token refresh, needs re-auth on revoked refresh token, moderation only with scopes, API errors -> backoff', async () => {
  const mk = await startMockKick({ expiresIn: 60 });       // expires inside the 2-minute refresh window
  const app = await startApp(kickCfg(mk));
  try {
    const A = await newUser(app, 'alice');
    assert.strictEqual((await connectKick(A, { mod_delete: '1' })).callback.status, 303);
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.state === 'connected', 4000, 'connected');
    await waitFor(() => mk.state.tokens.size >= 2, 3000, 'refreshed');
    const tok = JSON.parse(app.ctx.cr.decrypt(app.ctx.chat.chatStore.getKick(A.user.id).token_enc, `u${A.user.id}:kick`));
    assert.ok([...mk.state.tokens.keys()].includes(tok.access_token), 'refreshed token persisted (encrypted)');

    // moderation: delete allowed (scope granted), ban refused locally (scope missing)
    const ca = await chatSocket(app, A.user.overlay_token);
    const p = mk.payloads.chat('spam spam', { senderId: 31337 });
    await mk.sendWebhook(app.url, 'chat.message.sent', p);
    await waitFor(() => ca.chat().length === 1, 2000);
    const mod = (body) => A.client.post('/api/chat/moderate', { json: body, headers: { 'x-csrf-token': A.csrf } });
    const d = await mod({ platform: 'kick', action: 'delete', messageId: p.message_id });
    assert.strictEqual(d.status, 200, d.text);
    assert.deepStrictEqual(mk.state.deleted, [p.message_id]);
    await waitFor(() => ca.of('delete').some((m) => m.id === p.message_id), 2000, 'removed from overlay');
    const b = await mod({ platform: 'kick', action: 'ban', messageId: p.message_id, userId: '31337' });
    assert.strictEqual(b.status, 403); assert.match(b.json().error, /moderation:ban/);
    assert.strictEqual(mk.state.bans.length, 0);
    assert.strictEqual((await mod({ platform: 'rumble', action: 'delete', messageId: 'x' })).status, 400);
    assert.strictEqual((await mod({ platform: 'kick', action: 'delete', messageId: '../../x' })).status, 400);

    // transient API failures -> poll error, no crash; then recovers
    mk.state.failNext = 3;
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.pollError, 3000, 'poll error recorded');
    await waitFor(() => !app.ctx.chat.statusFor(A.user.id).adapters.kick.pollError, 4000, 'recovered');

    // refresh token revoked on Kick's side -> needs_reauth, no retry storm
    mk.state.refresh.clear(); mk.state.tokens.clear();
    const k = app.ctx.chat.ensureUser(A.user.id).adapters.kick;
    await k.reconnect();
    await waitFor(() => k.state === 'needs_reauth', 3000, 'needs_reauth');
    const calls = mk.state.calls.length;
    await sleep(600);
    assert.ok(mk.state.calls.length - calls <= 1, 'stopped calling Kick');
    ca.close();
  } finally { await app.close(); mk.server.close(); }
});

test('Kick ban/timeout with moderation:ban scope', async () => {
  const mk = await startMockKick();
  const app = await startApp(kickCfg(mk));
  try {
    const A = await newUser(app, 'alice');
    await connectKick(A, { mod_ban: '1' });
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.state === 'connected', 4000);
    const mod = (body) => A.client.post('/api/chat/moderate', { json: body, headers: { 'x-csrf-token': A.csrf } });
    assert.strictEqual((await mod({ platform: 'kick', action: 'timeout', userId: '55', minutes: 99999, reason: 'x'.repeat(300) })).status, 200);
    assert.strictEqual((await mod({ platform: 'kick', action: 'ban', userId: '56' })).status, 200);
    assert.deepStrictEqual(mk.state.bans[0], { broadcaster_user_id: 4242, user_id: 55, duration: 10080, reason: 'x'.repeat(100) });
    assert.strictEqual(mk.state.bans[1].duration, undefined, 'permanent ban has no duration');
    assert.strictEqual((await mod({ platform: 'kick', action: 'delete', messageId: 'abc' })).status, 403, 'delete scope missing');
  } finally { await app.close(); mk.server.close(); }
});

test('local mode relay: cloud forwards verified Kick webhooks over an authenticated WebSocket', async () => {
  const mk = await startMockKick({ broadcasterUserId: 777000 });
  const cloud = await startApp(kickCfg(mk));
  let local;
  try {
    const A = await newUser(cloud, 'alice');
    await connectKick(A);
    await waitFor(() => cloud.ctx.chat.statusFor(A.user.id).adapters.kick.state === 'connected', 4000);
    const page = await A.settings('/settings/chat/relay', {});
    const token = (page.text.match(/rly_[A-Za-z0-9_-]+/) || [])[0];
    assert.ok(token, 'relay token shown once');
    assert.ok(!(await A.client.get('/settings')).text.includes(token), 'not shown again');
    // bad token rejected
    const WebSocket = require('ws');
    const bad = await new Promise((r) => { const ws = new WebSocket(`ws://127.0.0.1:${cloud.port}/ws/kick-relay`, { headers: { authorization: 'Bearer rly_' + 'x'.repeat(40) } }); ws.on('unexpected-response', (q, res) => r(res.statusCode)); ws.on('open', () => r('open')); });
    assert.strictEqual(bad, 401);

    local = await startApp({ mode: 'local', appSecret: undefined, kickApiBase: mk.url, kickRelayUrl: `ws://127.0.0.1:${cloud.port}/ws/kick-relay`, kickRelayToken: token });
    const owner = local.store.findUserByLogin('owner');
    await waitFor(() => local.ctx.chat.statusFor(owner.id).adapters.kick.state === 'connected', 4000, 'relay connected');
    await waitFor(() => (local.ctx.chat.viewersPayload(owner.id).platforms.kick || {}).count === 123, 4000, 'viewers via relay');
    const lc = await chatSocket(local, owner.overlay_token);
    await sleep(100);
    const r = await mk.sendWebhook(cloud.url, 'chat.message.sent', mk.payloads.chat('relayed [emote:1:Hi]', { sender: 'RelayFan' }));
    assert.strictEqual(r.status, 200);
    await waitFor(() => lc.chat().length === 1, 3000, 'relayed chat in local overlay');
    assert.deepStrictEqual([lc.chat()[0].displayName, lc.chat()[0].text], ['RelayFan', 'relayed Hi']);
    // a forged frame from a compromised relay is rejected by local signature verification
    const k = local.ctx.chat.ensureUser(owner.id).adapters.kick;
    await k._onMessage(Buffer.from(JSON.stringify({ type: 'kick_webhook', messageId: 'm', timestamp: 't', signature: 'AAAA', eventType: 'chat.message.sent', body: JSON.stringify(mk.payloads.chat('forged')) })));
    assert.strictEqual(k.rejected, 1);
    await sleep(100);
    assert.strictEqual(lc.chat().length, 1);
    // revoking the token drops the relay
    await A.settings('/settings/chat/relay', { action: 'revoke' });
    await waitFor(() => k.state !== 'connected', 3000, 'relay dropped');
    lc.close();
  } finally { if (local) await local.close(); await cloud.close(); mk.server.close(); }
});
