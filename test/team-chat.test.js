'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');

test('team chat: owner + members share a private chat, outsiders and removed members are cut off', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'tcowner'); const M = await newUser(app, 'tcmod'); const X = await newUser(app, 'tcout');
    await A.settings('/team/invite', { username: 'tcmod', role: 'mod' });
    await M.settings('/team/respond', { owner_id: A.user.id, action: 'accept' });
    await M.settings('/team/switch', { owner_id: A.user.id });
    const say = (U, json) => U.client.post('/api/team-chat', { json, headers: { 'x-csrf-token': U.csrf } });
    assert.strictEqual((await say(M, { text: 'hey @tcowner, raid incoming' })).status, 200);
    assert.strictEqual((await M.client.post('/api/team-chat', { json: { text: 'no csrf' } })).status, 403, 'CSRF required');
    assert.strictEqual((await say(M, { text: '   ' })).status, 400);
    const h = (await A.client.get('/api/team-chat')).json();
    assert.strictEqual(h.messages.length, 1); assert.strictEqual(h.messages[0].role, 'mod'); assert.strictEqual(h.messages[0].user, 'tcmod');
    assert.strictEqual((await X.client.get('/api/team-chat')).json().messages.length, 0, 'outsider sees only their own channel');
    const own = (await say(A, { text: '<b>thanks</b>' })).json();
    assert.strictEqual((await say(M, { delete: own.id })).status, 400, 'mod cannot delete the owner\'s message');
    assert.strictEqual((await say(A, { delete: h.messages[0].id })).status, 200, 'owner deletes any');
    const dash = await A.client.get('/dashboard'); assert.match(dash.text, /data-team-chat/); assert.match(dash.text, /Team chat/);
    assert.strictEqual((await M.client.get('/team-chat')).status, 200);
    // live stream for the mod, then removal closes it and blocks posting
    const ac = new AbortController();
    const r = await fetch(app.url + '/api/team-chat/stream', { headers: { cookie: M.client.cookieHeader() }, signal: ac.signal });
    const rd = r.body.getReader(); let buf = '';
    while (!buf.includes('event: hello')) buf += new TextDecoder().decode((await rd.read()).value);
    await A.settings('/team/remove', { member_id: M.user.id });
    let done = false; const t0 = Date.now();
    while (!done && Date.now() - t0 < 3000) { const c = await rd.read(); if (c.done) done = true; else buf += new TextDecoder().decode(c.value); }
    assert.ok(done && buf.includes('event: revoked'), 'stream closed on removal');
    assert.strictEqual((await say(M, { text: 'still here?' })).status, 403);
    ac.abort();
  } finally { await app.close(); }
});

test('team member dashboards are tailored per role', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'rvowner'); const M = await newUser(app, 'rvmod'); const E = await newUser(app, 'rveditor');
    for (const [U, role] of [[M, 'mod'], [E, 'editor']]) {
      await A.settings('/team/invite', { username: U.user.username, role });
      await U.settings('/team/respond', { owner_id: A.user.id, action: 'accept' });
      await U.settings('/team/switch', { owner_id: A.user.id });
    }
    const m = (await M.client.get('/dashboard')).text, e = (await E.client.get('/dashboard')).text, o = (await A.client.get('/dashboard')).text;
    assert.match(m, /You(&#39;|')re moderating for rvowner/); assert.match(e, /You(&#39;|')re editing for rvowner/); assert.doesNotMatch(o, /role-bar/);
    for (const k of ['chat', 'media', 'tts', 'links']) assert.match(m, new RegExp(`data-card="${k}"`), 'mod sees ' + k);
    for (const k of ['connections', 'streaminfo']) assert.doesNotMatch(m, new RegExp(`data-card="${k}"`), 'mod hides ' + k);
    for (const k of ['streaminfo', 'teamchat', 'overlay', 'preview']) assert.match(e, new RegExp(`data-card="${k}"`), 'editor sees ' + k);
    for (const k of ['chat', 'media', 'tts', 'connections']) assert.doesNotMatch(e, new RegExp(`data-card="${k}"`), 'editor hides ' + k);
    assert.match(o, /id="dash-edit" aria-pressed/); assert.doesNotMatch(m, /id="dash-edit" aria-pressed/);
    const lay = await M.client.post('/api/dash/layout', { json: { reset: true }, headers: { 'x-csrf-token': M.csrf } });
    assert.strictEqual(lay.status, 403, 'members cannot change the owner\'s layout');
  } finally { await app.close(); }
});
