'use strict';
// Team roles: invites, limits, permission matrix (server-side, every route), secrets never shown, immediate removal, audit.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, waitFor } = require('../testlib/helpers');

async function team(app) {
  const A = await newUser(app, 'alice');             // owner
  const [M, E, D, X] = [await newUser(app, 'bob'), await newUser(app, 'carol'), await newUser(app, 'dave'), await newUser(app, 'eve')];
  for (const [U, role] of [[M, 'mod'], [E, 'editor'], [D, 'admin']]) {
    assert.strictEqual((await A.settings('/team/invite', { username: U.user.username, role })).status, 303);
    assert.match((await U.client.get('/dashboard')).text, /You have 1 team invite/);
    assert.match((await U.settings('/team/switch', { owner_id: A.user.id })).location, /not%20on%20that%20team/, 'pending invite gives no access');
    assert.strictEqual((await U.settings('/team/respond', { owner_id: A.user.id, action: 'accept' })).status, 303);
    assert.match((await U.settings('/team/switch', { owner_id: A.user.id })).location, /^\/dashboard$/);
  }
  return { A, M, E, D, X };
}

test('team: permission matrix is enforced server-side on every route; owner-only areas and secrets never reachable', async () => {
  const app = await startApp();
  try {
    const { A, M, E, D } = await team(app);
    app.store.updateProfile(A.user.id, { paypal_client_id: 'PAYPALCLIENTIDXYZ', stripe_link: 'https://buy.stripe.com/test_abc' });
    const tok = A.user.overlay_token;
    const allowed = {
      mod: ['/dashboard', '/dashboard/chat', '/dashboard/links', '/stats', '/api/chat/status', '/api/status'],
      editor: ['/alerts', '/settings/profile', '/settings/media', '/settings/chat', '/stats', '/api/media'],
      admin: ['/dashboard', '/dashboard/chat', '/dashboard/links', '/stats', '/alerts', '/settings/profile', '/settings/media', '/settings/chat'],
    };
    const denied = { mod: ['/alerts', '/settings/profile', '/settings/media', '/settings/chat', '/settings'], editor: ['/dashboard/chat', '/dashboard/links', '/api/chat/stream', '/settings'], admin: ['/settings'] };
    for (const [role, U] of [['mod', M], ['editor', E], ['admin', D]]) {
      for (const p of allowed[role]) {
        const r = await U.client.get(p, { headers: { accept: 'text/html' } });
        assert.strictEqual(r.status, 200, `${role} GET ${p}`);
        assert.ok(!r.text.includes(tok), `${role} ${p} leaks the overlay token`);
        assert.ok(!r.text.includes('PAYPALCLIENTIDXYZ') && !r.text.includes('Stored secret'), `${role} ${p} leaks payment settings`);
      }
      for (const p of denied[role]) assert.strictEqual((await U.client.get(p, { headers: { accept: 'text/html' } })).status, 403, `${role} GET ${p}`);
      // owner-only writes: payment keys, API keys, connected accounts, password, token regeneration
      for (const [p, f] of [['/settings/stripe', { secret: 'whsec_x' }], ['/settings/paypal', { action: 'save', client_id: 'HACK', secret: 'x', mode: 'live' }], ['/settings/stripe-checkout', { action: 'save', stripe_link: 'https://buy.stripe.com/evil' }],
        ['/settings/rumble', { url: 'https://rumble.com/-livestream-api/get-data?key=x' }], ['/settings/password', { current: 'x', password: 'new-password-123', password2: 'new-password-123' }],
        ['/settings/regenerate', { which: 'overlay' }], ['/settings/kick/disconnect', {}], ['/settings/monitor', { platform: 'kick', channel: 'evil' }], ['/settings/chat/relay', { action: 'create' }], ['/settings/stripe/test', {}], ['/settings/paypal/test', {}], ['/settings/stripe/connect', {}], ['/settings/stripe/disconnect', {}]]) {
        assert.strictEqual((await U.settings(p, f)).status, 403, `${role} POST ${p}`);
      }
      const prof = (await U.client.get('/settings/profile')).text;
      if (role !== 'mod') assert.match(prof, /Set up in Settings/);
    }
    const after = app.store.getProfile(A.user.id);
    assert.strictEqual(after.paypal_client_id, 'PAYPALCLIENTIDXYZ'); assert.strictEqual(after.stripe_link, 'https://buy.stripe.com/test_abc');
    assert.strictEqual(app.store.getUser(A.user.id).overlay_token, tok, 'token not regenerated');
    // allowed actions act on the OWNER's channel
    assert.strictEqual((await M.testTip({ donor: 'ModTest', amount: 1, message: 'hi' })).status, 200);
    assert.ok(app.store.recentAlerts(A.user.id, 5).some((a) => a.donor === 'ModTest'), 'mod test tip lands on the owner channel');
    assert.strictEqual((await M.settings('/settings/profile', { display_name: 'x' })).status, 403, 'mod cannot edit the profile');
    assert.strictEqual((await E.client.post('/api/chat/tts', { json: { action: 'pause' }, headers: { 'x-csrf-token': E.csrf } })).status, 403, 'editor cannot control TTS');
    assert.strictEqual((await E.settings('/settings/giphy', { giphy_key: 'abcdefghijklmnopqrstu' })).status !== 403, true, 'editor can set GIPHY');
    // admin: manage mods/editors, not the admin slot
    assert.match((await D.settings('/team/invite', { username: 'eve', role: 'admin' })).location, /Only%20the%20owner/);
    assert.strictEqual((await M.settings('/team/invite', { username: 'eve', role: 'mod' })).status, 403, 'mod cannot manage the team');
    assert.strictEqual((await E.settings('/team/invite', { username: 'eve', role: 'mod' })).status, 403, 'editor cannot manage the team');
    assert.match((await D.settings('/team/invite', { username: 'eve', role: 'mod' })).location, /Invite%20sent/);
    const dm = app.store.db.prepare("SELECT member_id FROM team_members WHERE owner_id = ? AND role = 'admin'").get(A.user.id).member_id;
    assert.match((await D.settings('/team/remove', { member_id: dm })).location, /Only%20the%20owner/);
    // audit log: owner + admin see it, mod does not
    const at = (await A.client.get('/team')).text;
    for (const s of ['invite', 'accept', 'POST /api/test-tip']) assert.ok(at.includes(s), 'audit: ' + s);
    assert.match((await D.client.get('/team')).text, /id="audit"/);
    assert.ok(!(await M.client.get('/team')).text.includes('id="audit"'));
    // nav shows only allowed items + the channel switcher
    const nav = (await E.client.get('/alerts')).text;
    assert.match(nav, /class="switcher"/); assert.match(nav, /Managing<\/span><b>alice<\/b>/);
    assert.ok(!nav.includes('href="/settings"') && !nav.includes('href="/dashboard/chat"') && nav.includes('href="/dashboard"'), 'editor nav hides owner-only and mod pages, keeps their dashboard');
  } finally { await app.close(); }
});

