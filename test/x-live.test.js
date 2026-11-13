'use strict';
// X Livestream API (mocked): live viewers + status, go-live chat subscribe + history backfill, mute/timeout/unmute,
// scheduled broadcasts CRUD + go live, "Needs X Livestream access" and "Reconnect X" states.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');

const B = 'https://api.x.test';
function mockX({ broadcasts = 'live', scope = 'tweet.read users.read broadcast.read broadcast.write offline.access', sub = 201, legacy = false } = {}) {
  const calls = []; const st = { broadcasts, watching: 321, sched: [{ scheduled_broadcast_id: '9001', title: 'Friday stream', scheduled_start_ms: String(Date.now() + 86400e3), scheduled_end_ms: String(Date.now() + 93600e3), state: 'SCHEDULED', source_id: 'src1', chat_option: '2', available_for_replay: true }] };
  const f = async (url, opts = {}) => {
    const u = String(url); const method = opts.method || 'GET'; calls.push({ url: u, method, body: opts.body });
    const J = (s, j) => new Response(JSON.stringify(j), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.startsWith(B + '/2/oauth2/token')) return J(200, { access_token: 'at', refresh_token: 'rt', expires_in: 7200, scope });
    if (u.startsWith(B + '/2/users/me')) return J(200, { data: { id: '4242', username: 'MattOnX', name: 'Matt' } });
    if (u === B + '/2/activity/subscriptions') return J(sub, sub < 300 ? { data: { subscription_id: 's' } } : { errors: [{ message: 'not live' }] });
    if (st.broadcasts === 'forbidden' && u.startsWith(B + '/2/broadcasts')) return J(403, { title: 'Client Forbidden', detail: 'This app is not enrolled in the Livestream API.' });
    if (u.startsWith(B + '/2/broadcasts/1yNGaQ?')) return J(200, { data: { id: '1yNGaQ', state: 'RUNNING', title: legacy ? 'Restream' : 'Building with X', share_url: 'https://x.com/i/broadcasts/1yNGaQ', total_watching: String(st.watching), total_watched: '5000', start_ms: String(Date.now() - 60e3) } });
    if (legacy && u.startsWith(B + '/2/broadcasts?')) return J(200, { broadcasts: [{ id: '1yNGaQ', state: 'RUNNING', status: 'Restream', total_watching: '0', start_ms: String(Date.now() - 60e3) }] });
    if (u.startsWith(B + '/2/broadcasts?')) return J(200, { data: st.broadcasts === 'live' ? [{ id: '1yNGaQ', state: 'RUNNING', title: 'Building with X', share_url: 'https://x.com/i/broadcasts/1yNGaQ', image_url_small: 'https://pbs.twimg.com/b/thumb.jpg', total_watching: '0', total_watched: '5000', start_ms: String(Date.now() - 60e3) }, { id: 'old', state: 'ENDED', title: 'old' }] : [{ id: 'old', state: 'ENDED', title: 'Yesterday', total_watched: '40' }] });
    if (u.startsWith(B + '/2/broadcasts/1yNGaQ/chat?')) return J(200, { data: [{ id: '702', author_id: '77', text: 'second', created_at_ms: '2000' }, { id: '701', author_id: '77', text: 'first!', created_at_ms: '1000' }], includes: { users: [{ id: '77', username: 'viewer1', name: 'Viewer One' }] } });
    if (u === B + '/2/broadcasts/chat/mutes' && method === 'POST') return J(200, { data: { muted: true } });
    if (u.startsWith(B + '/2/broadcasts/chat/mutes/') && method === 'DELETE') return J(200, { data: { muted: false } });
    if (u.startsWith(B + '/2/broadcasts/scheduled?')) return J(200, { data: st.sched });
    if (u === B + '/2/broadcasts/scheduled' && method === 'POST') { const b = JSON.parse(opts.body); st.sched.push({ ...b, scheduled_broadcast_id: '9002', state: 'SCHEDULED' }); return J(201, { data: { scheduled_broadcast_id: '9002' } }); }
    if (/\/2\/broadcasts\/scheduled\/\d+\/live$/.test(u)) { st.broadcasts = 'live'; return J(200, { data: { state: 'LIVE' } }); }
    if (/\/2\/broadcasts\/scheduled\/\d+$/.test(u) && method === 'PUT') return J(200, { data: {} });
    if (/\/2\/broadcasts\/scheduled\/\d+$/.test(u) && method === 'DELETE') { st.sched = st.sched.filter((x) => !u.endsWith('/' + x.scheduled_broadcast_id)); return J(200, { data: { deleted: true } }); }
    if (u.startsWith(B + '/2/sources')) return J(200, { data: [{ id: 'src1', name: 'OBS main', is_stream_active: false }] });
    return J(404, {});
  };
  return { f, calls, st };
}
async function connected(m, name) {
  const app = await startApp({ paymentFetch: m.f, xOAuth: { clientId: 'xcid', clientSecret: 'sec', apiBase: B, authUrl: 'https://x.test/i/oauth2/authorize', webhookId: 'wh1', retryMs: 3600000, livePoll: false } });
  const A = await newUser(app, name);
  const r = await A.client.get('/settings/x/connect'); const state = new URL(r.location).searchParams.get('state');
  await A.client.get(`/settings/x/callback?state=${state}&code=c1`);
  return { app, A };
}

