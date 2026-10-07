'use strict';
// Cross-feature integration: Kick events -> custom alert rules + rendering, Kick/Rumble live -> tip page LIVE badges,
// Kick community events in stats.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, overlay, waitFor, newUser } = require('../testlib/helpers');
const { startMockKick, kickCfg, connectKick } = require('../testlib/chat-helpers');
const Core = require('../public/static/alert-core');
const { computeStats } = require('../src/stats');

const rule = (o) => ({ id: 1, enabled: true, min_amount: 0, template: '{donor} sent {amount}!', ...o });

test('alert core: Kick events pick rule tiers by count and render {amount} without fake money', () => {
  const rules = [rule({ id: 1, event_type: 'kicks', min_amount: 0 }), rule({ id: 2, event_type: 'kicks', min_amount: 1000, template: 'MEGA {donor}: {amount}' }),
    rule({ id: 3, event_type: 'gift_sub', min_amount: 5 }), rule({ id: 4, event_type: 'follow', template: '{donor} followed!' })];
  const kicks = { event_type: 'kicks', donor: 'Whale', amount: 0, count: 500, currency: 'USD' };
  assert.strictEqual(Core.pickRule(rules, kicks).id, 1);
  assert.strictEqual(Core.pickRule(rules, { ...kicks, count: 2500 }).id, 2);
  assert.strictEqual(Core.renderTemplate('MEGA {donor}: {amount} {currency}', { ...kicks, count: 2500 }), 'MEGA Whale: 2500 KICKs');
  assert.strictEqual(Core.pickRule(rules, { event_type: 'gift_sub', count: 2 }), null, 'below the gift-sub tier');
  assert.strictEqual(Core.pickRule(rules, { event_type: 'gift_sub', count: 5 }).id, 3);
  assert.strictEqual(Core.renderTemplate('{donor} gifted {amount}', { event_type: 'gift_sub', donor: 'G', count: 5 }), 'G gifted 5 subs');
  assert.strictEqual(Core.pickRule(rules, { event_type: 'follow', amount: 0 }).id, 4);
  assert.deepStrictEqual(Core.headline({ event_type: 'follow' }), { verb: 'followed', amount: '' });
  assert.deepStrictEqual(Core.headline({ event_type: 'sub', count: 1 }), { verb: 'subscribed', amount: '' });
  assert.deepStrictEqual(Core.headline({ event_type: 'sub', count: 6 }), { verb: 'resubscribed for', amount: '6 months' });
  assert.deepStrictEqual(Core.headline({ event_type: 'kicks', count: 1 }), { verb: 'sent', amount: '1 KICK' });
  assert.deepStrictEqual(Core.headline({ event_type: 'tip', amount: 5, currency: 'USD' }), { verb: 'tipped', amount: '5.00 USD' });
  assert.strictEqual(Core.renderTemplate('{donor} tipped {amount}!', { event_type: 'tip', donor: 'D', amount: 5, currency: 'USD' }), 'D tipped 5.00 USD!');
});

test('Kick events flow into alerts (event_type + count), stats and the tip page LIVE badge', async () => {
  const mk = await startMockKick({ broadcasterUserId: 5150, username: 'alicekick' });
  const app = await startApp(kickCfg(mk));
  try {
    const A = await newUser(app, 'alice');
    app.store.updateProfile(A.user.id, { tip_enabled: 1, links: { kick: 'https://kick.com/alicekick', rumble: 'https://rumble.com/c/alice' } });
    app.store.saveRule(A.user.id, { event_type: 'kicks', min_amount: 100, name: 'big kicks', template: '{donor} sent {amount}!', tts: 1, voice: '', duration_ms: 3000, text_color: '#ffffff', bg_color: '#000000', accent_color: '#53fc18', font: 'system', enabled: 1 });
    mk.state.live = false;
    await connectKick(A);
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.state === 'connected', 4000, 'kick connected');
    const badge = async () => { const t = (await A.client.get('/tip/alice')).text; return { kick: /Kick<\/a> <span class="badge live">LIVE/.test(t), rumble: /Rumble<\/a> <span class="badge live">LIVE/.test(t) }; };
    await waitFor(() => app.ctx.chat.statusFor(A.user.id).adapters.kick.live === false, 3000, 'first poll');
    assert.deepStrictEqual(await badge(), { kick: false, rumble: false });
    mk.state.live = true;
    await mk.sendWebhook(app.url, 'livestream.status.updated', mk.payloads.live(true));
    await waitFor(async () => (await badge()).kick, 3000, 'kick LIVE badge');
    mk.state.live = false;
    await mk.sendWebhook(app.url, 'livestream.status.updated', mk.payloads.live(false));
    await waitFor(async () => !(await badge()).kick, 3000, 'kick offline badge');

    const o = await overlay(app, A.user.overlay_token);
    await app.ctx.chat.chatStore.putSettingsRaw(A.user.id, { kickAlerts: { follow: true, sub: true, gift_sub: true, kicks: true } });
    await mk.sendWebhook(app.url, 'kicks.gifted', mk.payloads.kicks('Whale', 500, 'gg'));
    await mk.sendWebhook(app.url, 'channel.followed', mk.payloads.follow('Neo'));
    await mk.sendWebhook(app.url, 'channel.subscription.renewal', mk.payloads.sub('Subby', 4));
    await mk.sendWebhook(app.url, 'channel.subscription.gifts', { broadcaster: { user_id: 5150 }, gifter: { username: 'Santa', user_id: 3 }, giftees: [{ username: 'a' }, { username: 'b' }, { username: 'c' }] });
    await waitFor(() => o.tips().length === 4, 3000, 'four kick alerts');
    const [k, f, s, g] = o.tips();
    assert.deepStrictEqual([k.event_type, k.count, k.amount, k.donor], ['kicks', 500, 0, 'Whale']);
    assert.deepStrictEqual([f.event_type, f.count], ['follow', 0]);
    assert.deepStrictEqual([s.event_type, s.count], ['sub', 4]);
    assert.deepStrictEqual([g.event_type, g.count, g.donor], ['gift_sub', 3, 'Santa']);
    // the overlay's rule matching (same code as the browser) picks the KICKs rule
    const cfg = o.msgs.find((m) => m.type === 'config');
    assert.strictEqual(Core.pickRule(cfg.rules, k).event_type, 'kicks');
    assert.strictEqual(Core.renderTemplate(Core.pickRule(cfg.rules, k).template, k), 'Whale sent 500 KICKs!');
    // stored with qty; stats count them separately from money
    assert.strictEqual(app.store.recentAlerts(A.user.id, 1)[0].count, 3);
    const st = computeStats(app.store, A.user.id);
    assert.deepStrictEqual(st.periods.day.events, { follow: 1, sub: 1, gift_sub: 3, kicks: 500 });
    assert.deepStrictEqual(st.periods.all.totals, {}, 'no money from KICKs/follows');
    const page = await A.client.get('/stats');
    assert.match(page.text, /1 follow &middot; 1 sub &middot; 3 gifted subs &middot; 500 KICKs/);
    o.ws.close();
  } finally { await app.close(); mk.server.close(); }
});
