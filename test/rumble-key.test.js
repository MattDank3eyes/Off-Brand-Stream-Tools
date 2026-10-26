'use strict';
// Rumble Live Stream API key field: accepts full URL / bare key / messy URL, verifies on save, never leaks the key.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, waitFor, newUser } = require('../testlib/helpers');
const { validateRumbleUrl } = require('../src/validate');
const { checkRumbleUrl } = require('../src/rumble');

const cfg = { rumbleAllowedHosts: ['rumble.com'], rumbleAllowLoopback: false };
const KEY = 'GoodKey_Abc123-xyz.987';
const CANON = `https://rumble.com/-livestream-api/get-data?key=${KEY}`;

test('validateRumbleUrl normalizes every way users paste the key', () => {
  for (const input of [CANON, KEY, ` ${KEY}\n`, `key=${KEY}`, `"${CANON}"`, `rumble.com/-livestream-api/get-data?key=${KEY}`,
    `https://www.rumble.com/-livestream-api/get-data?key=${KEY}`.replace('www.', ''), `${CANON}&utm_source=x&foo=bar`,
    `https://rumble.com/-livestream-api/get-data?foo=1&amp;key=${KEY}`, `\u200b${CANON}\u200b`]) {
    assert.deepStrictEqual(validateRumbleUrl(input, cfg), { value: CANON }, JSON.stringify(input));
  }
  assert.strictEqual(validateRumbleUrl(`www.rumble.com/-livestream-api/get-data?key=${KEY}`, cfg).value, `https://www.rumble.com/-livestream-api/get-data?key=${KEY}`);
  for (const bad of ['', 'abc', 'https://rumble.com/-livestream-api/get-data', 'http://rumble.com/x?key=abcdef', 'https://evil.example/x?key=abcdefg', 'has spaces in it ok', 'https://u:p@rumble.com/x?key=abcdefg'])
    assert.ok(validateRumbleUrl(bad, cfg).error, bad);
});

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const rumbleFetch = (seen) => async (url) => {
  seen.push(String(url));
  const k = new URL(url).searchParams.get('key');
  if (k === KEY) return json({ now: 1, livestreams: [{ id: 's1', is_live: false, chat: { recent_messages: [], recent_rants: [] } }] });
  return json({ user: { id: null }, errors: [{ code: '403', message: 'Forbidden' }] }, 403);
};

test('checkRumbleUrl: ok / rejected / unreachable', async () => {
  assert.deepStrictEqual(await checkRumbleUrl(CANON, rumbleFetch([])), { ok: true, streams: 1, live: false });
  const bad = await checkRumbleUrl(CANON.replace(KEY, 'WrongKey123'), rumbleFetch([]));
  assert.ok(!bad.ok && bad.reject && /rejected/.test(bad.error) && !bad.error.includes('WrongKey123'));
  const down = await checkRumbleUrl(CANON, async () => { throw new Error('ECONNRESET ' + CANON); });
  assert.ok(!down.ok && !down.reject && !down.error.includes(KEY));
  const cf = await checkRumbleUrl(CANON, async () => new Response('<html>cf</html>', { status: 403 }));
  assert.ok(!cf.ok && !cf.reject);
});

test('settings: bare key saves, verifies, polls; wrong key is rejected with a clear card message; no leaks', async () => {
  const seen = [];
  const app = await startApp({ fetchImpl: rumbleFetch(seen) });
  try {
    app.cfg.rumbleAllowLoopback = false;
    const A = await newUser(app, 'matt');
    const wrong = await A.settings('/settings/rumble', { action: 'save', url: 'WrongKey_999999' });
    assert.strictEqual(wrong.status, 400);
    assert.match(wrong.text, /Rumble rejected this key/);
    assert.match(wrong.text, /rumble-note/);
    assert.ok(!wrong.text.includes('WrongKey_999999'));
    assert.strictEqual(app.store.getIntegration(A.user.id, 'rumble'), undefined);

    const ok = await A.settings('/settings/rumble', { action: 'save', url: ` ${KEY} ` });
    assert.strictEqual(ok.status, 303);
    assert.match(ok.headers.get('location'), /saved=rumble_ok#rumble/);
    const page = await A.client.get('/settings?saved=rumble_ok');
    assert.match(page.text, /Rumble key works/);
    assert.ok(!page.text.includes(KEY));
    assert.ok(seen.includes(CANON), 'validated against the canonical URL');
    await waitFor(() => seen.filter((u) => u === CANON).length >= 2, 3000, 'poller uses the key');
    const logs = app.logger.lines.join('\n');
    for (const s of [KEY, 'WrongKey_999999']) assert.ok(!logs.includes(s), 'secret in logs');
  } finally { await app.close(); }
});
