'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser, overlay, waitFor, sleep, signStripe } = require('../testlib/helpers');
const { createMockPayments } = require('../testlib/mock-payments');
const { parseMediaUrl } = require('../src/voices');
const { twitchEventToAlert } = require('../src/chat/adapters/twitch-events');
const { TtsService } = require('../src/chat/tts/service');

const WHSEC = 'whsec_test_connect_platform_123456';
test('media url parsing', () => {
  assert.deepStrictEqual(parseMediaUrl('https://youtu.be/dQw4w9WgXcQ?t=42').value, { kind: 'youtube', id: 'dQw4w9WgXcQ', start: 42 });
  assert.strictEqual(parseMediaUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ').value.id, 'dQw4w9WgXcQ');
  assert.deepStrictEqual(parseMediaUrl('https://clips.twitch.tv/FunnyClipSlug-abc').value, { kind: 'twitch_clip', id: 'FunnyClipSlug-abc', start: 0 });
  assert.ok(parseMediaUrl('https://evil.example/x').error); assert.ok(parseMediaUrl('http://youtu.be/dQw4w9WgXcQ').error);
});
test('twitch eventsub -> alerts', () => {
  assert.strictEqual(twitchEventToAlert('channel.cheer', { user_name: 'Bob', bits: 250, message: 'gg' }).amount, 2.5);
  assert.strictEqual(twitchEventToAlert('channel.subscription.gift', { user_name: 'Al', total: 5 }).count, 5);
  assert.strictEqual(twitchEventToAlert('channel.subscribe', { user_name: 'X', is_gift: true }), null);
});
test('!voice chat command: permissions, voice routed to synth', async () => {
  const sent = []; const synth = [];
  const mk = (perm) => new TtsService({ userId: 1, getSettings: () => ({ mode: 'off', maxChars: 200, perMinute: 60, userCooldownSec: 0, maxQueue: 10, volume: 1 }),
    sink: { info: () => ({ connected: true, voices: 1 }), send: (m) => { sent.push(m); return true; } }, engines: { available: () => false },
    voiceCommand: (raw) => (/^!robot /.test(raw) ? { voiceId: 'robot', label: 'Robot', text: raw.slice(7), perm } : null),
    voiceSynth: async (v, t) => { synth.push([v, t]); return '/chat-audio/tok/abcdefgh123'; } });
  const msg = (text, badges = []) => ({ kind: 'chat', platform: 'twitch', user: 'zed', displayName: 'Zed', text, fragments: [{ type: 'text', text }], badges, id: 'm' + Math.random() });
  const s1 = mk('everyone');
  assert.strictEqual(s1.consider(msg('hello')).skipped, 'off');
  assert.ok(s1.consider(msg('!robot hello world')).queued);
  await waitFor(() => sent.length === 1);
  assert.deepStrictEqual(synth[0], ['robot', 'hello world']); assert.strictEqual(sent[0].audioUrl, '/chat-audio/tok/abcdefgh123');
  const s2 = mk('mods');
  assert.strictEqual(s2.consider(msg('!robot hi')).skipped, 'voice_not_mod');
  assert.ok(s2.consider(msg('!robot hi', [{ type: 'moderator', text: 'moderator' }])).queued);
  s1.close(); s2.close();
});

test('AI voice + media share tips: validation, media review queue, approve plays video, verified signed-in tipper', async () => {
  const mock = await createMockPayments({}).listen();
  const app = await startApp({ stripeApiBase: mock.base, stripeConnectBase: mock.base, stripeConnect: { clientId: 'ca_MOCKCLIENT123', platformKey: mock.platformKey, webhookSecret: WHSEC, feePercent: 0 } });
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5,10' });
    await A.settings('/settings/tip-page/visibility', { enabled: '1' });
    const r = await A.settings('/settings/stripe/connect', {}); const st = new URL(r.location).searchParams.get('state');
    mock.state.connectCodes.set('ac_1AliceMockAcct', 'acct_1AliceMockAcct');
    await A.client.get(`/auth/stripe/callback?code=ac_1AliceMockAcct&state=${encodeURIComponent(st)}`);
    await A.settings('/settings/voices', { tts_tips: '1', tts_min: '3', media: '1', media_min: '5', media_max_sec: '30', v_robot: '1', v_deep: '1', chat_cmds: '1', chat_perm: 'subs' });
    const oA = await overlay(app, A.user.overlay_token);
    const c = new Client(app.url); const page = await c.get('/tip/alice');
assert.match(page.text, /value="robot"/); assert.match(page.text, /data-sample="\/voice-sample\/robot"/); assert.ok(!/value="chipmunk"/.test(page.text));
    assert.match(page.text, /Sign in<\/a> to tip under a verified name/);
    const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const co = (f) => c.post('/tip/alice/checkout', { form: { _csrf: csrf, agree: '1', provider: 'stripe', donor: 'Q', ...f } });
    assert.match((await co({ tip_type: 'tts', amount: '2', voice: 'robot', message: 'hi' })).text, /AI voice tips start at 3.00/);
    assert.match((await co({ tip_type: 'tts', amount: '5', voice: 'chipmunk', message: 'hi' })).text, /Pick a voice/);
    assert.match((await co({ tip_type: 'media', amount: '6', media_url: 'https://evil.example/v' })).text, /Only YouTube links/);
    assert.strictEqual((await co({ tip_type: 'media', amount: '6', media_url: 'https://youtu.be/dQw4w9WgXcQ', message: 'watch this' })).status, 303);
    const call = mock.find((x) => x.path === '/v1/checkout/sessions' && x.method === 'POST').pop();
    const pid = call.form['metadata[pending_tip_id]'];
    const evt = { id: 'evt_media1', type: 'checkout.session.completed', account: 'acct_1AliceMockAcct', data: { object: { id: 'cs_m1', object: 'checkout.session', amount_total: 600, currency: 'usd', payment_status: 'paid', client_reference_id: pid, metadata: { pending_tip_id: pid } } } };
    const body = JSON.stringify(evt);
    const w = await fetch(`${app.url}/webhook/stripe-connect`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, WHSEC) }, body });
    assert.strictEqual((await w.json()).review, true);
    await sleep(150); assert.strictEqual(oA.tips().length, 0, 'media waits for review');
    const dash = await A.client.get('/dashboard'); assert.match(dash.text, /Media queue/); assert.match(dash.text, /Waiting for approval/); assert.match(dash.text, /never refunded automatically/); assert.match(dash.text, /dQw4w9WgXcQ/);
    await A.settings('/tips/review', { id: pid, action: 'approve' });
    await waitFor(() => oA.tips().length === 1, 2000, 'media alert');
    assert.deepStrictEqual(oA.tips()[0].media, { kind: 'youtube', id: 'dQw4w9WgXcQ', start: 0, seconds: 30 });
    await A.settings('/tips/review', { id: pid, action: 'approve' }); await sleep(100); assert.strictEqual(oA.tips().length, 1, 'once');
    // signed-in tipper (alice tipping herself is fine for the test): verified checkbox shown, donor forced to username
    const own = await A.client.get('/tip/alice'); assert.match(own.text, /Tip as <b>@alice<\/b>/);
    const csrf2 = own.text.match(/name="_csrf" value="([^"]+)"/)[1];
    await A.client.post('/tip/alice/checkout', { form: { _csrf: csrf2, agree: '1', provider: 'stripe', amount: '5', donor: 'Fake', verified: '1', message: '' } });
    const c2 = mock.find((x) => x.path === '/v1/checkout/sessions' && x.method === 'POST').pop();
    assert.strictEqual(c2.form['metadata[donor]'], 'alice');
    oA.ws.close();
  } finally { await app.close(); await mock.close(); }
});
