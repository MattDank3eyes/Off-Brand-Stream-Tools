'use strict';
// Live pills: a platform is LIVE only when its API positively reports an active livestream.
const { test } = require('node:test');
const assert = require('node:assert');
const { createRumblePoller, configFromSettings } = require('../src/rumble');
const { createKickApi } = require('../src/chat/kick-api');
const { parseKickChannelJson } = require('../src/chat/monitor');

const quiet = { info() {}, warn() {}, error() {} };
const resp = (body, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });

test('rumble: live only when a livestream has is_live === true; errors drop to offline', async () => {
  let body = { livestreams: [{ id: 1, title: 'scheduled' }, { id: 2, is_live: false }] };
  let fail = false; const views = [];
  const p = createRumblePoller({ config: configFromSettings({ url: 'https://rumble.com/-livestream-api/get-data?key=TESTKEY' }), logger: quiet,
    fetch: async () => (fail ? resp({}, 500) : resp(body)), onViewers: (n, live) => views.push(live) });
  await p.pollOnce();
  assert.strictEqual(p.getStatus().live, false, 'missing / false is_live is offline');
  body = { livestreams: [{ id: 3, is_live: true, watching_now: 7 }] };
  await p.pollOnce();
  assert.strictEqual(p.getStatus().live, true);
  fail = true; await p.pollOnce();
  assert.strictEqual(p.getStatus().live, false, 'failed poll is not live');
  assert.deepStrictEqual(views, [false, true, false]);
});

test('kick api: live only for a matching broadcaster entry', async () => {
  let data = [];
  const api = createKickApi({ clientId: 'x', clientSecret: 'y', redirectUri: 'https://e/cb', fetchImpl: async () => resp({ data }) });
  assert.strictEqual((await api.livestream('t', 42)).live, false);
  data = [{ broadcaster_user_id: 99, viewer_count: 5 }];
  assert.strictEqual((await api.livestream('t', 42)).live, false, 'someone else live is not us');
  data = [{ broadcaster_user_id: 42, viewer_count: 5 }];
  assert.deepStrictEqual((await api.livestream('t', 42)).live, true);
});

test('kick monitor: livestream null or is_live not true is offline', () => {
  assert.strictEqual(parseKickChannelJson({ slug: 'a', chatroom: { id: 1 }, livestream: null }).live, false);
  assert.strictEqual(parseKickChannelJson({ slug: 'a', chatroom: { id: 1 }, livestream: { is_live: 0 } }).live, false);
  assert.strictEqual(parseKickChannelJson({ slug: 'a', chatroom: { id: 1 }, livestream: { is_live: true, viewer_count: 3 } }).live, true);
});
