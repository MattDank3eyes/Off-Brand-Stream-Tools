'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, waitFor } = require('../testlib/helpers');
const { scoreMoment, writeTitle, aiPick, hmsT } = require('../src/clips');

test('AI pick: chat spikes with hype words, big tips and !clip rank high; titles + captions are written locally', () => {
  const lol = { id: 1, ts: 1, kind: 'chat', score: 6, label: 'Chat exploded', meta: { msgs: 40, emotes: 12, texts: [...Array(20).fill('LOL'), 'CLIP IT', 'clip that', 'KEKW 😂'] } };
  const calm = { id: 2, ts: 2, kind: 'chat', score: 3, label: 'Chat exploded', meta: { msgs: 9, emotes: 0, texts: ['hi', 'ok'] } };
  const tip = { id: 3, ts: 3, kind: 'tip', score: 20, label: 'Maverick tipped $100', meta: { tip: 100, donor: 'Maverick', msgs: 5, texts: [] } };
  const man = { id: 4, ts: 4, kind: 'manual', score: 50, label: 'Clip marked by mod', meta: { msgs: 2, texts: [] } };
  assert.ok(scoreMoment(lol) > scoreMoment(calm)); assert.ok(scoreMoment(tip) > scoreMoment(calm)); assert.ok(scoreMoment(lol) <= 100);
  assert.match(writeTitle(lol).title, /laughing.*clip it/); assert.match(writeTitle(tip).title, /Maverick drops a huge tip/); assert.match(writeTitle(man).title, /Clipped live/);
  const r = aiPick([calm, lol, tip, man]); assert.strictEqual(r[r.length - 1].id, 2); assert.ok(r[0].pick); assert.ok(r.every((m) => m.title && m.caption));
  assert.strictEqual(hmsT(3725), '1h2m5s'); assert.strictEqual(hmsT(42), '42s');
});

test('hype moment -> Twitch clip (clips:edit), thumbnail filled, YouTube + Twitch VOD deep links, !clip, toggle, recap cards', async () => {
  const calls = [];
  const f = async (url, opts = {}) => {
    const u = String(url); calls.push({ u, m: opts.method || 'GET' });
    const J = (s, j) => new Response(JSON.stringify(j), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('https://helix.test/clips?broadcaster_id=42') && opts.method === 'POST') return J(202, { data: [{ id: 'FunnyClip-abc123', edit_url: 'https://clips.twitch.tv/FunnyClip-abc123/edit' }] });
    if (u.startsWith('https://helix.test/clips?id=')) return J(200, { data: [{ id: 'FunnyClip-abc123', url: 'https://clips.twitch.tv/FunnyClip-abc123', thumbnail_url: 'https://clips-media-assets2.twitch.tv/x-preview-480x272.jpg' }] });
    if (u.startsWith('https://helix.test/videos?user_id=42')) return J(200, { data: [{ id: '2222333344', created_at: new Date(Date.now() - 3600e3).toISOString() }] });
    return J(404, {});
  };
  const app = await startApp({ paymentFetch: f, twitchHelixBase: 'https://helix.test' });
  try {
    const A = await newUser(app, 'clipper'); const uid = A.user.id; const ctx = app.ctx; ctx.clipThumbDelayMs = 10;
    const putTw = (scopes) => app.store.putIntegration(uid, 'twitch_manual', ctx.cr ? ctx.cr.encrypt(JSON.stringify({ client_id: 'abcdefghijklmnopqrst', token: 'tok12345678901234567890', user_id: '42', login: 'streamy', scopes }), `u${uid}:twitch_manual`) : '');
    putTw(['user:write:chat']);
    assert.strictEqual(ctx.clips.twitchState(uid).state, 'needs_scope');
    ctx.hype.manual(uid, 'Mod1');
    let page = (await A.client.get('/recap')).text; assert.match(page, /Reconnect Twitch/); assert.match(page, /Clipped live by chat/);
    assert.ok(!calls.some((c) => c.m === 'POST'), 'no clip without clips:edit');
    putTw(['clips:edit']);
    ctx.clips.noteVod(uid, 'youtube', 'dQw4w9WgXcQ', Date.now() - 600e3);
    const m = ctx.hype.manual(uid, 'Mod2');
    await waitFor(() => calls.some((c) => c.u.startsWith('https://helix.test/clips?id=')), 3000, 'thumb lookup');
    await new Promise((r) => setTimeout(r, 30));
    page = (await A.client.get('/recap')).text;
    assert.match(page, /https:\/\/clips\.twitch\.tv\/FunnyClip-abc123/); assert.match(page, /clips-media-assets2\.twitch\.tv/);
    assert.match(page, /https:\/\/youtu\.be\/dQw4w9WgXcQ\?t=5\d\d/); assert.match(page, /twitch\.tv\/videos\/2222333344\?t=\d+m\d+s/);
    assert.match(page, /AI pick/); assert.match(page, /Auto-clip on Twitch: <b>on/); assert.ok(m.fresh);
    // toggle off -> no more clips
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page)[1];
    assert.strictEqual((await A.client.post('/recap/auto-clip', { form: { _csrf: csrf, on: '0' } })).status, 303);
    assert.strictEqual(ctx.clips.autoOn(uid), false);
    const before = calls.filter((c) => c.m === 'POST').length; ctx.hype.manual(uid, 'Mod3'); await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(calls.filter((c) => c.m === 'POST').length, before);
    // !clip from a mod in chat marks a moment; from a viewer it does not
    const n0 = ctx.hype.sessionView(uid).moments.length;
    ctx.chat.ingest(uid, { platform: 'twitch', id: 'x1', user: 'viewer', displayName: 'Viewer', text: '!clip', badges: [] });
    assert.strictEqual(ctx.hype.sessionView(uid).moments.length, n0);
    ctx.chat.ingest(uid, { platform: 'twitch', id: 'x2', user: 'boss', displayName: 'Boss', text: '!clip', badges: [{ type: 'moderator' }] });
    assert.strictEqual(ctx.hype.sessionView(uid).moments.length, n0 + 1);
  } finally { await app.close(); }
});
