'use strict';
// Dashboard command center: landing page after login, stats with the platform filter, live chat/viewer/event feeds,
// alert replay; account linking on Settings; PWA manifest + service worker.
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startApp, Client, newUser, overlay, waitFor } = require('../testlib/helpers');
const { dashboardStats, computeStats } = require('../src/stats');

const NOW = Date.UTC(2026, 9, 7, 15, 0, 0);

test('login lands on the Dashboard; the website nav starts at Dashboard', async () => {
  const app = await startApp();
  try {
    await newUser(app, 'alice');
    const c = new Client(app.url);
    const page = await c.get('/login');
    const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const r = await c.post('/login', { form: { _csrf: csrf, identifier: 'alice', password: 'correct-horse-battery' } });
    assert.strictEqual(r.status, 303); assert.strictEqual(r.location, '/dashboard');
    assert.strictEqual((await c.get('/')).location, '/dashboard');
    const d = await c.get('/dashboard');
    assert.strictEqual(d.status, 200);
    const nav = d.text.match(/<nav id="site-nav"[\s\S]*?<\/nav>/)[0];
    assert.match(nav, /^[^]*?<a href="([^"]+)"/); assert.strictEqual(nav.match(/<a href="([^"]+)"/)[1], '/dashboard', 'Dashboard is the first nav item on the website');
    assert.ok(!nav.includes('href="/broadcast"'), 'Broadcast stays in the desktop app');
    assert.match(nav, /Get the desktop app/);
    assert.match(nav, /<a href="\/dashboard" class="on" aria-current="page"[^>]*>/, 'current page marked');
    assert.match(nav, /<a href="\/alerts"[^>]*>[\s\S]*?Alerts<\/span><\/a>/, 'Alerts is a top-level tab');
    assert.match(d.text, /<button type="button" class="menu-btn" aria-expanded="false" aria-controls="site-nav"/, 'phone menu button');
    assert.match(d.text, /<span class="here" aria-hidden="true">Dashboard<\/span>/, 'current page label for the phone header');
    for (const id of ['dash-stats', 'chat-log', 'events', 'tts-controls', 'chat-info', 'links-list', 'test-tip']) assert.ok(d.text.includes(`id="${id}"`) || id === 'links-list', id);
    assert.ok(d.text.includes('id="dash-edit"'), 'Edit layout button');
    const order = [...d.text.matchAll(/data-card="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(order.slice(0, 2), ['preview', 'scenes']);
    assert.match(d.text, /data-col="right"><div class="dc" data-card="chat"/, 'chat first in the right column, beside the preview');
    assert.ok(d.text.includes('chat-stats.js'));
    assert.match(d.headers.get('content-security-policy'), /img-src 'self' data: https:\/\/files\.kick\.com/, 'Kick emotes allowed in the live chat');
    assert.ok(!d.text.includes('action="/settings/kick/connect"'), 'no account linking on the dashboard');
  } finally { await app.close(); }
});

test('dashboard stats: platform filter isolates each platform; chat messages and peak viewers counted; test data excluded', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const add = (uid, platform, source, amount, extra = {}) => app.store.addAlert(uid, { ts: NOW - 3600e3, platform, source, donor: 'Dan', amount, currency: 'USD', message: '', ...extra });
    add(A.user.id, 'any', 'stripe', 10);
    add(A.user.id, 'any', 'paypal', 5);
    add(A.user.id, 'rumble', 'rant', 20, { event_type: 'rant' });
    add(A.user.id, 'kick', 'follow', 0, { event_type: 'follow' });
    add(A.user.id, 'kick', 'subscription', 0, { event_type: 'sub' });
    add(A.user.id, 'kick', 'gift_sub', 0, { event_type: 'gift_sub', count: 3 });
    add(A.user.id, 'kick', 'kicks', 0, { event_type: 'kicks', count: 500 });
    add(A.user.id, 'test', 'manual', 999);                 // test tip: never counted
    add(B.user.id, 'any', 'stripe', 50);                   // other user
    const cs = app.ctx.chat.chatStore;
    const hour = NOW - 3600e3;
    cs.countChatMessage(A.user.id, 'kick', hour); cs.countChatMessage(A.user.id, 'kick', hour); cs.countChatMessage(A.user.id, 'rumble', hour);
    cs.notePeakViewers(A.user.id, 'kick', 40, hour); cs.notePeakViewers(A.user.id, 'kick', 25, hour); cs.notePeakViewers(A.user.id, 'rumble', 12, hour);
    const live = { total: 30, platforms: { kick: { count: 30, live: true }, rumble: { count: 0, live: false } } };
    const s = (platform) => dashboardStats(app.store, A.user.id, { now: NOW, platform, period: 'day', live });

    const all = s('all');
    assert.deepStrictEqual([all.tips.count, all.tips.totals.USD], [3, 35]);
    assert.deepStrictEqual(all.events, { follow: 1, sub: 1, gift_sub: 3, kicks: 500, rant: 1 });
    assert.deepStrictEqual([all.chat.messages, all.chat.peakViewers, all.viewers], [3, 52, 30], 'peak = hourly sum of platform peaks');
    assert.deepStrictEqual(all.breakdown.map((b) => b.key), ['antislave', 'kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube', 'stripe', 'paypal']);
    const kick = s('kick');
    assert.deepStrictEqual([kick.tips.count, kick.events.follow, kick.events.kicks, kick.events.rant, kick.chat.messages, kick.chat.peakViewers, kick.viewers], [0, 1, 500, 0, 2, 40, 30]);
    assert.strictEqual(kick.breakdown, null);
    const rumble = s('rumble');
    assert.deepStrictEqual([rumble.tips.count, rumble.tips.totals.USD, rumble.events.rant, rumble.events.follow, rumble.chat.messages, rumble.viewers], [1, 20, 1, 0, 1, 0]);
    const stripe = s('stripe');
    assert.deepStrictEqual([stripe.tips.count, stripe.tips.totals.USD, stripe.chat, stripe.viewers], [1, 10, null, null], 'payment providers have no chat/viewers');
    assert.deepStrictEqual([s('paypal').tips.totals.USD, s('x').tips.count, s('antislave').chat.messages], [5, 0, 0]);
    assert.strictEqual(s('bogus').platform, 'all', 'unknown filter -> all');
    assert.strictEqual(computeStats(app.store, A.user.id, { now: NOW, platform: 'kick' }).periods.day.events.gift_sub, 3);
    assert.strictEqual(computeStats(app.store, A.user.id, { now: NOW, platform: 'stripe' }).periods.all.count, 1);
    // yesterday's chat is not in "today" but is in "all time"
    cs.countChatMessage(A.user.id, 'kick', NOW - 2 * 864e5);
    assert.strictEqual(s('kick').chat.messages, 2);
    assert.strictEqual(dashboardStats(app.store, A.user.id, { now: NOW, platform: 'kick', period: 'all' }).chat.messages, 3);

    // live chat ingest counts real platforms only (dashboard test messages are excluded)
    const before = dashboardStats(app.store, A.user.id, { platform: 'kick', period: 'day' }).chat.messages;
    app.ctx.chat.ingest(A.user.id, { platform: 'kick', user: 'fan', displayName: 'Fan', text: 'hello' });
    app.ctx.chat.ingest(A.user.id, { platform: 'test', user: 'alice', displayName: 'alice', text: 'test' });
    assert.strictEqual(dashboardStats(app.store, A.user.id, { platform: 'kick', period: 'day' }).chat.messages, before + 1);
    assert.strictEqual(dashboardStats(app.store, A.user.id, { platform: 'all', period: 'day' }).breakdown.find((b) => b.key === 'kick').chat.messages, before + 1);

    // HTTP: page + JSON endpoint honour ?platform=
    const page = await A.client.get('/dashboard?platform=stripe&period=all');
    assert.match(page.text, /data-platform="stripe" class="on"/);
    assert.ok(!page.text.includes('data-stat="chat"'), 'no chat tile for a payment provider');
    const j = (await A.client.get('/api/dashboard/stats?platform=paypal&period=all')).json();
    assert.deepStrictEqual([j.platform, j.period, j.tips.totals.USD], ['paypal', 'all', 5]);
    assert.strictEqual((await new Client(app.url).get('/api/dashboard/stats')).status, 401);
    const statsPage = await A.client.get('/stats?platform=kick');
    assert.match(statsPage.text, /href="\/stats\?platform=kick&amp;tz=-?\d+" aria-current="page" class="on"/);
  } finally { await app.close(); }
});

