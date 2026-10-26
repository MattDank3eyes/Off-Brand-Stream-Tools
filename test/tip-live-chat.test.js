'use strict';
// Tip page: per-platform real LIVE status (manual flag never forces LIVE) + read-only public combined chat
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, Client } = require('../testlib/helpers');

const BASE = { display_name: 'Alice', bio: '', accent: '#53fc18', link_rumble: 'https://rumble.com/c/alice', link_kick: 'https://kick.com/alice', link_x: 'https://x.com/alice', link_antislave: 'https://antislave.example/alice', socials: '',
  live_rumble: '1', live_kick: '1', live_x: '1', live_antislave: '1' };

test('tip page: only truly live platforms are LIVE; manual flags never force pills; public read-only chat column', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    await A.settings('/settings/profile', BASE);
    await A.settings('/settings/tip-page', { tip_enabled: '1', currency: 'USD', min_amount: '1', max_amount: '500', presets: '5' });
    const get = async () => (await new Client(app.url).get('/tip/alice')).text;
    let h = await get();
    assert.ok(!h.includes('is-live') && !h.includes('live-tag') && !h.includes('Live now on'), 'all offline despite manual flags');
    assert.ok(!h.includes('id="live-chat"'), 'chat hidden when no chat platforms connected');
    const chat = app.ctx.chat;
    chat.liveStatus = () => ({ rumble: true, kick: false, twitch: false, youtube: false });
    chat.chatPlatforms = () => ['rumble', 'kick'];
    h = await get();
    assert.match(h, /chip p-rumble is-live/); assert.ok(!/chip p-kick is-live/.test(h)); assert.match(h, /chip p-kick"><a[^]*?badge off">offline/);
    assert.match(h, /live-tag/);
    assert.match(h, /<aside class="side-col"><section class="card chat-card[^"]*" id="live-chat"/);
    assert.match(h, /data-src="\/tip\/alice\/chat\.json"/);
    chat.ingest(A.user.id, { platform: 'kick', user: 'bob', displayName: 'Bob', text: '<b>hi</b>', userId: '42' });
    chat.ingest(A.user.id, { platform: 'rumble', user: 'eve', text: 'yo', kind: 'event', event: 'follow' });
    const r = await new Client(app.url).get('/tip/alice/chat.json');
    assert.strictEqual(r.status, 200);
    const d = JSON.parse(r.text);
    assert.deepStrictEqual(d.platforms, ['rumble', 'kick']);
    assert.strictEqual(d.msgs.length, 1, 'chat only, no events');
    assert.deepStrictEqual(Object.keys(d.msgs[0]).sort(), ['color', 'id', 'name', 'platform', 'text', 'ts']);
    assert.strictEqual(d.msgs[0].text, '<b>hi</b>');
    const later = JSON.parse((await new Client(app.url).get(`/tip/alice/chat.json?after=${d.msgs[0].ts}`)).text);
    assert.strictEqual(later.msgs.length, 0);
    assert.strictEqual((await new Client(app.url).get('/tip/nobody-here/chat.json')).status, 404);
  } finally { await app.close(); }
});
