'use strict';
// Dashboard TTS controls (play/pause, skip, clear, rate, interval; persisted + pushed live) and the link catcher.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, waitFor } = require('../testlib/helpers');
const { chatSocket } = require('../testlib/chat-helpers');
const { extractLinks, normalizeUrl } = require('../src/chat/links');
const { prepareSpeech } = require('../src/chat/tts/filter');
const { TtsService } = require('../src/chat/tts/service');
const { DEFAULTS, merge, validateTtsControls } = require('../src/chat/settings');
const { makeMessage } = require('../src/chat/model');

function fakeTimers() {
  const q = [];
  return { q, setTimeout: (fn, ms) => { const t = { fn, ms }; q.push(t); return t; }, clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); }, async runNext() { const t = q.shift(); await t.fn(); await new Promise((r) => setImmediate(r)); return t.ms; } };
}

test('link extraction: http(s), www., bare domains; punctuation trimmed; unsafe schemes and credentials rejected', () => {
  assert.deepStrictEqual(extractLinks('look https://example.com/a?b=1. and (http://foo.org/x) or www.bar.net/y!'),
    ['https://example.com/a?b=1', 'http://foo.org/x', 'https://www.bar.net/y']);
  assert.deepStrictEqual(extractLinks('go to kick.com/smokestreamer, now'), ['https://kick.com/smokestreamer']);
  assert.deepStrictEqual(extractLinks('wiki https://en.wikipedia.org/wiki/Foo_(bar)'), ['https://en.wikipedia.org/wiki/Foo_(bar)']);
  assert.deepStrictEqual(extractLinks('mail me bob@gmail.com'), [], 'email addresses are not links');
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://x.com/a', 'file:///etc/passwd', 'vbscript:msgbox', 'https://paypal.com@evil.example/login'])
    assert.deepStrictEqual(extractLinks(bad), [], bad);
  assert.strictEqual(normalizeUrl('https://evil.example/"><script>alert(1)</script>'), 'https://evil.example/%22%3E%3Cscript%3Ealert(1)%3C/script%3E', 'URL parser percent-encodes markup');
  assert.deepStrictEqual(extractLinks('https://a.com https://a.com https://a.com'), ['https://a.com/'], 'deduped per message');
  assert.strictEqual(extractLinks(Array.from({ length: 30 }, (_, i) => `https://s${i}.com`).join(' ')).length, 10, 'max 10 per message');
  assert.strictEqual(normalizeUrl('https://' + 'a'.repeat(2100) + '.com'), null, 'overlong URL rejected');
});

test('chat TTS still reads links as "link"', () => {
  const p = prepareSpeech([{ type: 'text', text: 'check https://example.com/x and kick.com/abc now' }], { links: 'replace' });
  assert.ok(!/example|kick\.com/.test(p.text), p.text);
  assert.match(p.text, /check link and link now/);
});

test('TTS service: interval between messages, skip resets it, pause is persisted in settings', async () => {
  let now = 1000;
  const timers = fakeTimers(); const sent = [];
  const settings = merge(DEFAULTS, { tts: { mode: 'all', readUsername: false, perMinute: 100, userCooldownSec: 0, intervalSec: 5 } }).tts;
  const svc = new TtsService({ userId: 1, getSettings: () => settings, now: () => now, timers, engines: { available: () => false }, synth: async () => '',
    sink: { info: () => ({ connected: true, voices: 3 }), send: (m) => { sent.push(m); return true; } } });
  const msg = (text) => makeMessage({ platform: 'kick', user: 'v' + Math.random().toString(36).slice(2, 6), text });
  const tts = () => sent.filter((m) => m.type === 'tts');
  svc.consider(msg('one')); svc.consider(msg('two')); svc.consider(msg('three'));
  assert.deepStrictEqual(tts().map((m) => m.text), ['one']);
  svc.done(tts()[0].id, true);
  assert.strictEqual(tts().length, 1, 'waits for the interval');
  assert.strictEqual(svc.status().nextInMs, 5000);
  const wait = timers.q.find((t) => t.ms >= 5000); assert.ok(wait, 'pump scheduled after the interval');
  now += 5000; await wait.fn();
  assert.deepStrictEqual(tts().map((m) => m.text), ['one', 'two']);
  svc.done(tts()[1].id, true);
  svc.skip();                                           // skip = go on now
  assert.deepStrictEqual(tts().map((m) => m.text), ['one', 'two', 'three']);
  // interval shortened live while waiting
  svc.consider(msg('four')); svc.done(tts()[2].id, true);
  assert.strictEqual(tts().length, 3);
  settings.intervalSec = 0; svc.settingsChanged();
  assert.strictEqual(tts().length, 4, 'interval 0 plays at once');
  // rate is read per message (live)
  settings.rate = 1.75; svc.done(tts()[3].id, true); svc.consider(msg('five'));
  assert.strictEqual(tts()[4].rate, 1.75);
  // persisted paused flag is honoured by a new service (app restart)
  const s2 = new TtsService({ userId: 1, getSettings: () => ({ ...settings, paused: true }), now: () => now, timers, engines: { available: () => false }, synth: async () => '', sink: { info: () => ({ connected: true }), send: () => true } });
  assert.strictEqual(s2.status().paused, true);
  assert.deepStrictEqual(validateTtsControls({ rate: 3 }), { error: 'rate must be 0.5-2' });
  assert.deepStrictEqual(validateTtsControls({ intervalSec: -1 }), { error: 'intervalSec must be 0-30' });
  assert.deepStrictEqual(validateTtsControls({ rate: '0.5', intervalSec: '30', paused: 1 }), { value: { rate: 0.5, intervalSec: 30, paused: true } });
});

