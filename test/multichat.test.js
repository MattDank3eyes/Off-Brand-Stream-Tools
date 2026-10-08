'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, Client } = require('../testlib/helpers');

test('multichat: filter bar + platform list on dashboard and Chat page, overlay options documented, script served', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    let d = (await A.client.get('/dashboard')).text;
    assert.match(d, /<div class="mc-bar" id="mc-bar"><\/div>/);
    assert.match(d, /id="chat-log"[^>]*data-platforms=""[^>]*data-mc-user="\d+"/, 'nothing connected yet');
    assert.match(d, /src="\/static\/multichat\.js(\?v=\w+)?"/);
    app.ctx.chat.chatStore.putMonitor(A.user.id, 'kick', 'somekick');
    app.ctx.chat.chatStore.putMonitor(A.user.id, 'x', 'somex');
    assert.deepStrictEqual(app.ctx.chat.chatPlatforms(A.user.id), ['kick'], 'X monitor is pending, not listed');
    const c = (await A.client.get('/dashboard/chat')).text;
    assert.match(c, /class="mc-bar" id="mc-bar"/); assert.match(c, /data-platforms="kick"/); assert.match(c, /src="\/static\/multichat\.js(\?v=\w+)?"/);
    assert.match(c, /only change this view; TTS, alerts and stats still get every message/);
    for (const page of ['/settings', '/alerts']) assert.match((await A.client.get(page)).text, /\?platforms=kick,rumble<\/code>.*timestamps=1/, page);
    const js = await new Client(app.url).get('/static/multichat.js');
    assert.strictEqual(js.status, 200); assert.match(js.text, /localStorage/);
    assert.match((await new Client(app.url).get('/static/chat-overlay.js')).text, /qbool\('timestamps', false\)/);
  } finally { await app.close(); }
});

test('PWA cache busting: /static/ URLs carry ?v=<build>, service worker is network-first with a build-scoped cache', async () => {
  const app = await startApp();
  try {
    const { BUILD_ID } = require('../src/build');
    const A = await newUser(app, 'bob');
    const d = (await A.client.get('/dashboard')).text;
    const refs = [...d.matchAll(/(?:src|href)="(\/static\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 5); for (const r of refs) assert.ok(r.endsWith(`?v=${BUILD_ID}`), r);
    assert.strictEqual((await A.client.get(`/static/dash-live.js?v=${BUILD_ID}`)).status, 200);
    const sw = (await new Client(app.url).get('/sw.js')).text;
    assert.ok(sw.includes(`obst-shell-${require('../package.json').version}-${BUILD_ID}`)); assert.ok(sw.includes(`const BUILD = '${BUILD_ID}'`));
    assert.match(sw, /skipWaiting\(\)/); assert.match(sw, /clients\.claim\(\)/); assert.match(sw, /caches\.delete/); assert.match(sw, /network-first/);
    assert.ok(!sw.includes('__BUILD__') && !sw.includes('__VERSION__'));
  } finally { await app.close(); }
});
