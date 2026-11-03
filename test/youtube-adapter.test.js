'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { YouTubeAdapter, nextPacificMidnight } = require('../src/chat/adapters/youtube');

function mk(handlers, extra = {}) {
  const calls = [];
  const fetchImpl = async (u) => {
    const url = String(u); calls.push(url);
    for (const [k, h] of Object.entries(handlers)) if (url.includes(k)) { const r = typeof h === 'function' ? h(url) : h; return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body || r), { status: r.status || 200 }); }
    return new Response('{}', { status: 404 });
  };
  const msgs = [], alerts = [];
  const a = new YouTubeAdapter({ userId: 1, getLink: () => '', getCreds: async () => ({ bearer: 't' }), getMode: () => 'oauth', fetchImpl, onMessage: (m) => msgs.push(m), onAlert: (x) => alerts.push(x), onViewers: () => {}, ...extra });
  a.mode = 'oauth'; a.stopped = false; a.schedule = (ms) => { a.nextPollMs = ms; };
  return { a, calls, msgs, alerts };
}
const live = (chat = 'LC1', vid = 'abcdefghijk') => ({
  '/liveBroadcasts': { items: [{ id: vid }] },
  '/videos': { items: [{ liveStreamingDetails: { activeLiveChatId: chat, actualStartTime: '2026-01-01T00:00:00Z', concurrentViewers: '7' } }] },
});
const err = (status, reason) => ({ status, body: { error: { errors: [{ reason }] } } });

test('follows pollingIntervalMillis with a floor, never calls search.list', async () => {
  const { a, calls } = mk({ ...live(), '/liveChat/messages': { pollingIntervalMillis: 15000, items: [{ id: 'h1', snippet: { displayMessage: 'old' } }] } });
  await a.tick(); assert.strictEqual(a.nextPollMs, 15000);
  const b = mk({ ...live(), '/liveChat/messages': { pollingIntervalMillis: 1000, items: [{ id: 'x' }] } }); await b.a.tick(); assert.strictEqual(b.a.nextPollMs, 10000);
  assert.ok(!calls.some((u) => u.includes('/search')));
});
test('quiet chat stretches the interval up to maxIdlePollMs', async () => {
  const { a } = mk({ ...live(), '/liveChat/messages': { pollingIntervalMillis: 10000, items: [] } }, { recheckMs: 1e9 });
  for (let i = 0; i < 6; i++) await a.tick();
  assert.strictEqual(a.nextPollMs, 30000);
});
test('first page is history, later pages emit; Super Chat, Super Sticker, members and gifts raise alerts', async () => {
  let page = 0;
  const items = [
    { id: 'm1', snippet: { type: 'textMessageEvent', displayMessage: 'hi' }, authorDetails: { displayName: '@ann' } },
    { id: 'm2', snippet: { type: 'superChatEvent', displayMessage: 'gg', superChatDetails: { amountMicros: '5000000', currency: 'USD', amountDisplayString: '$5.00', userComment: 'gg' } }, authorDetails: { displayName: 'bob' } },
    { id: 'm3', snippet: { type: 'superStickerEvent', superStickerDetails: { amountMicros: '20000000', currency: 'EUR', amountDisplayString: '€20.00' } }, authorDetails: { displayName: 'cy' } },
    { id: 'm4', snippet: { type: 'newSponsorEvent', newSponsorDetails: { memberLevelName: 'Gold' } }, authorDetails: { displayName: 'di' } },
    { id: 'm5', snippet: { type: 'membershipGiftingEvent', membershipGiftingDetails: { giftMembershipsCount: 5 } }, authorDetails: { displayName: 'ed' } },
    { id: 'm6', snippet: { type: 'memberMilestoneChatEvent', memberMilestoneChatDetails: { memberMonth: 6 } }, authorDetails: { displayName: 'fi' } },
  ];
  const { a, msgs, alerts } = mk({ ...live(), '/liveChat/messages': () => ({ body: { pollingIntervalMillis: 10000, nextPageToken: 'p' + page, items: page++ === 0 ? [{ id: 'h0', snippet: { displayMessage: 'old' } }] : items } }) }, { recheckMs: 1e9 });
  await a.tick(); assert.strictEqual(msgs.length, 0);
  await a.tick(); await a.tick();   // second identical page must not duplicate
  assert.strictEqual(msgs.length, 6); assert.strictEqual(msgs[0].user, 'ann');
  assert.deepStrictEqual(alerts.map((x) => [x.event_type, x.source, x.amount || 0, x.count || 0]), [['tip', 'superchat', 5, 0], ['tip', 'supersticker', 20, 0], ['sub', 'membership', 0, 1], ['gift_sub', 'membership', 0, 5], ['sub', 'membership', 0, 1]]);
  assert.strictEqual(alerts[1].currency, 'EUR');
});
test('quotaExceeded sets a clear status and waits for the Pacific reset (max hourly)', async () => {
  const { a } = mk({ ...live(), '/liveChat/messages': err(403, 'quotaExceeded') });
  await a.tick().catch((e) => a.onError(e));
  const st = a.status(); assert.strictEqual(st.quotaExceeded, true); assert.match(st.lastError, /quota/i); assert.ok(st.quotaResetAt);
  assert.ok(a.nextPollMs >= 60e3 && a.nextPollMs <= 3600e3);
});
test('rate limit backs off exponentially and resets after success', async () => {
  let fail = true;
  const { a } = mk({ ...live(), '/liveChat/messages': () => (fail ? err(403, 'rateLimitExceeded') : { body: { pollingIntervalMillis: 10000, items: [] } }) }, { recheckMs: 1e9 });
  await a.tick().catch((e) => a.onError(e)); assert.strictEqual(a.nextPollMs, 15000);
  await a.tick().catch((e) => a.onError(e)); assert.strictEqual(a.nextPollMs, 30000);
  fail = false; await a.tick(); assert.strictEqual(a.rateFails, 0);
});
test('chat ended -> offline; new broadcast -> reattaches to the new chat id', async () => {
  let chat = 'LC1';
  const h = { '/liveBroadcasts': () => ({ body: { items: [{ id: chat === 'LC1' ? 'aaaaaaaaaaa' : 'bbbbbbbbbbb' }] } }), '/videos': (u) => ({ body: { items: [{ liveStreamingDetails: { activeLiveChatId: u.includes('aaaaaaaaaaa') ? 'LC1' : chat, actualStartTime: 'x', ...(chat === 'LC2' && u.includes('aaaaaaaaaaa') ? { actualEndTime: 'y' } : {}) } }] } }), '/liveChat/messages': { pollingIntervalMillis: 10000, items: [] } };
  let now = 0; const { a } = mk(h, { now: () => now, recheckMs: 60e3 });
  await a.tick(); assert.strictEqual(a.chatId, 'LC1');
  chat = 'LC2'; now += 61e3; await a.tick(); assert.strictEqual(a.chatId, 'LC2'); assert.strictEqual(a.videoId, 'bbbbbbbbbbb');
  const g = mk({ ...live(), '/liveChat/messages': err(403, 'liveChatEnded') }); await g.a.tick().catch((e) => g.a.onError(e)); assert.strictEqual(g.a.chatId, null); assert.strictEqual(g.a.live, false);
});
test('nextPacificMidnight is in the future and within a day', () => {
  const n = Date.parse('2026-10-27T18:00:00Z'); const m = nextPacificMidnight(n);
  assert.ok(m > n && m - n <= 86400e3); assert.strictEqual(new Date(m).toISOString(), '2026-10-28T07:00:00.000Z');
});