test('team: limits 5/3/1 hold server-side; forged channel cookie gives nothing; removal is immediate (incl. open live stream)', async () => {
  const app = await startApp();
  try {
    const { A, M, X } = await team(app);
    const extra = []; for (let i = 0; i < 9; i++) { app.store.createUser({ username: 'user' + i, email: `user${i}@example.com`, passwordHash: 'x' }); extra.push({ user: app.store.getUserByUsername('user' + i) }); }
    for (let i = 0; i < 4; i++) assert.match((await A.settings('/team/invite', { username: extra[i].user.username, role: 'mod' })).location, /Invite%20sent/);
    assert.match((await A.settings('/team/invite', { username: extra[4].user.username, role: 'mod' })).location, /Limit%20reached/, '6th moderator refused');
    for (let i = 5; i < 7; i++) assert.match((await A.settings('/team/invite', { username: extra[i].user.username, role: 'editor' })).location, /Invite%20sent/);
    assert.match((await A.settings('/team/invite', { username: extra[7].user.username, role: 'editor' })).location, /Limit%20reached/, '4th editor refused');
    assert.match((await A.settings('/team/invite', { username: extra[8].user.username, role: 'admin' })).location, /Limit%20reached/, '2nd admin refused');
    assert.match((await A.settings('/team/invite', { username: 'nobody-here', role: 'mod' })).location, /No%20user/);
    // forged "managing" cookie for a channel you're not on: own account only, writes refused
    X.client.jar.set('mg', String(A.user.id));
    const xd = (await X.client.get('/dashboard')).text;
    assert.ok(!xd.includes('Managing</span><b>alice'), 'no access via forged cookie');
    X.client.jar.set('mg', String(A.user.id));
    assert.strictEqual((await X.testTip({ donor: 'Forged', amount: 1 })).status, 403);
    assert.ok(!app.store.recentAlerts(A.user.id, 20).some((a) => a.donor === 'Forged'));
    // removal: open SSE stream ends, next request is refused
    const ctrl = new AbortController();
    const sse = await fetch(app.url + '/api/chat/stream', { headers: { cookie: M.client.cookieHeader() }, signal: ctrl.signal });
    assert.strictEqual(sse.status, 200);
    const reader = sse.body.getReader(); let ended = false;
    (async () => { try { for (;;) { const { done } = await reader.read(); if (done) break; } } catch { /* aborted */ } ended = true; })();
    const mid = M.user.id;
    assert.match((await A.settings('/team/remove', { member_id: mid })).location, /Removed/);
    await waitFor(() => ended, 3000, 'live stream closed on removal');
    assert.strictEqual((await M.testTip({ donor: 'Removed', amount: 1 })).status, 403);
    M.client.jar.set('mg', String(A.user.id));
    assert.strictEqual((await M.client.get('/api/chat/status')).status, 403);
    assert.ok(!app.store.recentAlerts(A.user.id, 20).some((x) => x.donor === 'Removed'));
    assert.match((await M.client.get('/dashboard')).text, /Managing|Dashboard/);   // back on their own account
    ctrl.abort();
  } finally { await app.close(); }
});
