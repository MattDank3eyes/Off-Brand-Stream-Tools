'use strict';
// Profile: the "Public tip page" switch at the top (own endpoint), payment hint, tip box errors shown in the tip box.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');

test('Public tip page switch: top of Profile, own CSRF-protected endpoint, JSON for the live switch', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    let page = (await A.client.get('/settings/profile')).text;
    const top = page.indexOf('id="visibility"');
    assert.ok(top > 0 && top < page.indexOf('<h2>Avatar</h2>'), 'switch sits at the top, above the profile form');
    assert.match(page, /<input type="checkbox" role="switch" name="enabled" value="1" id="tip-enabled" aria-describedby="tip-state-text">/);
    assert.match(page, /<span id="tip-state-text">Off<\/span>/);
    assert.ok(!/name="tip_enabled"/.test(page), 'no duplicate checkbox in the tip box form');
    assert.match(page, /id="pay-hint"[\s\S]*Tips need Stripe or PayPal[\s\S]*href="\/settings#stripe"/, 'payment hint when nothing is set up');
    assert.match(page, /<script src="\/static\/profile\.js(\?v=\w+)?" defer>/);
    assert.strictEqual((await new Client(app.url).get('/tip/alice')).status, 404, 'off: not public');

    // no-JS form post: goes public even without a payment method, back to Profile with the new state
    let r = await A.settings('/settings/tip-page/visibility', { enabled: '1' });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/settings/profile?saved=tip_on');
    assert.strictEqual(app.store.getProfile(A.user.id).tip_enabled, 1);
    assert.strictEqual((await new Client(app.url).get('/tip/alice')).status, 200, 'public now');
    page = (await A.client.get('/settings/profile?saved=tip_on')).text;
    assert.match(page, /<span id="tip-state-text">Public<\/span>/); assert.match(page, /id="tip-enabled" checked/); assert.match(page, /Your tip page is public/);
    assert.match(page, /id="pay-hint"/, 'hint stays while no payment method exists');

    // saving the tip box leaves public on
    r = await A.settings('/settings/tip-page', { currency: 'USD', min_amount: '2', max_amount: '200', presets: '5, 10', show_recent: '1' });
    assert.strictEqual(r.status, 303);
    const prof = app.store.getProfile(A.user.id);
    assert.strictEqual(prof.tip_enabled, 1); assert.strictEqual(prof.min_amount, 2); assert.strictEqual(prof.presets, '5,10');

    // the live switch (fetch): JSON answer
    const sw = (form, accept = 'application/json') => A.client.post('/settings/tip-page/visibility', { form: { _csrf: A.csrf, ...form }, headers: { accept } });
    r = await sw({});
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json(), { ok: true, tip_enabled: false, payReady: false });
    assert.strictEqual(app.store.getProfile(A.user.id).tip_enabled, 0);
    r = await sw({ enabled: '1' });
    assert.strictEqual(r.json().tip_enabled, true);
    // CSRF + login required, other users untouched
    assert.strictEqual((await A.client.post('/settings/tip-page/visibility', { form: { _csrf: 'nope', enabled: '' }, headers: { accept: 'application/json' } })).status, 403);
    assert.strictEqual(app.store.getProfile(A.user.id).tip_enabled, 1);
    assert.strictEqual((await new Client(app.url).post('/settings/tip-page/visibility', { form: { enabled: '1' } })).status, 303, 'logged out: sent to login');
    const B = await newUser(app, 'bob');
    assert.strictEqual(app.store.getProfile(B.user.id).tip_enabled, 0);

    // with a payment method the hint goes away
    assert.strictEqual((await A.settings('/settings/stripe-checkout', { stripe_link: 'https://buy.stripe.com/test_abc123', secret_key: '' })).status, 303);
    page = (await A.client.get('/settings/profile')).text;
    assert.ok(!page.includes('id="pay-hint"'));
    assert.strictEqual((await sw({ enabled: '1' })).json().payReady, true);
  } finally { await app.close(); }
});

test('tip box: a validation error shows at the top of the tip box (focusable) and keeps what was typed', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const r = await A.settings('/settings/tip-page', { currency: 'USD', min_amount: '50', max_amount: '10', presets: '7, 8', show_top: '1' });
    assert.strictEqual(r.status, 400);
    const box = r.text.indexOf('id="tip-box"'), err = r.text.indexOf('id="form-error"'), form = r.text.indexOf('action="/settings/tip-page"');
    assert.ok(box > 0 && err > box && err < form, 'error box at the top of the tip box, above its form');
    assert.match(r.text, /<div class="flash err" role="alert" id="form-error" tabindex="-1">Maximum tip must be between the minimum and 10000\.<\/div>/);
    assert.match(r.text, /name="min_amount" min="1" max="1000" step="0\.01" value="50"/, 'typed values kept');
    assert.match(r.text, /name="presets" maxlength="60" value="7, 8"/);
    assert.match(r.text, /name="show_top" value="1" checked/);
    assert.strictEqual(app.store.getProfile(A.user.id).min_amount, 1, 'nothing saved');
    // profile form errors still show at the top of the page
    const pr = await A.settings('/settings/profile', { display_name: 'x'.repeat(80) });
    if (pr.status === 400) assert.ok(pr.text.indexOf('id="form-error"') < pr.text.indexOf('id="visibility"'));
  } finally { await app.close(); }
});