test('dashboard TTS controls: play/pause, rate + interval sliders saved per user and pushed to overlays', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'); const B = await newUser(app, 'bob');
    const d = await A.client.get('/dashboard');
    for (const s of ['id="tts-controls"', 'id="tts-toggle"', 'data-ttsc="skip"', 'data-ttsc="clear"', 'id="tts-rate" min="0.5" max="2"', 'id="tts-interval" min="0" max="30"', 'tts-controls.js'])
      assert.ok(d.text.includes(s), s);
    assert.ok((await A.client.get('/dashboard/chat')).text.includes('id="tts-controls"'), 'also on the chat panel');
    const ov = await chatSocket(app, A.user.overlay_token);
    const ovB = await chatSocket(app, B.user.overlay_token);
    await waitFor(() => ov.of('config').length, 2000);
    const api = (body) => A.client.post('/api/chat/tts', { json: body, headers: { 'x-csrf-token': A.csrf } });
    let r = await api({ action: 'controls', rate: 1.5, intervalSec: 12 });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json().rate, 1.5); assert.strictEqual(r.json().intervalSec, 12);
    await waitFor(() => ov.of('config').some((c) => c.settings.tts.rate === 1.5), 2000, 'overlay got the new rate live');
    assert.ok(!ovB.of('config').some((c) => c.settings.tts.rate === 1.5), "B's overlay unaffected");
    assert.strictEqual(app.ctx.chat.getSettings(A.user.id).tts.intervalSec, 12, 'saved');
    assert.strictEqual(app.ctx.chat.getSettings(B.user.id).tts.intervalSec, 0);
    r = await api({ action: 'pause' });
    assert.strictEqual(r.json().paused, true);
    assert.strictEqual(app.ctx.chat.getSettings(A.user.id).tts.paused, true, 'pause persisted');
    assert.match((await A.client.get('/dashboard')).text, /data-paused="1"[\s\S]*&#9654; Play/);
    r = await api({ action: 'resume' });
    assert.strictEqual(r.json().paused, false); assert.strictEqual(app.ctx.chat.getSettings(A.user.id).tts.paused, false);
    assert.strictEqual((await api({ action: 'controls', rate: 9 })).status, 400);
    assert.strictEqual((await api({ action: 'controls', intervalSec: 31 })).status, 400);
    assert.strictEqual((await api({ action: 'controls' })).status, 400);
    assert.strictEqual((await api({ action: 'skip' })).status, 200);
    assert.strictEqual((await api({ action: 'clear' })).status, 200);
    // the settings form keeps the dashboard values
    const form = { section: 'tts', mode: 'all', command: '!tts', per_minute: '6', user_cooldown_sec: '30', max_queue: '10', max_chars: '200', profanity: 'mask', links: 'replace', emotes: 'strip', engine: 'browser', server_engine: 'espeak-ng', rate: '1.5', volume: '1', platform_kick: '1' };
    assert.strictEqual((await A.settings('/settings/chat', form)).status, 303);
    assert.strictEqual(app.ctx.chat.getSettings(A.user.id).tts.intervalSec, 12);
    ov.close(); ovB.close();
  } finally { await app.close(); }
});

