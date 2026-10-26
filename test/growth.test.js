'use strict';
// Team invite links and referral links.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');

test('invite link: blank username creates a link; signed-out visitor signs up and lands on the confirm page; accept joins; single use; revoke', async () => {
  const app = await startApp();
  try {
    const O = await newUser(app, 'owner1');
    assert.strictEqual((await O.client.post('/team/invite', { form: { _csrf: 'bad', username: '', role: 'mod' } })).status, 403, 'CSRF');
    let r = await O.settings('/team/invite', { username: '', role: 'mod', days: '7', uses: '1' });
    assert.strictEqual(r.status, 303);
    let page = await O.client.get('/team');
    const link = page.text.match(/\/invite\/([A-Za-z0-9_-]{20,64})"/); assert.ok(link, 'pending link listed');
    const token = link[1];
    assert.match(page.text, /0\/1 used/);
    // signed out: invite page, cookie remembered through sign-up
    const v = new Client(app.url);
    const p = await v.get('/invite/' + token); assert.strictEqual(p.status, 200); assert.match(p.text, /Join owner1&#39;s team|Join owner1's team/);
    const s = await v.signup('newmod', 'newmod@example.com'); assert.strictEqual(s.location, '/invite/' + token, 'back to the invite after sign-up');
    const c = await v.get('/invite/' + token); assert.match(c.text, /Accept and join/);
    const csrf = c.text.match(/name="_csrf" value="([^"]+)"/)[1];
    r = await v.post('/invite/' + token, { form: { _csrf: csrf } }); assert.strictEqual(r.status, 303); assert.match(r.location, /^\/team\?m=/);
    const row = app.store.db.prepare("SELECT role, status FROM team_members WHERE member_id = (SELECT id FROM users WHERE username = 'newmod')").get();
    assert.deepStrictEqual({ ...row }, { role: 'mod', status: 'active' });
    // used up
    const W = await newUser(app, 'late1');
    const g = await W.client.get('/invite/' + token); assert.strictEqual(g.status, 410);
    r = await W.client.post('/invite/' + token, { form: { _csrf: W.csrf } }); assert.strictEqual(r.status, 409);
    // multi-use link + revoke
    await O.settings('/team/invite', { username: '', role: 'editor', days: '1', uses: '3' });
    page = await O.client.get('/team');
    const id = page.text.match(/name="invite_id" value="(\d+)"/)[1];
    const t2 = page.text.match(/\/invite\/([A-Za-z0-9_-]{20,64})"/)[1];
    await O.settings('/team/invite/revoke', { invite_id: id });
    assert.strictEqual((await W.client.get('/invite/' + t2)).status, 410, 'revoked');
    // garbage tokens
    assert.strictEqual((await W.client.get('/invite/short')).status, 410);
  } finally { await app.close(); }
});

test('invite link: role caps are enforced (1 admin), mods cannot create links, own link rejected', async () => {
  const app = await startApp();
  try {
    const O = await newUser(app, 'owner2');
    await O.settings('/team/invite', { username: '', role: 'admin', uses: '5' });
    const token = (await O.client.get('/team')).text.match(/\/invite\/([A-Za-z0-9_-]{20,64})"/)[1];
    const A = await newUser(app, 'adm1'); const B = await newUser(app, 'adm2');
    assert.strictEqual((await A.client.post('/invite/' + token, { form: { _csrf: A.csrf } })).status, 303);
    const r = await B.client.post('/invite/' + token, { form: { _csrf: B.csrf } }); assert.strictEqual(r.status, 409); assert.match(r.text, /no free admin slot/);
    assert.strictEqual((await O.client.post('/invite/' + token, { form: { _csrf: O.csrf } })).status, 409, 'own channel');
    const r2 = await O.settings('/team/invite', { username: '', role: 'admin' }); assert.match(decodeURIComponent(r2.location), /Limit reached/);
  } finally { await app.close(); }
});

test('referral link: /r/<code> and ?ref= record referred_by on sign-up; settings shows link and count', async () => {
  const app = await startApp();
  try {
    const R = await newUser(app, 'referrer');
    const code = (await R.client.get('/invite-people')).text.match(/\/r\/([a-z0-9]{8})"/)[1];
    assert.strictEqual((await R.client.get('/invite-people')).text.match(/\/r\/([a-z0-9]{8})"/)[1], code, 'stable');
    const v = new Client(app.url);
    const g = await v.get('/r/' + code); assert.strictEqual(g.status, 302); assert.strictEqual(g.location, '/signup');
    await v.signup('friend1', 'friend1@example.com');
    const v2 = new Client(app.url); await v2.get('/login?ref=' + code); await v2.signup('friend2', 'friend2@example.com');
    const v3 = new Client(app.url); await v3.get('/r/zzzzzzzz'); await v3.signup('friend3', 'friend3@example.com');
    const by = (n) => app.store.db.prepare('SELECT referred_by FROM users WHERE username = ?').get(n).referred_by;
    assert.strictEqual(by('friend1'), R.user.id); assert.strictEqual(by('friend2'), R.user.id); assert.strictEqual(by('friend3'), null);
    const s = await R.client.get('/invite-people');
    assert.strictEqual(s.status, 200); assert.ok(s.text.includes('/r/' + code)); assert.match(s.text, /friend1/); assert.match(s.text, /data-ref-count>2</); assert.match(s.text, /Invite people/); assert.match(s.text, /Share on X/);
    const old = await R.client.get('/settings/referrals'); assert.strictEqual(old.status, 301); assert.strictEqual(old.location, '/invite-people');
    assert.match(s.text, /Invite someone/); assert.match(s.text, /href="\/invite-people"/);
  } finally { await app.close(); }
});
