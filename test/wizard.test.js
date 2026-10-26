'use strict';
// First-run setup wizard: sign-up lands on /setup, progress from real state, skip / resume / back / finish.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');

test('setup wizard: signup redirect, steps, skip and resume, test alert ticks, done state', async () => {
  const app = await startApp();
  try {
    const c = new Client(app.url);
    const r = await c.signup('wizzy', 'wizzy@example.com');
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/setup?welcome=1');
    const U = await newUser(app, 'wiz');
    let p = await U.client.get('/setup');
    assert.strictEqual(p.status, 200);
    assert.match(p.text, /Step 1 of 4/); assert.match(p.text, /Connect your platforms/); assert.match(p.text, /Rumble/);
    assert.match(p.text, /aria-valuenow="0"/);
    const go = (action, step) => U.settings('/setup', { action, step });
    let x = await go('skip', 'platforms'); assert.strictEqual(x.location, '/setup?step=stripe');
    assert.deepStrictEqual(app.store.getProfile(U.user.id).wizard.skipped, ['platforms']);
    p = await U.client.get('/setup');
    assert.match(p.text, /Step 2 of 4/, 'resumes at the first step neither done nor skipped');
    assert.match(p.text, /skipped/);
    x = await go('back', 'stripe'); assert.strictEqual(x.location, '/setup?step=platforms');
    await go('skip', 'stripe');
    p = await U.client.get('/setup');
    assert.match(p.text, /Add your overlay to OBS/); assert.ok(p.text.includes(`/studio/${U.refresh().overlay_token}`));
    await go('skip', 'obs');
    p = await U.client.get('/setup'); assert.match(p.text, /id="wz-test"/);
    assert.strictEqual((await U.testTip({ donor: 'T', amount: 5, currency: 'USD', message: '' })).status, 200);
    p = await U.client.get('/setup?step=test'); assert.match(p.text, /pill ok">done/);
    x = await go('next', 'test'); assert.strictEqual(x.location, '/setup?step=done');
    p = await U.client.get('/setup'); assert.match(p.text, /Setup saved/); assert.match(p.text, /1\/4 steps done/);
    x = await go('finish'); assert.strictEqual(x.location, '/dashboard');
    assert.strictEqual(app.store.getProfile(U.user.id).wizard.finished, true);
    assert.match((await U.client.get('/settings')).text, /href="\/setup">Setup wizard/);
    assert.ok([302, 303].includes((await new Client(app.url).get('/setup')).status), 'login required');
  } finally { await app.close(); }
});
