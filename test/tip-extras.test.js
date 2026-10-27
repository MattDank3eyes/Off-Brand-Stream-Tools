'use strict';
// Tip page extras: follower/sub counts (Rumble Live Stream API, Kick public API), cached; live player embeds (Kick/Rumble).
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, Client, waitFor } = require('../testlib/helpers');
const { startMockKick, kickCfg, connectKick } = require('../testlib/chat-helpers');
const { createMockRumble } = require('../scripts/mock-rumble');
const { createAudience } = require('../src/audience');
const V = require('../src/validate');

const BASE = { display_name: 'Alice', bio: '', accent: '#53fc18', link_rumble: 'https://rumble.com/c/alice', link_kick: 'https://kick.com/alice', link_x: 'https://x.com/alice', link_antislave: 'https://antislave.example/alice', socials: '' };
const ALL_COUNTS = { audience_enabled: '1', audience_rumble_followers: '1', audience_rumble_subs: '1', audience_kick_subs: '1' };

async function mockRumble(key) {
  const m = createMockRumble({ key });
  await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  m.url = `http://127.0.0.1:${m.server.address().port}/-livestream-api/get-data?key=${key}`;
  return m;
}

test('embed + count settings validation', () => {
  assert.deepStrictEqual(V.rumbleEmbedUrl('https://rumble.com/embed/v3gp953/'), { value: 'https://rumble.com/embed/v3gp953/' });
  assert.deepStrictEqual(V.rumbleEmbedUrl('<iframe class="rumble" width="640" src="https://rumble.com/embed/u4nvf6q.v70bqqu/?pub=4nvf6q" allowfullscreen></iframe>'), { value: 'https://rumble.com/embed/u4nvf6q.v70bqqu/?pub=4nvf6q' });
  assert.deepStrictEqual(V.rumbleEmbedUrl('https://www.rumble.com/embed/v5pv5f?pub=x"onload=alert(1)'), { value: 'https://rumble.com/embed/v5pv5f/' }, 'bad pub param dropped');
  for (const bad of ['https://rumble.com/v3jan9b-presstv-live.html', 'http://rumble.com/embed/v3gp953/', 'https://evil.example/embed/v3gp953/', 'https://rumble.com.evil.example/embed/v1/', 'javascript:alert(1)', 'https://rumble.com/embed/../../x/', 'https://user:pw@rumble.com/embed/v3gp953/'])
    assert.ok(V.rumbleEmbedUrl(bad).error, bad);
  assert.strictEqual(V.kickSlugFromUrl('https://kick.com/Alice_99'), 'alice_99');
  assert.strictEqual(V.kickSlugFromUrl('https://evil.example/alice'), '');
  assert.ok(V.validateEmbed({ embed_enabled: '1', embed_platform: 'kick' }, {}).error, 'Kick player needs the Kick channel URL');
  assert.ok(V.validateEmbed({ embed_enabled: '1', embed_platform: 'rumble' }, {}).error, 'Rumble player needs an embed URL');
  assert.deepStrictEqual(V.validateAudience({}), { enabled: false, rumble: { followers: false, subs: false }, kick: { subs: false }, tiktok: { followers: false, likes: false } }, 'off by default; Kick has no follower switch');
});

test('follower/sub counts: Rumble (Live Stream API) + Kick (public API), per-metric switches, 10-minute cache, no secrets', async () => {
  const mk = await startMockKick({ username: 'alice' });
  const mr = await mockRumble('rumblesecretkey123');
  const app = await startApp(kickCfg(mk));
  try {
    const A = await newUser(app, 'alice');
    assert.strictEqual((await A.settings('/settings/rumble', { action: 'save', url: mr.url })).status, 303);
    await connectKick(A);
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '5' });
    await waitFor(() => (app.pollers.status(A.user.id).audience || {}).followers === 165, 5000, 'rumble poll with audience');
    const page = async () => (await new Client(app.url).get('/tip/alice')).text;
    // off by default
    await A.settings('/settings/profile', BASE);
    let h = await page();
    assert.ok(!/class="counts"/.test(h), 'no counts unless enabled');
    // all on
    await A.settings('/settings/profile', { ...BASE, ...ALL_COUNTS });
    h = await page();
    const chip = (k) => (h.match(new RegExp(`<li class="chip p-${k}[^"]*">[\\s\\S]*?</li>`)) || [''])[0];
    assert.match(chip('rumble'), /<b>165<\/b> followers/); assert.match(chip('rumble'), /<b>5<\/b> subs/);
    assert.match(chip('kick'), /<b>42<\/b> subs/);
    assert.ok(!/followers/.test(chip('kick')), 'Kick documents no follower count: nothing shown, no "unavailable" label');
    assert.ok(!/class="counts"/.test(chip('x')) && !/class="counts"/.test(chip('antislave')), 'X and AntiSlave show nothing');
    assert.ok(!/unavailable/i.test(h));
    assert.ok(!h.includes('rumblesecretkey123') && !h.includes('get-data') && !/at_[0-9a-f]{24}/.test(h), 'no API keys or tokens in the page');
    // per-metric switches
    await A.settings('/settings/profile', { ...BASE, audience_enabled: '1', audience_rumble_subs: '1' });
    h = await page();
    assert.ok(h.includes('<b>5</b> subs') && !h.includes('<b>165</b>') && !h.includes('<b>42</b>'));
    await A.settings('/settings/profile', { ...BASE, audience_rumble_followers: '1', audience_kick_subs: '1' });   // master off
    assert.ok(!/class="counts"/.test(await page()));
    // cache: Kick is asked at most once per 10 minutes, however often the page is viewed
    await A.settings('/settings/profile', { ...BASE, ...ALL_COUNTS });
    const kickCalls = () => mk.state.calls.filter((c) => c === 'GET /public/v1/channels').length;
    const before = kickCalls();
    mk.state.subs = 99;
    for (let i = 0; i < 5; i++) assert.ok((await page()).includes('<b>42</b> subs'), 'cached value');
    assert.strictEqual(kickCalls(), before, 'no extra Kick API calls within the TTL');
    // expired cache -> background refresh (short TTL instance)
    app.ctx.audience = createAudience(app.ctx, { ttlMs: 30 });
    await page();
    await new Promise((r) => setTimeout(r, 60));
    await page();
    await waitFor(async () => (await page()).includes('<b>99</b> subs'), 3000, 'refreshed after the TTL');
    // one user's counts never leak to another
    const B = await newUser(app, 'bob');
    await B.settings('/settings/profile', { ...BASE, display_name: 'Bob', link_kick: 'https://kick.com/bob', ...ALL_COUNTS });
    await B.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '5' });
    assert.ok(!/class="counts"/.test((await new Client(app.url).get('/tip/bob')).text), "bob has no connections: no counts");
  } finally { await app.close(); mk.server.close(); mr.server.close(); }
});