test('X live: viewers from total_watching, live status/title/share link, chat subscribe on go-live, history backfill', async () => {
  const m = mockX({ sub: 400 }); const { app, A } = await connected(m, 'xlive1');
  try {
    assert.match((await A.client.get('/settings')).text, /data-x-state="waiting_live"/);
    const subsBefore = m.calls.filter((c) => c.url.endsWith('/activity/subscriptions')).length;
    await app.ctx.xLive.poll(A.user.id);
    const v = app.ctx.chat.viewersPayload(A.user.id);
    assert.deepStrictEqual([v.platforms.x.live, v.platforms.x.count], [true, 321]); assert.strictEqual(v.platforms.x.url, 'https://x.com/i/broadcasts/1yNGaQ');
    assert.strictEqual(app.ctx.chat.liveStatus(A.user.id).x, true);
    assert.ok(m.calls.some((c) => /\/2\/broadcasts\?max_results=100&broadcast\.fields=.*total_watching/.test(c.url)));
    assert.ok(m.calls.some((c) => /\/2\/broadcasts\/1yNGaQ\?/.test(c.url)), 'concurrent viewers are read from the broadcast itself');
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 3, live: true });
    const mixed = app.ctx.chat.viewersPayload(A.user.id);
    assert.strictEqual(mixed.total, 324, 'the header total adds X to the other platforms');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(m.calls.filter((c) => c.url.endsWith('/activity/subscriptions')).length > subsBefore, 'subscribe retried as soon as live');
    const hist = app.ctx.chat.hub.history(A.user.id).filter((x) => x.platform === 'x').map((x) => x.text);
    assert.deepStrictEqual(hist, ['first!', 'second'], 'backfilled oldest first');
    await app.ctx.xLive.backfill(A.user.id, '1yNGaQ');
    assert.strictEqual(app.ctx.chat.hub.history(A.user.id).filter((x) => x.platform === 'x').length, 2, 'no duplicates');
    const s = (await A.client.get('/settings')).text;
    assert.match(s, /data-x-live="1"/); assert.match(s, /Building with X/); assert.match(s, /321 watching/); assert.match(s, /pbs\.twimg\.com\/b\/thumb\.jpg/);
    // peak kept for the recap after the stream ends
    m.st.watching = 900; await app.ctx.xLive.poll(A.user.id); m.st.broadcasts = 'ended'; await app.ctx.xLive.poll(A.user.id);
    assert.strictEqual(app.ctx.chat.viewersPayload(A.user.id).platforms.x.live, false);
    assert.strictEqual(app.ctx.chat.viewersPayload(A.user.id).platforms.x.connected, true, 'connected X stays on the viewer widget with no count');
    const sum = app.ctx.xLive.summary(A.user.id); assert.strictEqual(sum.recap.peak, 900); assert.strictEqual(sum.recap.watched, 5000);
    assert.match((await A.client.get('/settings')).text, /Last stream: Building with X · peak 900 watching/);
  } finally { await app.close(); }
});

test('X moderation: mute / timeout / unmute through mod-everywhere', async () => {
  const m = mockX(); const { app, A } = await connected(m, 'xmod1');
  try {
    await app.ctx.xLive.poll(A.user.id);
    assert.deepStrictEqual(app.ctx.viewers.modCaps(A.user.id).x.can, true);
    app.ctx.chat.ingest(A.user.id, { platform: 'x', id: 'x-1', user: 'troll', displayName: 'Troll', userId: '555', text: 'spam' });
    const h = { 'x-csrf-token': A.csrf };
    const t = await A.client.post('/api/chat/mod-everywhere', { json: { platform: 'x', user: 'troll', action: 'timeout', minutes: 10 }, headers: h });
    assert.strictEqual(t.status, 200); assert.ok(t.json().results.find((r) => r.platform === 'x').ok);
    const mute = m.calls.filter((c) => c.url === B + '/2/broadcasts/chat/mutes'); const body = JSON.parse(mute[0].body);
    assert.strictEqual(body.user_id, '555'); assert.ok(Number(body.end_at_ms) > Date.now() + 9 * 60e3);
    await A.client.post('/api/chat/mod-everywhere', { json: { platform: 'x', user: 'troll', action: 'ban' }, headers: h });
    assert.ok(!('end_at_ms' in JSON.parse(m.calls.filter((c) => c.url === B + '/2/broadcasts/chat/mutes')[1].body)), 'ban = indefinite mute');
    const u = await A.client.post('/api/chat/mod-everywhere', { json: { platform: 'x', user: 'troll', action: 'unban' }, headers: h });
    assert.strictEqual(u.status, 200); assert.ok(m.calls.some((c) => c.method === 'DELETE' && c.url === B + '/2/broadcasts/chat/mutes/555'));
  } finally { await app.close(); }
});

