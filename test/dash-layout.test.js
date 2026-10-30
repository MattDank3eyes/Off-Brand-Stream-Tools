'use strict';
const test = require('node:test'); const assert = require('node:assert');
const D = require('../src/dash-layout');
const { startApp, newUser, Client } = require('../testlib/helpers');

test('layoutOf: defaults, unknown cards dropped, new cards appended', () => {
  const d = D.layoutOf(null);
  assert.deepStrictEqual(d.left.slice(0, 1), ['preview']); assert.deepStrictEqual(d.right.slice(0, 2), ['chat', 'streaminfo']);
  assert.ok(d.collapsed.includes('breakdown'), 'breakdown collapsed by default');
  const l = D.layoutOf({ left: ['chat', 'bogus'], right: ['chat', 'preview'], hidden: ['top'] });
  assert.deepStrictEqual(l.left[0], 'chat'); assert.strictEqual(l.right[0], 'preview'); assert.deepStrictEqual(l.hidden, ['top']);
  const all = [...l.left, ...l.right, ...l.hidden].sort(); assert.deepStrictEqual(all, Object.keys(D.CARDS).sort());
  assert.ok(D.validate({ left: ['x'] }).error); assert.ok(D.validate({ tiles: ['x'] }).error); assert.strictEqual(D.validate({ reset: true }).value, null);
});

test('POST /api/dash/layout saves per user, renders in order, hides tiles, reset restores', async () => {
  const app = await startApp();
  try {
    const U = await newUser(app, 'lay'); const c = U.client;
    const h = { 'x-csrf-token': U.csrf };
    assert.strictEqual((await c.post('/api/dash/layout', { json: { left: ['x'] }, headers: h })).status, 400);
    assert.strictEqual((await c.post('/api/dash/layout', { json: { left: ['chat'] } })).status, 403);
    const r = await c.post('/api/dash/layout', { json: { left: ['chat', 'preview'], right: ['tiles'], hidden: ['events'], collapsed: ['overlay'], tiles: ['tips'] }, headers: h });
    assert.strictEqual(r.status, 200);
    const d = await c.get('/dashboard');
    const order = [...d.text.matchAll(/data-card="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(order.slice(0, 2), ['chat', 'preview']);
    assert.match(d.text, /class="dc collapsed" data-card="overlay"/);
    assert.match(d.text, /data-tile="follows" hidden/); assert.ok(!/data-tile="tips" hidden/.test(d.text));
    assert.match(d.text, /id="dash-hidden"[^]*data-card="events"/);
    await c.post('/api/dash/layout', { json: { reset: true }, headers: h });
    const d2 = await c.get('/dashboard');
    assert.deepStrictEqual([...d2.text.matchAll(/data-card="([a-z]+)"/g)].map((m) => m[1]).slice(0, 2), ['preview', 'scenes']);
  } finally { await app.close(); }
});
