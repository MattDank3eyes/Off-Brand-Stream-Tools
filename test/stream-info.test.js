'use strict';
// Stream info editor: read + update title/category on Twitch and YouTube (mocked APIs), Rumble manual, scopes, roles.
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startApp, newUser } = require('../testlib/helpers');
const { createKickApi } = require('../src/chat/kick-api');

function mockServer(handler) {
  return new Promise((resolve) => {
    const calls = [];
    const s = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
        const call = { method: req.method, url: req.url, body: b ? (() => { try { return JSON.parse(b); } catch { return b; } })() : null, auth: req.headers.authorization, cid: req.headers['client-id'] };
        calls.push(call); const [st, j] = handler(call); res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(j === undefined ? '' : JSON.stringify(j));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ calls, base: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) }));
  });
}

test('stream info: Twitch + YouTube read and update, Rumble manual, recent titles, validation', async () => {
  const yt = { title: 'Old YT', categoryId: '20', description: 'keep me', tags: ['a', 'b'] };
  const m = await mockServer((c) => {
    if (c.url.startsWith('/helix/channels') && c.method === 'GET') return [200, { data: [{ title: 'Old TW', game_id: '509658', game_name: 'Just Chatting' }] }];
    if (c.url.startsWith('/helix/channels') && c.method === 'PATCH') return [204];
    if (c.url.startsWith('/helix/search/categories')) return [200, { data: [{ id: '33214', name: 'Fortnite' }] }];
    if (c.url.startsWith('/token')) return [200, { access_token: 'ya29.test', expires_in: 3600 }];
    if (c.url.startsWith('/yt/liveBroadcasts')) return [200, { items: c.url.includes('active') ? [{ id: 'vid123' }] : [] }];
    if (c.url.startsWith('/yt/videos') && c.method === 'GET') return [200, { items: [{ id: 'vid123', snippet: yt }] }];
    if (c.url.startsWith('/yt/videos') && c.method === 'PUT') return [200, { id: 'vid123' }];
    if (c.url.startsWith('/yt/videoCategories')) return [200, { items: [{ id: '20', snippet: { title: 'Gaming', assignable: true } }, { id: '22', snippet: { title: 'People & Blogs', assignable: true } }, { id: '18', snippet: { title: 'Short Movies', assignable: false } }] }];
    return [404, { message: 'nope' }];
  });
  const app = await startApp({ twitchHelixBase: m.base + '/helix', youtubeApiBase: m.base + '/yt', googleTokenUrl: m.base + '/token', googleOAuth: { clientId: 'g.apps', clientSecret: 'gs' } });
  try {
    const U = await newUser(app, 'streamy'); const uid = U.user.id; const cr = app.ctx.cr;
    // Twitch "own app" token without the broadcast scope first
    const putTw = (scopes) => app.store.putIntegration(uid, 'twitch_manual', cr.encrypt(JSON.stringify({ client_id: 'abcdefghijklmnopqrst', token: 'tok12345678901234567890', user_id: '42', login: 'streamy', scopes }), `u${uid}:twitch_manual`));
    putTw(['bits:read']);
    app.store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({ refresh_token: 'r1', scope: 'https://www.googleapis.com/auth/youtube.readonly' }), `u${uid}:youtube_oauth`));
    let g = (await U.client.get('/api/stream-info')).json();
    assert.deepStrictEqual(g.order, ['kick', 'rumble', 'twitch', 'x', 'youtube']);
    assert.strictEqual(g.platforms.twitch.canEdit, false); assert.strictEqual(g.platforms.twitch.title, 'Old TW');
    assert.strictEqual(g.platforms.youtube.canEdit, false, 'readonly scope -> reconnect'); assert.strictEqual(g.platforms.youtube.reconnect, '/settings/youtube/connect');
    assert.strictEqual(g.platforms.rumble.canEdit, false); assert.match(g.platforms.rumble.manual, /^https:\/\/rumble\.com\//);
    assert.strictEqual(g.platforms.kick.connected, false);
    const h = { 'x-csrf-token': U.csrf };
    let r = await U.client.post('/api/stream-info', { json: { title: 'New', platforms: ['twitch'] }, headers: h });
    assert.match(r.json().results.twitch.error, /Reconnect Twitch/);
    assert.ok(!m.calls.some((c) => c.method === 'PATCH'), 'no write without scope');
    putTw(['channel:manage:broadcast']);
    app.store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({ refresh_token: 'r1', scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube' }), `u${uid}:youtube_oauth`));
    g = (await U.client.get('/api/stream-info')).json();
    assert.strictEqual(g.platforms.twitch.canEdit, true); assert.strictEqual(g.platforms.youtube.canEdit, true);
    assert.strictEqual(g.platforms.youtube.title, 'Old YT'); assert.deepStrictEqual(g.platforms.youtube.category, { id: '20', name: 'Gaming' });
    // autocomplete
    assert.deepStrictEqual((await U.client.get('/api/stream-info/categories?platform=twitch&q=fort')).json().items, [{ id: '33214', name: 'Fortnite' }]);
    assert.deepStrictEqual((await U.client.get('/api/stream-info/categories?platform=youtube&q=peo')).json().items, [{ id: '22', name: 'People & Blogs' }]);
    assert.strictEqual((await U.client.get('/api/stream-info/categories?platform=x&q=a')).status, 400);
    // validation
    assert.strictEqual((await U.client.post('/api/stream-info', { json: { title: 'x'.repeat(120), platforms: ['youtube'] }, headers: h })).status, 400, 'YouTube max 100');
    assert.strictEqual((await U.client.post('/api/stream-info', { json: { title: 'ok', platforms: [] }, headers: h })).status, 400);
    assert.strictEqual((await U.client.post('/api/stream-info', { json: { title: 'ok', platforms: ['twitch'], category: { twitch: { id: 'abc' } } }, headers: h })).status, 400);
    assert.strictEqual((await U.client.post('/api/stream-info', { json: { title: 'ok', platforms: ['twitch'] } })).status, 403, 'CSRF');
    // update all
    r = await U.client.post('/api/stream-info', { json: { title: 'Ranked grind!', platforms: ['twitch', 'youtube', 'rumble'], category: { twitch: { id: '33214', name: 'Fortnite' }, youtube: { id: '22' } } }, headers: h });
    const res = r.json().results;
    assert.strictEqual(res.twitch.ok, true); assert.strictEqual(res.youtube.ok, true); assert.strictEqual(res.rumble.ok, false); assert.ok(res.rumble.manual);
    const patch = m.calls.find((c) => c.method === 'PATCH');
    assert.match(patch.url, /broadcaster_id=42/); assert.deepStrictEqual(patch.body, { title: 'Ranked grind!', game_id: '33214' }); assert.strictEqual(patch.cid, 'abcdefghijklmnopqrst');
    const put = m.calls.find((c) => c.method === 'PUT');
    assert.deepStrictEqual(put.body, { id: 'vid123', snippet: { title: 'Ranked grind!', categoryId: '22', description: 'keep me', tags: ['a', 'b'] } }, 'description/tags preserved');
    assert.deepStrictEqual(r.json().recent, ['Ranked grind!']);
    // platform error is reported per platform
    yt.title = 'x'; const before = m.calls.length;
    app.store.deleteIntegration(uid, 'youtube_oauth');
    r = await U.client.post('/api/stream-info', { json: { title: 'Again', platforms: ['youtube', 'twitch'] }, headers: h });
    assert.strictEqual(r.json().results.youtube.ok, false); assert.strictEqual(r.json().results.twitch.ok, true); assert.ok(m.calls.length > before);
  } finally { await app.close(); await m.close(); }
});

test('stream info: moderators cannot edit, editors can', async () => {
  const app = await startApp();
  try {
    const O = await newUser(app, 'own5'); const M = await newUser(app, 'mod5'); const E = await newUser(app, 'ed5');
    const db = app.store.db; const now = Date.now();
    db.prepare("INSERT INTO team_members (owner_id, member_id, role, status, created_at) VALUES (?, ?, 'mod', 'active', ?)").run(O.user.id, M.user.id, now);
    db.prepare("INSERT INTO team_members (owner_id, member_id, role, status, created_at) VALUES (?, ?, 'editor', 'active', ?)").run(O.user.id, E.user.id, now);
    for (const [X, code] of [[M, 403], [E, 200]]) {
      await X.client.post('/team/switch', { form: { _csrf: X.csrf, owner_id: String(O.user.id) } });
      assert.strictEqual((await X.client.get('/api/stream-info')).status, code);
    }
  } finally { await app.close(); }
});

test('kick api: channel info, PATCH title/category, category search (v2 then v1)', async () => {
  const calls = [];
  const fetchImpl = async (url, o) => {
    const u = new URL(url); calls.push({ m: o.method, p: u.pathname + u.search, body: o.body });
    const json = (st, j) => ({ ok: st < 300, status: st, headers: new Map(), text: async () => (j === undefined ? '' : JSON.stringify(j)), statusText: '' });
    if (u.pathname === '/public/v1/channels' && o.method === 'GET') return json(200, { data: [{ stream_title: 'Kick title', category: { id: 15, name: 'Just Chatting' }, stream: { is_live: true } }] });
    if (u.pathname === '/public/v1/channels' && o.method === 'PATCH') return json(204);
    if (u.pathname === '/public/v2/categories') return json(404, { message: 'no' });
    if (u.pathname === '/public/v1/categories') return json(200, { data: [{ id: 7, name: 'Slots' }] });
    return json(404, {});
  };
  const api = createKickApi({ fetchImpl, apiBase: 'https://api.kick.test', idBase: 'https://id.kick.test', clientId: 'c', clientSecret: 's', redirectUri: 'https://x/cb' });
  assert.deepStrictEqual(await api.channelInfo('t'), { title: 'Kick title', category: { id: '15', name: 'Just Chatting' }, live: true });
  await api.patchChannel('t', { title: 'Hi', categoryId: '7' });
  assert.deepStrictEqual(JSON.parse(calls.find((c) => c.m === 'PATCH').body), { stream_title: 'Hi', category_id: 7 });
  assert.deepStrictEqual(await api.searchCategories('t', 'slo'), [{ id: '7', name: 'Slots' }]);
  assert.ok(calls.some((c) => c.p === '/public/v1/categories?q=slo'));
});

test('stream info: X is a copy-and-open row (no live-broadcast title API), never an error', async () => {
  const { startApp, newUser } = require('../testlib/helpers');
  const app = await startApp();
  try {
    const A = await newUser(app, 'sixrow');
    const g = (await A.client.get('/api/stream-info')).json();
    assert.ok(g.order.includes('x')); assert.strictEqual(g.platforms.x.canEdit, false); assert.match(g.platforms.x.note, /Rumble Studio/);
    const r = await A.client.post('/api/stream-info', { json: { title: 'Hello X', platforms: ['x', 'rumble'] }, headers: { 'X-CSRF-Token': A.csrf } });
    const j = r.json();
    assert.ok(j.results.x.manual && !j.results.x.error); assert.ok(j.results.rumble.manual && !j.results.rumble.error);
  } finally { await app.close(); }
});

test('stream info: unified game maps to each platform category, per-platform title override', async () => {
  const { pickCategory, CAT_SUPPORT } = require('../src/stream-info');
  assert.deepStrictEqual(pickCategory('fortnite', [{ id: '1', name: 'Fortnite Festival' }, { id: '33214', name: 'Fortnite' }], 'twitch'), { id: '33214', name: 'Fortnite' });
  assert.deepStrictEqual(pickCategory('Fort', [{ id: '9', name: 'Fortnite' }], 'kick'), { id: '9', name: 'Fortnite' });
  assert.deepStrictEqual(pickCategory('Elden Ring', [{ id: '22', name: 'People & Blogs' }, { id: '20', name: 'Gaming' }], 'youtube'), { id: '20', name: 'Gaming' });
  assert.deepStrictEqual(pickCategory('Music', [{ id: '10', name: 'Music' }, { id: '20', name: 'Gaming' }], 'youtube'), { id: '10', name: 'Music' });
  assert.strictEqual(pickCategory('x', [], 'twitch'), null); assert.strictEqual(pickCategory('', [{ id: '1', name: 'a' }], 'twitch'), null);
  assert.strictEqual(pickCategory('a', [{ id: 'bad', name: 'a' }], 'twitch'), null);
  assert.deepStrictEqual(CAT_SUPPORT, { kick: 'game', rumble: 'none', twitch: 'game', x: 'none', youtube: 'broad' });
  const m = await mockServer((c) => {
    if (c.url.startsWith('/helix/channels') && c.method === 'GET') return [200, { data: [{ title: 'Old', game_id: '1', game_name: 'A' }] }];
    if (c.url.startsWith('/helix/channels') && c.method === 'PATCH') return [204];
    if (c.url.startsWith('/helix/search/categories')) return [200, { data: [{ id: '5', name: 'Elden Ring Nightreign' }, { id: '512953', name: 'Elden Ring' }] }];
    if (c.url.startsWith('/token')) return [200, { access_token: 'ya29.test', expires_in: 3600 }];
    if (c.url.startsWith('/yt/liveBroadcasts')) return [200, { items: c.url.includes('active') ? [{ id: 'v1' }] : [] }];
    if (c.url.startsWith('/yt/videos') && c.method === 'GET') return [200, { items: [{ id: 'v1', snippet: { title: 'Old', categoryId: '22' } }] }];
    if (c.url.startsWith('/yt/videos') && c.method === 'PUT') return [200, { id: 'v1' }];
    if (c.url.startsWith('/yt/videoCategories')) return [200, { items: [{ id: '20', snippet: { title: 'Gaming', assignable: true } }, { id: '22', snippet: { title: 'People & Blogs', assignable: true } }] }];
    return [404, {}];
  });
  const app = await startApp({ twitchHelixBase: m.base + '/helix', youtubeApiBase: m.base + '/yt', googleTokenUrl: m.base + '/token', googleOAuth: { clientId: 'g.apps', clientSecret: 'gs' } });
  try {
    const U = await newUser(app, 'unify'); const uid = U.user.id; const cr = app.ctx.cr;
    app.store.putIntegration(uid, 'twitch_manual', cr.encrypt(JSON.stringify({ client_id: 'abcdefghijklmnopqrst', token: 'tok12345678901234567890', user_id: '42', login: 'unify', scopes: ['channel:manage:broadcast'] }), `u${uid}:twitch_manual`));
    app.store.putIntegration(uid, 'youtube_oauth', cr.encrypt(JSON.stringify({ refresh_token: 'r1', scope: 'https://www.googleapis.com/auth/youtube' }), `u${uid}:youtube_oauth`));
    assert.strictEqual((await U.client.get('/api/stream-info')).json().catSupport.youtube, 'broad');
    const h = { 'x-csrf-token': U.csrf };
    const r = await U.client.post('/api/stream-info', { json: { title: 'Main title', titles: { youtube: 'YT only title' }, platforms: ['twitch', 'youtube', 'rumble'], game: { name: 'Elden Ring' } }, headers: h });
    const res = r.json().results;
    assert.deepStrictEqual(res.twitch, { ok: true, category: { id: '512953', name: 'Elden Ring' } });
    assert.deepStrictEqual(res.youtube, { ok: true, category: { id: '20', name: 'Gaming' } });
    assert.ok(res.rumble.manual);
    const patch = m.calls.find((c) => c.method === 'PATCH'); assert.deepStrictEqual(patch.body, { title: 'Main title', game_id: '512953' });
    const put = m.calls.find((c) => c.method === 'PUT'); assert.strictEqual(put.body.snippet.title, 'YT only title'); assert.strictEqual(put.body.snippet.categoryId, '20');
    // override length is checked per platform; game alone is enough
    assert.match((await U.client.post('/api/stream-info', { json: { title: 'ok', titles: { twitch: 'x'.repeat(141) }, platforms: ['twitch'] }, headers: h })).json().error, /Twitch \(max 140/);
    assert.strictEqual((await U.client.post('/api/stream-info', { json: { platforms: ['twitch'], game: { name: 'Elden Ring' } }, headers: h })).status, 200);
  } finally { await app.close(); await m.close(); }
});