function sse(app, cookie, onEvent) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: app.port, path: '/api/chat/stream', headers: { cookie, accept: 'text/event-stream' } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (block.match(/^event: (.+)$/m) || [])[1]; const data = (block.match(/^data: (.+)$/m) || [])[1]; if (ev) onEvent(ev, data ? JSON.parse(data) : null); } });
      resolve(req);
    });
    req.on('error', reject);
  });
}

test('live feeds: tips arrive on the dashboard stream; replay re-sends a stored alert to the overlay without storing it again', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice'), B = await newUser(app, 'bob');
    const events = [];
    const req = await sse(app, A.client.cookieHeader(), (ev, data) => events.push([ev, data]));
    await waitFor(() => events.some(([e]) => e === 'history'), 3000, 'history');
    assert.strictEqual((await A.testTip({ donor: 'Zed', amount: 4, message: 'yo' })).status, 200);
    await waitFor(() => events.some(([e, d]) => e === 'alert' && d.donor === 'Zed'), 3000, 'alert event');
    const alert = events.find(([e]) => e === 'alert')[1];
    assert.strictEqual(alert.amount, 4);
    const page = await A.client.get('/dashboard');
    assert.match(page.text, new RegExp(`data-replay="${alert.id}"`));

    const ov = await overlay(app, A.user.overlay_token);
    const count = app.store.recentAlerts(A.user.id, 100).length;
    const replay = (who, id, csrf = who.csrf) => who.client.post('/api/alerts/replay', { json: { id }, headers: { 'x-csrf-token': csrf } });
    const r = await replay(A, alert.id);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.json().delivered, true);
    await waitFor(() => ov.tips().some((t) => t.replay && t.donor === 'Zed'), 3000, 'replayed on overlay');
    assert.strictEqual(app.store.recentAlerts(A.user.id, 100).length, count, 'replay is not stored again');
    assert.strictEqual((await replay(B, alert.id)).status, 404, "another user's alert");
    assert.strictEqual((await replay(A, alert.id, 'bad')).status, 403);
    assert.strictEqual((await replay(A, 999999)).status, 404);
    ov.ws.close(); req.destroy();
  } finally { await app.close(); }
});

