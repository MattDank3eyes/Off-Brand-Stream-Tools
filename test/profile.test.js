'use strict';
// Profile settings, media uploads and the public tip/profile page.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, Client, newUser } = require('../testlib/helpers');
const { sniff, checkUpload, QUOTA } = require('../src/media');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(60, 3)]);
const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60, 3)]);
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(40)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(40)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const upload = (U, kind, body, csrf = U.csrf) => U.client.post(`/api/media?kind=${kind}`, { body, headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': csrf } });
const PROFILE = {
  display_name: 'Alice <b>Streams</b>', bio: 'Hi! I stream <script>alert(1)</script> games.\nDaily at 8.', accent: '#FF8800',
  link_rumble: 'https://rumble.com/c/alice', link_kick: 'https://kick.com/alice', link_x: 'https://x.com/alice', link_antislave: 'https://antislave.example/alice',
  live_kick: '1', socials: 'YouTube | https://youtube.com/@alice\nhttps://alice.example/blog',
};

test('media: magic-byte sniffing and per-kind limits', () => {
  assert.strictEqual(sniff(PNG), 'image/png'); assert.strictEqual(sniff(JPEG), 'image/jpeg'); assert.strictEqual(sniff(WEBP), 'image/webp');
  assert.strictEqual(sniff(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)])), 'image/gif');
  assert.strictEqual(sniff(MP3), 'audio/mpeg'); assert.strictEqual(sniff(OGG), 'audio/ogg'); assert.strictEqual(sniff(WAV), 'audio/wav');
  assert.strictEqual(sniff(SVG), null); assert.strictEqual(sniff(Buffer.from('<html><body>hi</body></html>')), null);
  assert.strictEqual(checkUpload('avatar', PNG).mime, 'image/png');
  assert.strictEqual(checkUpload('sound', PNG).status, 415, 'image is not a sound');
  assert.strictEqual(checkUpload('image', MP3).status, 415, 'sound is not an image');
  assert.strictEqual(checkUpload('avatar', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)])).status, 413);
  assert.strictEqual(checkUpload('avatar', PNG, { n: QUOTA.files, bytes: 0 }).status, 413, 'quota: file count');
  assert.strictEqual(checkUpload('nope', PNG).status, 400);
});

test('profile settings: validation, saved values, tip page disabled by default', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    assert.strictEqual((await new Client(app.url).get('/tip/alice')).status, 404, 'tip page off until enabled');
    const page = await A.client.get('/settings/profile');
    assert.strictEqual(page.status, 200); assert.match(page.text, /Profile &amp; tip page/);
    for (const [k, v] of [['accent', 'red'], ['link_rumble', 'http://rumble.com/x'], ['link_kick', 'https://evil.example/kick'], ['link_x', 'https://u:p@x.com/a'],
      ['bio', 'x'.repeat(281)], ['display_name', 'x'.repeat(51)], ['socials', 'a|javascript:alert(1)'], ['socials', Array(7).fill('https://a.example').join('\n')]]) {
      assert.strictEqual((await A.settings('/settings/profile', { ...PROFILE, [k]: v })).status, 400, `${k}=${v}`);
    }
    assert.strictEqual((await A.settings('/settings/profile', PROFILE)).status, 303);
    const p = app.store.getProfile(A.user.id);
    assert.strictEqual(p.accent, '#ff8800');
    assert.deepStrictEqual(p.links, { rumble: 'https://rumble.com/c/alice', kick: 'https://kick.com/alice', x: 'https://x.com/alice', antislave: 'https://antislave.example/alice' });
    assert.deepStrictEqual(p.live_manual, { kick: true });
    assert.deepStrictEqual(p.socials, [{ label: 'YouTube', url: 'https://youtube.com/@alice' }, { label: 'alice.example', url: 'https://alice.example/blog' }]);
    // tip box settings validation
    const TIP = { tip_enabled: '1', currency: 'USD', min_amount: '2', max_amount: '200', presets: '5, 10, 20', show_recent: '1', show_top: '1' };
    for (const [k, v] of [['currency', 'XYZ'], ['min_amount', '0.5'], ['max_amount', '1'], ['presets', '1'], ['presets', '5,abc'], ['giphy_key', 'bad key!'], ['giphy_rating', 'nc-17']]) {
      assert.strictEqual((await A.settings('/settings/tip-page', { ...TIP, [k]: v })).status, 400, `${k}=${v}`);
    }
    assert.strictEqual((await A.settings('/settings/tip-page', TIP)).status, 303);
    assert.strictEqual(app.store.getProfile(A.user.id).presets, '5,10,20');
    // CSRF + login required
    assert.strictEqual((await A.client.post('/settings/profile', { form: PROFILE })).status, 403);
    assert.strictEqual((await new Client(app.url).post('/settings/profile', { form: PROFILE })).status, 303);
  } finally { await app.close(); }
});