test('link catcher: chat (any platform) + tip messages -> per-user Links menu; escaped, never auto-opened; search, dismiss, clear, cap', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'); const B = await newUser(app, 'bob');
    const chat = app.ctx.chat;
    chat.ingest(A.user.id, { platform: 'kick', user: 'kickfan', displayName: 'KickFan<b>', text: 'see https://clips.example.com/abc?x=1&y=2 and javascript:alert(1)' });
    chat.ingest(A.user.id, { platform: 'rumble', user: 'rfan', displayName: 'RumbleFan', text: 'my merch: shop.example.org/p/1' });
    chat.ingest(A.user.id, { platform: 'kick', user: 'evil', displayName: 'Evil', text: 'https://evil.example/"><script>alert(1)</script>' });
    chat.ingest(A.user.id, { platform: 'kick', user: 'kickfan', displayName: 'KickFan<b>', text: 'again https://clips.example.com/abc?x=1&y=2' });   // deduped
    await A.testTip({ donor: 'Tipper', amount: 5, message: 'thanks! https://youtu.be/dQw4w9WgXcQ' });
    chat.ingest(B.user.id, { platform: 'kick', user: 'other', displayName: 'Other', text: 'https://bob-only.example.net' });

    const api = (await A.client.get('/api/links')).json();
    assert.strictEqual(api.total, 4);
    const by = Object.fromEntries(api.links.map((l) => [l.domain, l]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['clips.example.com', 'evil.example', 'shop.example.org', 'youtu.be']);
    assert.deepStrictEqual([by['youtu.be'].source, by['youtu.be'].sender], ['tip', 'Tipper']);
    assert.deepStrictEqual([by['shop.example.org'].platform, by['shop.example.org'].url], ['rumble', 'https://shop.example.org/p/1']);
    assert.strictEqual(by['clips.example.com'].platform, 'kick');
    assert.ok(!api.links.some((l) => /bob-only/.test(l.url)), 'per user');
    assert.ok(api.links.every((l) => /^https?:\/\//.test(l.url)));

    const page = await A.client.get('/dashboard/links');
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('<script>alert(1)') && !page.text.includes('KickFan<b>'), 'escaped');
    assert.ok(page.text.includes('KickFan&lt;b&gt;'));
    assert.ok(page.text.includes('href="https://clips.example.com/abc?x=1&amp;y=2" target="_blank" rel="noopener noreferrer nofollow"'));
    assert.ok(page.text.includes('data-copy-url="https://youtu.be/dQw4w9WgXcQ"'));
    assert.ok(!/http-equiv="refresh"|window\.open|location\s*=/.test(page.text), 'nothing opens links automatically');
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    // dashboard card + nav entry
    const dash = await A.client.get('/dashboard');
    assert.ok(dash.text.includes('href="/dashboard/links"') && dash.text.includes('youtu.be'));
    // search
    const s = (await A.client.get('/dashboard/links?q=rumble')).text;
    assert.ok(s.includes('shop.example.org') && !s.includes('youtu.be'));
    assert.strictEqual((await A.client.get('/api/links?q=%25')).json().links.length, 0, 'LIKE wildcards are escaped');
    // dismiss: own only
    const yid = by['youtu.be'].id;
    assert.strictEqual((await B.settings('/settings/links/dismiss', { id: String(yid) })).status, 303);
    assert.strictEqual((await A.client.get('/api/links')).json().total, 4, "B cannot dismiss A's link");
    const dm = await A.settings('/settings/links/dismiss', { id: String(yid), q: 'a b' });
    assert.strictEqual(dm.location, '/dashboard/links?q=a%20b');
    assert.strictEqual((await A.client.get('/api/links')).json().total, 3);
    // live polling endpoint
    const after = Math.max(...(await A.client.get('/api/links')).json().links.map((l) => l.id));
    chat.ingest(A.user.id, { platform: 'x', user: 'xer', displayName: 'Xer', text: 'new https://new.example.io/' });
    assert.deepStrictEqual((await A.client.get('/api/links?after=' + after)).json().links.map((l) => l.domain), ['new.example.io']);
    // cap at 500 per user
    for (let i = 0; i < 520; i++) chat.chatStore.addLink(A.user.id, { url: `https://n${i}.example.com/`, domain: `n${i}.example.com`, sender: 's', platform: 'kick', source: 'chat' });
    assert.strictEqual(chat.chatStore.countLinks(A.user.id), 500);
    assert.strictEqual(chat.chatStore.countLinks(B.user.id), 1);
    // clear
    const cl = await A.settings('/settings/links/clear', {});
    assert.strictEqual(cl.location, '/dashboard/links?cleared=500');
    assert.strictEqual((await A.client.get('/api/links')).json().total, 0);
    assert.strictEqual(chat.chatStore.countLinks(B.user.id), 1);
  } finally { await app.close(); }
});