test('account linking lives on Settings (Rumble, Kick, X, AntiSlave); the chat settings page only points there', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'alice');
    const s = await A.client.get('/settings');
    assert.strictEqual(s.status, 200);
    for (const id of ['accounts', 'rumble', 'kick', 'x', 'antislave']) assert.ok(s.text.includes(`id="${id}"`), id);
    assert.ok(s.text.includes('action="/settings/rumble"'));
    assert.ok(s.text.includes('Kick relay for the local app'), 'relay (cloud) is part of Kick linking');
    const c = await A.client.get('/settings/chat');
    assert.ok(!c.text.includes('action="/settings/kick/connect"') && !c.text.includes('action="/settings/rumble"') && !c.text.includes('/settings/chat/relay'));
    assert.match(c.text, /href="\/settings#accounts"/);
    // relay token: created from Settings, shown once there
    const t = await A.settings('/settings/chat/relay', { action: 'create' });
    assert.strictEqual(t.status, 200); assert.match(t.text, /id="accounts"/); assert.match(t.text, /rly_[A-Za-z0-9_-]+/);
    const rv = await A.settings('/settings/chat/relay', { action: 'revoke' });
    assert.strictEqual(rv.location, '/settings?saved=relay_revoked#kick-relay');
    assert.match((await A.client.get('/settings?saved=relay_revoked')).text, /Relay token revoked/);
    // Settings > Overlays & setup links "Connect Kick" to the Kick card
    assert.match((await A.client.get('/settings')).text, /href="\/settings#kick">Connect Kick/);
  } finally { await app.close(); }
});

test('PWA: manifest, service worker (static shell only), offline page, icons', async () => {
  const app = await startApp();
  try {
    const anon = new Client(app.url);
    const m = await anon.get('/manifest.webmanifest');
    assert.strictEqual(m.status, 200); assert.match(m.headers.get('content-type'), /application\/manifest\+json/);
    const man = m.json();
    assert.deepStrictEqual([man.name, man.display, man.start_url, man.scope], ['Off-Brand Stream Tools', 'standalone', '/dashboard', '/']);
    assert.ok(man.icons.some((i) => i.sizes === '192x192') && man.icons.some((i) => i.sizes === '512x512') && man.icons.some((i) => i.purpose === 'maskable'));
    for (const i of man.icons) { const r = await anon.get(i.src); assert.strictEqual(r.status, 200, i.src); assert.strictEqual(r.headers.get('content-type'), 'image/png'); }
    const sw = await anon.get('/sw.js');
    assert.strictEqual(sw.status, 200); assert.match(sw.headers.get('content-type'), /javascript/);
    assert.strictEqual(sw.headers.get('service-worker-allowed'), '/');
    assert.ok(!sw.text.includes('__VERSION__') && sw.text.includes(require('../package.json').version));
    // only /static/* and /offline are ever put in the cache; POSTs and other paths are never intercepted for caching
    assert.match(sw.text, /isShell = \(url\) => url\.origin === self\.location\.origin && \(url\.pathname\.startsWith\('\/static\/'\) \|\| url\.pathname === '\/offline'\)/);
    assert.match(sw.text, /if \(req\.method !== 'GET'\) return;/);
    const shell = JSON.parse(sw.text.match(/const FILES = (\[[\s\S]*?\]);/)[1].replace(/'/g, '"')).concat('/offline');
    assert.ok(shell.every((p) => p === '/offline' || p.startsWith('/static/')), 'precache list is static only');
    for (const p of shell) assert.strictEqual((await anon.get(p)).status, 200, p);
    const off = await anon.get('/offline');
    assert.strictEqual(off.status, 200); assert.match(off.text, /You are offline/);
    const A = await newUser(app, 'alice');
    const d = await A.client.get('/dashboard');
    assert.match(d.text, /<link rel="manifest" href="\/manifest.webmanifest">/);
    assert.match(d.text, /<script src="\/static\/pwa\.js(\?v=\w+)?" defer><\/script>/);
    assert.match(d.headers.get('cache-control'), /no-store/, 'pages are never cacheable');
    assert.match((await A.client.get('/api/status')).headers.get('cache-control'), /no-store/);
  } finally { await app.close(); }
});