test('media uploads: avatar/banner via raw body, type/size checks, CSRF, replace deletes old, served safely', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    assert.strictEqual((await new Client(app.url).post('/api/media?kind=avatar', { body: PNG, headers: { 'x-csrf-token': A.csrf } })).status, 401);
    assert.strictEqual((await upload(A, 'avatar', PNG, B.csrf)).status, 403, "B's CSRF token on A's session");
    assert.strictEqual((await upload(A, 'avatar', SVG)).status, 415, 'SVG refused');
    assert.strictEqual((await upload(A, 'avatar', Buffer.from('<html>hello world</html>'))).status, 415);
    assert.strictEqual((await upload(A, 'banner', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]))).status, 413);
    assert.strictEqual((await upload(A, 'whatever', PNG)).status, 400);
    const r1 = await upload(A, 'avatar', PNG);
    assert.strictEqual(r1.status, 200);
    const id1 = r1.json().id;
    assert.strictEqual(app.store.getProfile(A.user.id).avatar_media, id1);
    const served = await fetch(`${app.url}/media/${id1}`);
    assert.strictEqual(served.status, 200);
    assert.strictEqual(served.headers.get('content-type'), 'image/png');
    assert.strictEqual(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match(served.headers.get('content-security-policy'), /sandbox/);
    assert.ok(Buffer.from(await served.arrayBuffer()).equals(PNG));
    // replacing deletes the old blob
    const id2 = (await upload(A, 'avatar', JPEG)).json().id;
    assert.notStrictEqual(id1, id2);
    assert.strictEqual((await fetch(`${app.url}/media/${id1}`)).status, 404);
    assert.strictEqual(app.store.getProfile(A.user.id).avatar_media, id2);
    assert.strictEqual((await upload(A, 'banner', WEBP)).status, 200);
    // remove
    assert.strictEqual((await A.settings('/settings/media/remove', { which: 'avatar' })).status, 303);
    assert.strictEqual(app.store.getProfile(A.user.id).avatar_media, null);
    assert.strictEqual((await fetch(`${app.url}/media/${id2}`)).status, 404);
    assert.strictEqual((await fetch(`${app.url}/media/${'x'.repeat(24)}`)).status, 404);
  } finally { await app.close(); }
});

test('public tip page: profile header, platforms with live badges, socials, escaping, accent CSS, supporters opt-in', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/profile', PROFILE);
    await upload(A, 'avatar', PNG); await upload(A, 'banner', WEBP);
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3,5,10' });
    await A.settings('/settings/stripe-checkout', { stripe_link: 'https://buy.stripe.com/test_abc' });
    const r = await new Client(app.url).get('/tip/alice');
    assert.strictEqual(r.status, 200);
    const h = r.text; const p = app.store.getProfile(A.user.id);
    assert.match(h, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/);
    assert.ok(h.includes('Alice &lt;b&gt;Streams&lt;/b&gt;') && h.includes('@alice'));
    assert.ok(h.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !h.includes('<script>alert(1)'), 'bio escaped');
    assert.ok(h.includes(`/media/${p.avatar_media}`) && h.includes(`/media/${p.banner_media}`));
    // manual "Show LIVE now" (live_kick) no longer forces a pill LIVE: only real platform status does
    assert.match(h, /<li class="chip p-kick"><a href="https:\/\/kick\.com\/alice"[^>]*>.*?<span class="pname">Kick<\/span><\/a><span class="badge off">offline<\/span>/);
    assert.ok(!h.includes('is-live') && !h.includes('live-tag'), 'no LIVE pill or avatar badge while offline');
    assert.ok(!/pname">(X|AntiSlave)<\/span><\/a><span class="badge/.test(h), 'platforms without live detection show no status badge');
    assert.match(h, /<span class="pname">Rumble<\/span><\/a><span class="badge off">offline<\/span>/);
    assert.match(h, /pname">AntiSlave</); assert.match(h, /pname">X</);
    assert.ok(h.includes('https://youtube.com/@alice') && h.includes('>YouTube<'));
    assert.ok(h.includes('href="https://buy.stripe.com/test_abc"'), 'Payment Link button');
    assert.ok(!h.includes('value="paypal"') && !h.includes('value="stripe"'), 'no checkout buttons without credentials');
    assert.ok(!h.includes('Recent supporters') && !h.includes('Top supporters'), 'supporter lists are opt-in');
    assert.ok(!h.includes('style='), 'no inline styles (CSP)');
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /connect-src 'self' https:\/\/api\.giphy\.com/); assert.match(csp, /form-action 'self' https:\/\/\*\.paypal\.com https:\/\/\*\.stripe\.com/);
    const css = await fetch(`${app.url}/tip/alice/theme.css`);
    assert.ok((await css.text()).startsWith(':root{--accent:#ff8800;'));
    assert.match(css.headers.get('content-type'), /text\/css/);

    // supporters: names + amounts; messages hidden unless enabled; test tips never listed
    await A.testTip({ donor: 'TestOnly', amount: 99, message: 'test tip' });
    app.ctx.hub.publish(A.user.id, { platform: 'any', source: 'paypal', donor: 'Bob', amount: 10, currency: 'USD', message: 'secret msg' });
    app.ctx.hub.publish(A.user.id, { platform: 'any', source: 'stripe', donor: 'carol', amount: 4, currency: 'USD', message: '' });
    app.ctx.hub.publish(A.user.id, { platform: 'any', source: 'stripe', donor: 'Bob', amount: 7, currency: 'USD', message: '' });
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3', show_recent: '1', show_top: '1' });
    let t = (await new Client(app.url).get('/tip/alice')).text;
    assert.ok(t.includes('Recent supporters') && t.includes('Top supporters'));
    assert.ok(t.includes('>Bob<') && t.includes('10.00 USD') && t.includes('>carol<'));
    assert.match(t, /<ol class="supporters top"><li class="rank-1"><div class="row1"><span class="who">Bob<\/span><span class="amt">17\.00 USD/, 'top supporters summed');
    assert.ok(!t.includes('secret msg'), 'messages hidden by default');
    assert.ok(!t.includes('TestOnly'), 'test tips excluded');
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '3', show_recent: '1', show_messages: '1' });
    t = (await new Client(app.url).get('/tip/alice')).text;
    assert.ok(t.includes('secret msg') && !t.includes('Top supporters'));
    // unknown user / bad username
    assert.strictEqual((await new Client(app.url).get('/tip/nobody')).status, 404);
    assert.strictEqual((await new Client(app.url).get('/tip/a')).status, 404);
  } finally { await app.close(); }
});