test('X scheduled broadcasts: list, create, edit, delete, go live', async () => {
  const m = mockX({ broadcasts: 'ended' }); const { app, A } = await connected(m, 'xsched1');
  try {
    await app.ctx.xLive.loadSched(A.user.id, true);
    let s = (await A.client.get('/settings')).text;
    assert.match(s, /id="x-scheduled" data-x-access="ok"/); assert.match(s, /Friday stream/); assert.match(s, /OBS main/); assert.match(s, /role="switch" name="replay"/);
    const c = await A.settings('/settings/x/scheduled', { title: 'New show', start: '2031-05-01T20:00', hours: '1.5', source_id: 'src1', chat_option: '2', replay: '1' });
    assert.strictEqual(c.status, 303); assert.match(c.location, /saved=x_scheduled/);
    const cb = JSON.parse(m.calls.find((x) => x.url === B + '/2/broadcasts/scheduled' && x.method === 'POST').body);
    assert.strictEqual(cb.title, 'New show'); assert.strictEqual(cb.source_id, 'src1'); assert.strictEqual(Number(cb.scheduled_end_ms) - Number(cb.scheduled_start_ms), 5400e3); assert.strictEqual(cb.available_for_replay, true); assert.strictEqual(cb.manual_publish, false);
    const past = await A.settings('/settings/x/scheduled', { title: 'x', start: '2001-01-01T10:00', source_id: 'src1' }); assert.match(past.location, /future/);
    await A.settings('/settings/x/scheduled/update', { id: '9001', title: 'Friday stream v2', start: '2031-05-02T20:00', hours: '2', source_id: 'src1' });
    const ub = JSON.parse(m.calls.find((x) => x.method === 'PUT').body); assert.strictEqual(ub.scheduled_broadcast_id, '9001'); assert.strictEqual(ub.title, 'Friday stream v2');
    await A.settings('/settings/x/scheduled/delete', { id: '9001' }); assert.ok(m.calls.some((x) => x.method === 'DELETE' && x.url === B + '/2/broadcasts/scheduled/9001'));
    const gl = await A.settings('/settings/x/scheduled/live', { id: '9002' }); assert.match(gl.location, /saved=x_live/);
    assert.ok(m.calls.some((x) => x.method === 'POST' && x.url === B + '/2/broadcasts/scheduled/9002/live'));
    assert.strictEqual((await A.settings('/settings/x/scheduled/delete', { id: '../x' })).location.includes('Unknown'), true);
    s = (await A.client.get('/settings')).text; assert.doesNotMatch(s, /Friday stream/); assert.match(s, /New show/);
  } finally { await app.close(); }
});

test('X Livestream API not approved: neutral "Needs X Livestream access", no errors; missing scope -> Reconnect X', async () => {
  const m = mockX({ broadcasts: 'forbidden' }); const { app, A } = await connected(m, 'xpend1');
  try {
    await app.ctx.xLive.poll(A.user.id);
    const s = (await A.client.get('/settings')).text;
    assert.match(s, /data-x-access="needs_access"/); assert.match(s, /Needs X Livestream access/); assert.doesNotMatch(s, /X 403/);
    assert.strictEqual(app.ctx.viewers.modCaps(A.user.id).x.why, 'Needs X Livestream access');
    const r = await A.settings('/settings/x/scheduled', { title: 't', start: '2031-01-01T10:00', source_id: 's' }); assert.match(decodeURIComponent(r.location), /Needs X Livestream access/);
  } finally { await app.close(); }
  const m2 = mockX({ scope: 'tweet.read users.read offline.access' }); const c2 = await connected(m2, 'xscope1');
  try {
    const s = (await c2.A.client.get('/settings')).text; assert.match(s, /data-x-access="needs_scope"/); assert.match(s, /Reconnect X<\/a>/);
    assert.strictEqual(c2.app.ctx.viewers.modCaps(c2.A.user.id).x.fix, '/settings/x/connect');
    await c2.app.ctx.xLive.poll(c2.A.user.id); assert.ok(!m2.calls.some((c) => c.url.startsWith(B + '/2/broadcasts')), 'no API calls without the scope');
  } finally { await c2.app.close(); }
});

test('a restream list without a data array still uses total_watching from the broadcast', async () => {
  const m = mockX({ legacy: true }); m.st.watching = 7; const { app, A } = await connected(m, 'xrestream');
  try {
    await app.ctx.xLive.noteBroadcast(A.user.id, '1yNGaQ');
    await app.ctx.xLive.poll(A.user.id);
    const v = app.ctx.chat.viewersPayload(A.user.id);
    assert.deepStrictEqual([v.platforms.x.live, v.platforms.x.count], [true, 7]);
    assert.strictEqual(v.total, 7);
  } finally { await app.close(); }
});