test('live player: Kick official player or Rumble embed, only allowed origins, sandboxed, shown when live or always', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '5' });
    const get = () => new Client(app.url).get('/tip/alice');
    // Kick, only while live (not live) -> nothing
    assert.strictEqual((await A.settings('/settings/profile', { ...BASE, embed_enabled: '1', embed_platform: 'kick', embed_show: 'live' })).status, 303);
    let r = await get();
    assert.ok(!r.text.includes('<iframe'));
    // manual flag alone -> still offline, no player
    await A.settings('/settings/profile', { ...BASE, live_kick: '1', embed_enabled: '1', embed_platform: 'kick', embed_show: 'live' });
    r = await get();
    assert.ok(!r.text.includes('<iframe') && !r.text.includes('is-live'), 'manual flag does not force LIVE');
    // really live on Kick (real per-platform status) -> official Kick player, only Kick pill LIVE
    const realLive = app.ctx.chat.liveStatus;
    app.ctx.chat.liveStatus = () => ({ rumble: false, kick: true, twitch: false, youtube: false });
    r = await get();
    assert.match(r.text, /chip p-kick is-live/); assert.ok(!/chip p-rumble is-live/.test(r.text)); assert.match(r.text, /live-tag/);
    assert.match(r.text, /Live now on <b>Kick<\/b>/);
    const iframe = (r.text.match(/<iframe [^>]*><\/iframe>/) || [''])[0];
    assert.match(iframe, /src="https:\/\/player\.kick\.com\/alice\?autoplay=true&amp;muted=true"/);
    assert.match(iframe, /sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"/);
    assert.match(iframe, /allow="autoplay; fullscreen; picture-in-picture; encrypted-media"/);
    assert.match(iframe, /referrerpolicy="strict-origin-when-cross-origin"/); assert.match(iframe, /loading="lazy"/);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /frame-src https:\/\/player\.kick\.com https:\/\/rumble\.com;/);
    assert.match(csp, /frame-ancestors 'none'/);
    app.ctx.chat.liveStatus = realLive;
    // Rumble, always
    assert.strictEqual((await A.settings('/settings/profile', { ...BASE, embed_enabled: '1', embed_platform: 'rumble', embed_show: 'always', embed_rumble_url: '<iframe src="https://rumble.com/embed/v3gp953/?pub=4nvf6q"></iframe>' })).status, 303);
    r = await get();
    assert.match(r.text, /<iframe src="https:\/\/rumble\.com\/embed\/v3gp953\/\?pub=4nvf6q"/);
    assert.match(r.text, /Watch on <b>Rumble<\/b>/);
    // invalid embeds are refused with a clear error
    for (const bad of ['https://rumble.com/v3jan9b-presstv-live.html', 'https://evil.example/embed/v1abc/', 'javascript:alert(1)']) {
      const x = await A.settings('/settings/profile', { ...BASE, embed_enabled: '1', embed_platform: 'rumble', embed_rumble_url: bad });
      assert.strictEqual(x.status, 400, bad); assert.match(x.text, /Rumble embed/);
    }
    // defence in depth: a bad value that bypassed validation is never rendered
    app.store.updateProfile(A.user.id, { embed: { enabled: true, platform: 'rumble', show: 'always', rumbleUrl: 'https://evil.example/embed/x"><script>alert(1)</script>' } });
    r = await get();
    assert.ok(!r.text.includes('evil.example') && !r.text.includes('rumble.com/embed'), 'bad Rumble embed never rendered');
    assert.ok(!r.text.includes('<iframe') || /<iframe src="https:\/\/player\.kick\.com\//.test(r.text), 'only the Kick fallback may show');
    // off
    await A.settings('/settings/profile', { ...BASE, live_kick: '1', embed_platform: 'kick', embed_show: 'always' });
    assert.ok(!(await get()).text.includes('<iframe'));
    // settings page shows the controls
    const s = (await A.client.get('/settings/profile')).text;
    for (const n of ['audience_enabled', 'audience_rumble_followers', 'audience_rumble_subs', 'audience_kick_subs', 'embed_enabled', 'embed_platform', 'embed_show', 'embed_rumble_url']) assert.ok(s.includes(`name="${n}"`), n);
    assert.ok(!s.includes('name="audience_kick_followers"'), 'no switch for a metric Kick does not provide');
  } finally { await app.close(); }
});
