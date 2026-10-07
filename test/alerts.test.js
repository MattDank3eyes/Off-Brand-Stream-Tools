'use strict';
// Custom alert rules: matching (shared overlay module), settings CRUD + validation, overlay config push, preview.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, overlay, waitFor, sleep } = require('../testlib/helpers');
const { pickRule, renderTemplate, FONTS } = require('../public/static/alert-core');

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(60, 3)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const RULE = { event_type: 'tip', min_amount: '0', name: 'base', template: '{donor} tipped {amount}!', tts: '1', voice: '', duration_ms: '6000',
  text_color: '#ffffff', bg_color: '#101010', accent_color: '#53fc18', font: 'system', image_source: 'none', enabled: '1' };

test('alert-core: highest tier that fits, per event type, enabled only; template rendering', () => {
  const rules = [
    { id: 1, event_type: 'tip', min_amount: 0, enabled: true }, { id: 2, event_type: 'tip', min_amount: 10, enabled: true },
    { id: 3, event_type: 'tip', min_amount: 50, enabled: false }, { id: 4, event_type: 'rant', min_amount: 0, enabled: true },
    { id: 5, event_type: 'tip', min_amount: 10, enabled: true },
  ];
  assert.strictEqual(pickRule(rules, { event_type: 'tip', amount: 5 }).id, 1);
  assert.strictEqual(pickRule(rules, { event_type: 'tip', amount: 10 }).id, 5, 'tie -> newest');
  assert.strictEqual(pickRule(rules, { event_type: 'tip', amount: 999 }).id, 5, 'disabled tier skipped');
  assert.strictEqual(pickRule(rules, { amount: 3 }).id, 1, 'missing type = tip');
  assert.strictEqual(pickRule(rules, { event_type: 'rant', amount: 3 }).id, 4);
  assert.strictEqual(pickRule(rules, { event_type: 'follow', amount: 0 }), null);
  assert.strictEqual(pickRule([{ id: 9, event_type: 'tip', min_amount: 5, enabled: true }], { event_type: 'tip', amount: 4.99 }), null);
  const fmt = (a, c) => `$${a.toFixed(2)} ${c}`;
  assert.strictEqual(renderTemplate('{donor} tipped {amount}! {message} ({platform}/{source}/{type}) {unknown}', { donor: 'Al', amount: 5, currency: 'USD', message: 'hi', platform: 'any', source: 'paypal' }, fmt),
    'Al tipped $5.00 USD! hi (any/paypal/tip) {unknown}');
  assert.strictEqual(renderTemplate('<b>{donor}</b>', { donor: '<img src=x>' }), '<b><img src=x></b>', 'plain text: the overlay renders with textContent');
  assert.strictEqual(renderTemplate('{name} / {user} / {donor}', { donor: 'Al', amount: 1 }), 'Al / Al / Al', 'name and user are aliases of donor');
  assert.ok(FONTS.system && FONTS.impact);
});

test('alert rules: create/edit/delete with validation, uploads, config pushed to the overlay, preview not stored', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const up = (U, kind, body) => U.client.post(`/api/media?kind=${kind}`, { body, headers: { 'x-csrf-token': U.csrf } });
    assert.strictEqual((await A.client.get('/settings/alerts')).status, 200);
    const o = await overlay(app, A.user.overlay_token);
    await waitFor(() => o.msgs.some((m) => m.type === 'config'), 2000, 'config');
    assert.deepStrictEqual(o.msgs[0].rules, []); assert.strictEqual(o.msgs[0].giphy, null);

    for (const [k, v] of [['event_type', 'raid'], ['template', ''], ['template', 'x'.repeat(201)], ['text_color', 'red'], ['duration_ms', '500'], ['font', 'papyrus'], ['min_amount', '-1'], ['image_source', 'giphy'], ['image_source', 'upload'], ['sound_media', 'nonexistentmediaid1234']]) {
      assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, [k]: v })).status, 400, `${k}=${v}`);
    }
    const sound = (await up(A, 'sound', MP3)).json().id;
    const image = (await up(A, 'image', PNG)).json().id;
    const bobImage = (await up(B, 'image', PNG)).json().id;
    assert.strictEqual((await up(A, 'sound', PNG)).status, 415, 'PNG is not a sound');
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, image_source: 'upload', image_media: bobImage })).status, 400, "can't use another user's media");
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, image_source: 'upload', image_media: sound })).status, 400, 'sound is not an image');

    // GIPHY rules need the streamer's own key
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, event_type: 'rant', image_source: 'giphy', giphy_id: 'xT4uQulxzV39haRFjG' })).status, 400);
    await A.settings('/settings/tip-page', { tip_enabled: '', currency: 'USD', min_amount: '1', max_amount: '100', presets: '', giphy_key: 'GiphyPublicKey12345', giphy_rating: 'g' });
    assert.strictEqual((await A.settings('/settings/alerts', RULE)).status, 303);
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, name: 'big', min_amount: '20', template: 'WOW {donor}!', sound_media: sound, image_source: 'upload', image_media: image, text_color: '#FFEE00', font: 'impact', tts: '' })).status, 303);
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, event_type: 'rant', image_source: 'giphy', giphy_id: 'xT4uQulxzV39haRFjG' })).status, 303);
    const rules = app.store.listRules(A.user.id);
    assert.strictEqual(rules.length, 3);
    assert.strictEqual(app.store.listRules(B.user.id).length, 0);
    await waitFor(() => o.msgs.filter((m) => m.type === 'config').length >= 4, 2000, 'config pushed per save');
    const cfgMsg = o.msgs.filter((m) => m.type === 'config').pop();
    const big = cfgMsg.rules.find((r) => r.min_amount === 20);
    assert.deepStrictEqual([big.template, big.text_color, big.font, big.tts, big.sound_url, big.image_url], ['WOW {donor}!', '#ffee00', 'impact', false, `/media/${sound}`, `/media/${image}`]);
    assert.strictEqual(cfgMsg.rules.find((r) => r.event_type === 'rant').giphy_id, 'xT4uQulxzV39haRFjG');
    assert.strictEqual(pickRule(cfgMsg.rules, { event_type: 'tip', amount: 25 }).id, big.id);
    // settings page lists rules, escaped
    const page = (await A.client.get('/settings/alerts')).text;
    assert.ok(page.includes('WOW {donor}!') && page.includes(`data-preview="${big.id}"`));
    // edit
    assert.strictEqual((await A.settings('/settings/alerts', { ...RULE, id: String(big.id), name: 'big', min_amount: '25', template: 'HUGE {donor}', image_source: 'none', sound_media: sound })).status, 303);
    assert.strictEqual(app.store.getRule(A.user.id, big.id).template, 'HUGE {donor}');
    assert.strictEqual(app.store.getRule(A.user.id, big.id).image_media, null);
    assert.strictEqual((await B.settings('/settings/alerts', { ...RULE, id: String(big.id) })).status, 404, "B can't edit A's rule");
    assert.strictEqual((await A.client.get(`/settings/alerts?edit=${big.id}`)).status, 200);
    assert.strictEqual((await B.client.get(`/settings/alerts?edit=${big.id}`)).status, 404);

    // preview: delivered to the overlay with rule_id, not stored
    const before = app.store.recentAlerts(A.user.id, 50).length;
    const pv = await A.client.post('/api/alerts/preview', { json: { rule_id: big.id }, headers: { 'x-csrf-token': A.csrf } });
    assert.strictEqual(pv.status, 200); assert.strictEqual(pv.json().delivered, true);
    await waitFor(() => o.tips().some((t) => t.preview), 2000, 'preview');
    const p = o.tips().find((t) => t.preview);
    assert.strictEqual(p.rule_id, big.id); assert.strictEqual(p.amount, 25);
    assert.strictEqual(app.store.recentAlerts(A.user.id, 50).length, before, 'preview not stored');
    assert.strictEqual((await A.client.post('/api/alerts/preview', { json: { rule_id: big.id } })).status, 403, 'CSRF');
    assert.strictEqual((await B.client.post('/api/alerts/preview', { json: { rule_id: big.id }, headers: { 'x-csrf-token': B.csrf } })).status, 404);

    // delete: rule gone; its files stay in the media library (deleted there explicitly)
    assert.strictEqual((await B.settings('/settings/alerts/delete', { id: String(big.id) })).status, 404);
    assert.strictEqual((await A.settings('/settings/alerts/delete', { id: String(big.id) })).status, 303);
    assert.strictEqual(app.store.getRule(A.user.id, big.id), undefined);
    assert.strictEqual((await fetch(`${app.url}/media/${sound}`)).status, 200, 'kept in the library');
    assert.strictEqual((await A.settings('/settings/media/delete', { id: sound })).status, 303);
    assert.strictEqual((await fetch(`${app.url}/media/${sound}`)).status, 404);
    // GIPHY key reaches the overlay config once set
    await A.settings('/settings/tip-page', { tip_enabled: '', currency: 'USD', min_amount: '1', max_amount: '100', presets: '', giphy_key: 'GiphyPublicKey12345', giphy_rating: 'g' });
    await waitFor(() => { const c = o.msgs.filter((m) => m.type === 'config').pop(); return c.giphy && c.giphy.key === 'GiphyPublicKey12345' && c.giphy.rating === 'g'; }, 2000, 'giphy in config');
    // overlay page CSP allows GIPHY API + media only
    const ov = await fetch(`${app.url}/overlay/${A.user.overlay_token}`);
    assert.match(ov.headers.get('content-security-policy'), /media-src 'self' https:\/\/\*\.giphy\.com/);
    assert.match(await ov.text(), /alert-core\.js/);
    assert.ok(!app.logger.lines.join('\n').includes('GiphyPublicKey12345'), 'GIPHY key not logged');
    o.ws.close();
  } finally { await app.close(); }
});

test('events carry event_type and gif_id; rants are typed "rant"', async () => {
  const { normalize } = require('../src/events');
  assert.strictEqual(normalize({ amount: 1, event_type: 'follow' }).event.event_type, 'follow');
  assert.strictEqual(normalize({ amount: 1, event_type: 'bogus' }).event.event_type, 'tip');
  assert.strictEqual(normalize({ amount: 1, gif_id: 's:abc123' }).event.gif_id, 's:abc123');
  assert.strictEqual(normalize({ amount: 1, gif_id: 'https://evil.example/x.gif' }).event.gif_id, '', 'only GIPHY ids, never URLs');
  assert.match(require('fs').readFileSync(require.resolve('../src/pollers'), 'utf8'), /event_type: 'rant'/);
  await sleep(0);
});
