#!/usr/bin/env node
'use strict';
// End-to-end smoke test in headless Chrome (real browser, real server, mock Kick):
//   sign up -> configure tip page, Stripe link, GIPHY key, alert rules -> connect Kick (mock OAuth) ->
//   alert overlay renders a test tip and a KICKs alert -> chat overlay shows a mock Kick message with an emote ->
//   viewer widget -> tip page with automatic Kick LIVE badge -> stats -> dashboard with onboarding progress ->
//   fresh signup sets up Stripe tips (3 manual steps, then Connect with Stripe) and gets working card tips (mock Stripe).
// Screenshots (PNG) go to --out (default /workspace/screens).
//   npm run smoke [-- --out dir]        CHROME_BIN=/path/to/chrome to override
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { startServer } = require('../src');
const { createMockRumble } = require('./mock-rumble');
const { createMockKick } = require('./mock-kick');
const { createMockPayments } = require('../testlib/mock-payments');
const { signStripe } = require('../testlib/helpers');
const CONNECT_WHSEC = 'whsec_smoke_connect_platform_000';

const OUT = (() => { const i = process.argv.indexOf('--out'); return path.resolve(i > 0 ? process.argv[i + 1] : '/workspace/screens'); })();
const CHROME = process.env.CHROME_BIN || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const steps = [];
const step = (name) => { steps.push(name); console.log(`- ${name}`); };

class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.logs = [];
    ws.on('message', (m) => { const d = JSON.parse(m); if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); }
      if (d.method === 'Runtime.exceptionThrown') this.logs.push('exception: ' + JSON.stringify(d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description || d.params.exceptionDetails.text));
      if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') this.logs.push('console: ' + d.params.entry.text + ' ' + (d.params.entry.url || '')); }); }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text) + '\n  in: ' + expr.slice(0, 200));
    return r.result.value;
  }
  async waitFor(expr, ms = 8000, what = expr) {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (await this.eval(expr)) return; } catch { /* page navigating */ } await sleep(100); }
    throw new Error('timed out waiting for: ' + what + (this.logs.length ? '\n  page errors: ' + this.logs.join('\n  ') : ''));
  }
  async goto(url) { await this.send('Page.navigate', { url }); await sleep(150); await this.waitFor(`document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(url.split('?')[0])})`, 10000, 'load ' + url); }
  async submit(formSel, values = {}, submitter) {
    const before = await this.eval('location.href');
    await this.eval(`(() => { const f = document.querySelector(${JSON.stringify(formSel)}); if (!f) throw new Error('no form ${formSel}');
      for (const [k, v] of Object.entries(${JSON.stringify(values)})) {
        const els = f.querySelectorAll('[name="' + k + '"]'); if (!els.length) throw new Error('no field ' + k);
        for (const el of els) { if (el.type === 'checkbox') el.checked = !!v; else if (el.type === 'radio') el.checked = el.value === v; else el.value = v; }
      }
      const b = ${submitter ? `f.querySelector(${JSON.stringify(submitter)})` : 'null'}; f.requestSubmit(b || undefined); })()`);
    await sleep(200);
    try {
      await this.waitFor(`document.readyState === 'complete' && (location.href !== ${JSON.stringify(before)} || !document.querySelector(${JSON.stringify(formSel)}) || !!document.querySelector('.flash, .notice, .error, .ok'))`, 10000, 'submit ' + formSel);
      const err = await this.eval(`(document.querySelector('.flash.err, .flash.error, [role=alert]') || {}).textContent || ''`);
      if (err) throw new Error(`form ${formSel} rejected: ${err.trim()}`);
    } catch (e) { e.message += '\n  page text: ' + (await this.eval('document.body && document.body.innerText.slice(0, 400)').catch(() => '?')); throw e; }
  }
  async shot(file, { width = 1280, height = 900, full = false, bg, mobile = false } = {}) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (bg) await this.send('Emulation.setDefaultBackgroundColorOverride', { color: bg });
    await sleep(300);
    let clip;
    if (full) { const h = await this.eval('Math.min(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), 4000)'); clip = { x: 0, y: 0, width, height: h, scale: 1 }; }
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full, ...(clip ? { clip } : {}) });
    fs.writeFileSync(path.join(OUT, file), Buffer.from(r.data, 'base64'));
    console.log(`  screenshot ${path.join(OUT, file)}`);
  }
}

async function main() {
  if (!CHROME) throw new Error('Chrome/Chromium not found (set CHROME_BIN)');
  fs.mkdirSync(OUT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-smoke-'));
  const mk = createMockKick({ username: 'smokestreamer' });
  await new Promise((r) => mk.server.listen(0, '127.0.0.1', r));
  const mkUrl = `http://127.0.0.1:${mk.server.address().port}`;
  const mr = createMockRumble({ key: 'smokeRumbleKey', seedHistory: false });
  await new Promise((r) => mr.server.listen(0, '127.0.0.1', r));
  const mrUrl = `http://127.0.0.1:${mr.server.address().port}/-livestream-api/get-data?key=smokeRumbleKey`;
  const mp = await createMockPayments().listen();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const quiet = { info() {}, warn: (...a) => console.log('  [app warn]', ...a), error: (...a) => console.log('  [app error]', ...a) };
  const srv = await startServer({ mode: 'cloud', port, host: '127.0.0.1', dataDir: tmp, dbPath: path.join(tmp, 'smoke.db'), appSecret: 'smoke-test-secret-'.padEnd(48, 'x'), logger: quiet,
    kickClientId: 'mock-client', kickClientSecret: 'mock-secret', kickRedirectUri: `${base}/auth/kick/callback`, kickApiBase: mkUrl, kickIdBase: mkUrl, kickViewerPollSec: 0.5, rumbleAllowLoopback: true, rumblePollIntervalSec: 1,
    stripeApiBase: mp.base, stripeConnectBase: mp.base, stripeConnect: { clientId: 'ca_smoke', platformKey: mp.platformKey, webhookSecret: CONNECT_WHSEC, feePercent: 0 } }, {});
  const ctx = srv.app.ctx;

  const cport = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${path.join(tmp, 'chrome')}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  const cleanup = async () => {
    const exited = new Promise((r) => { if (chrome.exitCode !== null) r(); else chrome.once('exit', r); });
    try { chrome.kill('SIGKILL'); } catch { /* */ }
    await Promise.race([exited, sleep(3000)]);
    await srv.close().catch(() => {}); mk.server.close(); mr.server.close(); mp.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { console.log('  (temp dir not removed: ' + e.message + ')'); }
  };
  try {
    let ver;
    for (let i = 0; i < 100 && !ver; i++) { await sleep(100); ver = await fetch(`http://127.0.0.1:${cport}/json/version`).then((r) => r.json()).catch(() => null); }
    if (!ver) throw new Error('Chrome did not start');
    // each page in its own window: background tabs are throttled (no animation frames), so overlays would not render
    const bws = new WebSocket(ver.webSocketDebuggerUrl, { perMessageDeflate: false });
    await new Promise((r, j) => { bws.on('open', r); bws.on('error', j); });
    const browser = new Page(bws);
    const open = async (url = 'about:blank') => {
      const { targetId } = await browser.send('Target.createTarget', { url, newWindow: true });
      const ws = new WebSocket(`ws://127.0.0.1:${cport}/devtools/page/${targetId}`, { perMessageDeflate: false });
      await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
      const p = new Page(ws); await p.send('Page.enable'); await p.send('Runtime.enable'); await p.send('Log.enable');
      return p;
    };
    const page = await open();
    console.log(`server ${base}, chrome ${ver.Browser}`);

    step('sign up');
    await page.goto(`${base}/signup`);
    await page.submit('form[action="/signup"]', { username: 'smokestreamer', email: 'smoke@example.com', password: 'correct horse battery staple' });
    await page.waitFor(`location.pathname === '/dashboard'`, 8000, 'dashboard after sign-up').catch(async (e) => { e.message += '\n  page: ' + await page.eval('document.body.innerText.slice(0,500)'); throw e; });
    if (!(await page.eval(`!!document.querySelector('.setup-banner') && !document.querySelector('.checklist')`))) throw new Error('setup banner missing (or checklist still on the dashboard)');
    const u = ctx.store.getUserByUsername('smokestreamer');
    const tok = u.overlay_token;

    step('configure: tip page, GIPHY key, Stripe payment link');
    await page.goto(`${base}/settings/profile`);
    await page.submit('form[action="/settings/profile"]', { display_name: 'Smoke Streamer', bio: 'Thanks for the support! <b>not bold</b>', link_kick: 'https://kick.com/smokestreamer', link_rumble: 'https://rumble.com/c/smokestreamer',
      audience_enabled: true, audience_rumble_followers: true, audience_rumble_subs: true, audience_kick_subs: true, embed_enabled: true, embed_platform: 'kick', embed_show: 'live' });
    await page.goto(`${base}/settings`);
    await page.submit('form[action="/settings/rumble"]', { url: mrUrl });
    await page.goto(`${base}/settings/profile`);
    // on a phone (390 wide): flip the "Public tip page" switch at the top, then save the tip box; a bad value shows its error in view
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await page.goto(`${base}/settings/profile`);
    if (!await page.eval(`document.getElementById('tip-state-text').textContent === 'Off' && !!document.getElementById('pay-hint') && document.getElementById('vis-save').hidden && document.getElementById('tip-enabled').getBoundingClientRect().bottom < innerHeight`)) throw new Error('tip switch not at the top / wrong initial state');
    await page.shot('tip-switch-mobile-off.png', { width: 390, height: 844, mobile: true });
    await page.eval(`document.getElementById('tip-enabled').click()`);
    await page.waitFor(`document.getElementById('tip-state-text').textContent === 'Public' && document.getElementById('tip-state').classList.contains('ok')`, 5000, 'switch shows Public').catch(async (e) => { e.message += '\n  ' + await page.eval(`document.getElementById('vis-error').textContent + ' / ' + document.getElementById('tip-state-text').textContent + ' / ' + document.getElementById('tip-enabled').checked`); throw e; });
    for (let i = 0; i < 30 && !ctx.store.getProfile(u.id).tip_enabled; i++) await sleep(100);
    if (!ctx.store.getProfile(u.id).tip_enabled) throw new Error('tip switch did not persist');
    if (await page.eval(`location.pathname + location.search`) !== '/settings/profile') throw new Error('switch reloaded the page');
    await page.shot('tip-switch-mobile-on.png', { width: 390, height: 844, mobile: true });
    await page.eval(`(() => { const f = document.querySelector('form[action="/settings/tip-page"]'); f.min_amount.value = '50'; f.max_amount.value = '10'; f.requestSubmit(); })()`);
    await page.waitFor(`document.readyState === 'complete' && !!document.getElementById('form-error')`, 8000, 'tip box error');
    await sleep(400);
    if (!await page.eval(`(() => { const e = document.getElementById('form-error'), r = e.getBoundingClientRect(); return e.closest('#tip-box') && r.top >= 0 && r.bottom <= innerHeight && document.activeElement === e && /Maximum tip/.test(e.textContent); })()`)) throw new Error('tip box error not shown in view: ' + await page.eval(`JSON.stringify(document.getElementById('form-error').getBoundingClientRect())`));
    await page.shot('tip-error-mobile.png', { width: 390, height: 844, mobile: true });
    if (!ctx.store.getProfile(u.id).tip_enabled) throw new Error('error turned the tip page off');
    await page.submit('form[action="/settings/tip-page"]', { min_amount: '1', max_amount: '500', show_recent: true, show_messages: true, show_top: true, presets: '3, 5, 10, 25' });
    { const pr = ctx.store.getProfile(u.id); if (!pr.tip_enabled || pr.presets !== '3,5,10,25' || pr.max_amount !== 500) throw new Error('tip box save did not persist: ' + JSON.stringify({ e: pr.tip_enabled, p: pr.presets, m: pr.max_amount })); }
    if (!await page.eval(`document.getElementById('tip-state-text').textContent === 'Public'`)) throw new Error('state lost after tip box save');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(`${base}/alerts`);       // GIPHY key lives on the Alerts tab
    await page.submit('form[action="/settings/giphy"]', { giphy_key: 'smokeGiphyKey0123456789', gifs_enabled: true });
    await page.goto(`${base}/settings#payments`);
    await page.submit('details.pay-opt form[action="/settings/stripe-checkout"]', { stripe_link: 'https://buy.stripe.com/test_smoke123' }, 'button[value="save_link"]');

    step('configure: alert rules (tip tier + KICKs tier)');
    await page.goto(`${base}/alerts`);
    await page.submit('#rule-form', { name: 'Big tips', event_type: 'tip', min_amount: '5', template: '{name} tipped {amount}! {message}', duration_ms: '8000', text_color: '#ffffff', bg_color: '#1b1430', accent_color: '#53fc18', font: 'system', image_source: 'none' });
    await page.goto(`${base}/alerts`);
    await page.submit('#rule-form', { name: 'KICKs', event_type: 'kicks', min_amount: '100', template: '{name} sent {amount}! {message}', duration_ms: '8000', text_color: '#ffffff', bg_color: '#0b2a12', accent_color: '#53fc18', font: 'system', image_source: 'none' });

    step('connect Kick (mock OAuth in the browser)');
    await page.goto(`${base}/settings`);      // account linking lives in Settings -> Connected accounts
    await page.submit('form[action="/settings/kick/connect"]', {});
    await page.waitFor(`location.pathname === '/settings' && document.querySelector('#kick') && document.querySelector('#kick').innerText.includes('smokestreamer')`, 10000, 'Kick connected');

    step('alert overlay renders a test tip');
    const ov = await open();
    await ov.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 40, g: 44, b: 52, a: 1 } });
    await ov.goto(`${base}/overlay/${tok}`);
    await ov.waitFor(`document.readyState === 'complete'`);
    await sleep(800);
    await page.goto(`${base}/dashboard`);
    await page.eval(`(() => { const f = document.getElementById('test-tip'); f.donor.value = 'Smoke Tester'; f.amount.value = '10'; f.message.value = 'First test tip https://youtu.be/dQw4w9WgXcQ <script>alert(1)</script>'; f.requestSubmit(); })()`);   // AJAX form
    await page.waitFor(`/Sent/.test(document.getElementById('test-result').textContent)`, 5000, 'test tip sent');
    await ov.waitFor(`document.body.innerText.includes('Smoke Tester')`, 8000, 'alert card with donor').catch(async (e) => {
      e.message += '\n  dashboard: ' + await page.eval(`(document.getElementById('test-result') || {}).textContent`) + '\n  overlay: ' + await ov.eval('document.body.innerHTML.slice(0, 600)') + '\n  overlays connected: ' + ctx.hub.overlayCount(u.id) + '\n  logs: ' + page.logs.concat(ov.logs).join(' | ');
      throw e; });
    if (await ov.eval(`!!document.querySelector('script:not([src])') || document.body.innerHTML.includes('<script>alert')`)) throw new Error('raw script in overlay');
    await sleep(1200);
    await ov.shot('alert-overlay.png', { width: 1280, height: 720 });

    step('mock Kick webhooks: chat message with emote, follow, sub, KICKs, live status');
    const chatOv = await open();
    await chatOv.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 40, g: 44, b: 52, a: 1 } });
    await chatOv.goto(`${base}/chat/${tok}`);
    await sleep(800);
    const hook = async (type, payload) => { const r = await mk.sendWebhook(base, type, payload); if (r.status !== 200) throw new Error(`${type} webhook -> ${r.status}`); };
    await hook('livestream.status.updated', mk.payloads.live ? mk.payloads.live(true) : { broadcaster: { user_id: 4242, username: 'smokestreamer' }, is_live: true, title: 'Smoke stream', started_at: new Date().toISOString() });
    await hook('chat.message.sent', mk.payloads.chat('hello chat [emote:37226:KEKW] gg', { sender: 'KickFan', color: '#53FC18', badges: [{ text: 'Subscriber', type: 'subscriber', count: 3 }] }));
    await hook('chat.message.sent', mk.payloads.chat('<img src=x onerror=alert(1)> is just text here', { sender: 'Tester' }));
    await hook('chat.message.sent', mk.payloads.chat('clip of the day: https://kick.com/smokestreamer/clips/clip_01ABC and my merch shop.example.org/hoodie', { sender: 'ClipMaker', color: '#66ccff' }));
    await chatOv.waitFor(`document.querySelector('img[src*="files.kick.com/emotes/37226"]') && document.querySelector('img[src*="files.kick.com/emotes/37226"]').complete && document.body.innerText.includes('KickFan')`, 10000, 'chat message with loaded emote');
    if (await chatOv.eval(`!!document.querySelector('img[src="x"]')`)) throw new Error('chat XSS: injected <img> rendered');
    await hook('channel.followed', mk.payloads.follow('NewFollower'));
    await hook('kicks.gifted', mk.payloads.kicks('KickWhale', 500, 'take my KICKs'));
    await ov.waitFor(`document.body.innerText.includes('KickWhale') && document.body.innerText.includes('500 KICKs')`, 25000, 'KICKs alert rendered as "500 KICKs"');
    await sleep(1200);
    await ov.shot('alert-overlay-kicks.png', { width: 1280, height: 720 });
    await hook('channel.subscription.new', mk.payloads.sub('NewSub'));
    await hook('chat.message.sent', mk.payloads.chat('PogU [emote:37226:KEKW] [emote:37226:KEKW]', { sender: 'EmoteLord', color: '#ff66cc' }));
    await sleep(800);
    await chatOv.shot('chat-overlay.png', { width: 600, height: 500 });

    step('viewer widget');
    const vw = await open();
    await vw.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 40, g: 44, b: 52, a: 1 } });
    await vw.goto(`${base}/widget/viewers/${tok}`);
    await vw.waitFor(`/\\d/.test(document.body.innerText)`, 10000, 'viewer count');
    await vw.shot('viewer-widget.png', { width: 400, height: 160 });

    step('tip page (automatic Kick LIVE badge)');
    const tp = await open();
    await tp.goto(`${base}/tip/smokestreamer`);
    await tp.waitFor(`document.body.innerText.includes('Smoke Streamer') && /LIVE/.test(document.body.innerText)`, 8000, 'tip page with LIVE badge');
    await tp.waitFor(`document.querySelectorAll('.counts .count').length >= 3 && !!document.querySelector('iframe[src^="https://player.kick.com/smokestreamer"]')`, 8000, 'follower/sub counts and Kick player');
    if (/unavailable/i.test(await tp.eval('document.body.innerText'))) throw new Error('"unavailable" label rendered');
    await sleep(2500);   // let the embedded player paint
    if (await tp.eval(`!!document.querySelector('b') && document.querySelector('b').textContent === 'not bold'`)) throw new Error('bio HTML rendered');
    await tp.shot('tip-page.png', { width: 1280, height: 900, full: true });
    await tp.shot('tip-page-mobile.png', { width: 390, height: 844, full: true, mobile: true });

    step('stats');
    await page.goto(`${base}/stats`);
    await page.waitFor(`document.body.innerText.includes('KICKs') || document.body.innerText.includes('follow')`, 5000, 'community events in stats');
    await page.shot('stats.png', { width: 1280, height: 900, full: true });

    step('Links menu (links caught from chat and tip messages)');
    await page.goto(`${base}/dashboard/links`);
    await page.waitFor(`document.querySelectorAll('.link-item').length >= 3`, 5000, 'caught links listed');
    const linkCheck = await page.eval(`[...document.querySelectorAll('.link-item a.btn')].every((a) => a.target === '_blank' && a.rel.includes('noopener') && a.rel.includes('noreferrer') && /^https?:/.test(a.href))`);
    if (!linkCheck) throw new Error('link buttons must open in a new tab with rel=noopener noreferrer');
    await page.shot('links.png', { width: 1280, height: 700, full: true });

    step('dashboard TTS controls: pause, rate + interval sliders (persisted)');
    await page.goto(`${base}/dashboard`);
    await page.waitFor(`!!document.getElementById('tts-toggle')`, 5000, 'TTS controls');
    await page.eval(`document.getElementById('tts-toggle').click()`);
    await page.waitFor(`document.getElementById('tts-toggle').textContent.includes('Play')`, 5000, 'paused');
    await page.eval(`(() => { for (const [id, v] of [['tts-rate', '1.5'], ['tts-interval', '8']]) { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
    await sleep(1200);
    const t = ctx.chat.getSettings(u.id).tts;
    if (!(t.paused === true && t.rate === 1.5 && t.intervalSec === 8)) throw new Error('TTS controls not persisted: ' + JSON.stringify({ paused: t.paused, rate: t.rate, intervalSec: t.intervalSec }));
    await page.eval(`document.getElementById('tts-toggle').click()`);
    await page.waitFor(`document.getElementById('tts-toggle').textContent.includes('Pause')`, 5000, 'resumed');

    step('dashboard (onboarding progress, recent alerts)');
    await page.goto(`${base}/dashboard`);
    const progress = await page.eval(`(document.body.innerText.match(/\\(\\d\\/6\\)/) || ['(banner hidden)'])[0]`);
    console.log(`  onboarding: ${progress}`);
    await page.shot('dashboard.png', { width: 1280, height: 900, full: true });

    step('dashboard command center: live chat, events + replay, viewers, platform filter, PWA, desktop + mobile');
    await page.goto(`${base}/dashboard?platform=all&period=day`);
    await page.waitFor(`document.querySelector('#chat-log img[src*="files.kick.com/emotes/37226"]') && document.getElementById('chat-log').innerText.includes('KickFan')`, 8000, 'combined live chat with Kick emote');
    if (await page.eval(`!!document.querySelector('#chat-log img[src="x"]')`)) throw new Error('dashboard chat XSS: injected <img> rendered');
    await page.waitFor(`document.querySelector('#chat-log .line .pi-kick') !== null`, 3000, 'platform badge on chat lines');
    await page.waitFor(`['KickWhale', 'NewSub', 'NewFollower', 'Smoke Tester'].every((n) => document.getElementById('events').innerText.includes(n))`, 5000, 'events feed');
    await page.waitFor(`Number(document.getElementById('viewers-total').textContent.replace(/\\D/g, '')) > 0 && /\\d/.test(document.querySelector('[data-viewers="kick"]').textContent)`, 8000, 'live viewer counts');
    await page.waitFor(`Number(document.querySelector('[data-stat="chat"]').textContent.replace(/\\D/g, '')) >= 3 && Number(document.querySelector('[data-stat="kicks"]').textContent.replace(/\\D/g, '')) >= 500`, 8000, 'stats tiles (chat messages, KICKs)');
    // a live event arrives without reloading
    await hook('channel.subscription.new', mk.payloads.sub('LiveSubscriber'));
    await page.waitFor(`document.getElementById('events').innerText.includes('LiveSubscriber')`, 5000, 'live event pushed to the dashboard');
    // replay the KICKs alert on the overlay
    await page.eval(`(() => { const li = [...document.querySelectorAll('#events li.ev')].find((l) => l.innerText.includes('KickWhale')); li.querySelector('[data-replay]').click(); })()`);
    await page.waitFor(`/Replayed/.test(document.getElementById('replay-result').textContent)`, 5000, 'replay acknowledged');
    // platform filter: Kick only
    await page.eval(`document.querySelector('.pfilter a[data-platform="kick"]').click()`);
    await page.waitFor(`location.search.includes('platform=kick') && document.querySelector('.pfilter a.on').dataset.platform === 'kick' && !document.querySelector('table.breakdown')`, 5000, 'Kick filter');
    await page.eval(`document.querySelector('.pfilter a[data-platform="all"]').click()`);
    await page.waitFor(`location.search.includes('platform=all') && !!document.querySelector('table.breakdown')`, 5000, 'All filter with per-platform breakdown');
    // installable: manifest linked + service worker registered (http://127.0.0.1 is a secure context)
    await page.waitFor(`!!document.querySelector('link[rel="manifest"]')`, 2000, 'manifest link');
    const swOk = await page.eval(`Promise.race([navigator.serviceWorker.ready.then((r) => !!r.active), new Promise((r) => setTimeout(() => r(false), 8000))])`);
    if (!swOk) throw new Error('service worker did not activate');
    await sleep(600);
    await page.shot('dashboard-v2.png', { width: 1280, height: 900, full: true });
    await page.shot('dashboard-v2-mobile.png', { width: 390, height: 844, mobile: true });
    await page.eval(`document.querySelector('.dash-tabs [data-tab="live"]').click()`);
    await sleep(300);
    if (!await page.eval(`getComputedStyle(document.querySelector('.dash-live')).display !== 'none' && getComputedStyle(document.querySelector('.dash-stats')).display === 'none'`)) throw new Error('mobile tabs do not switch panels');
    await page.shot('dashboard-v2-mobile-chat.png', { width: 390, height: 844, mobile: true });
    await page.eval(`document.querySelector('.dash-tabs [data-tab="events"]').click()`);
    await sleep(300);
    await page.shot('dashboard-v2-mobile-events.png', { width: 390, height: 844, mobile: true });
    await page.eval(`(() => { try { localStorage.removeItem('dash-tab'); } catch {} })()`);

    step('v3 UI: sidebar nav, Alerts tab with per-type tests, phone menu (desktop 1280 + mobile 390)');
    await page.goto(`${base}/dashboard?platform=all&period=day`);
    await page.waitFor(`document.getElementById('chat-log').innerText.includes('KickFan')`, 8000, 'dashboard chat');
    await sleep(400);
    await page.shot('v3-dashboard.png', { width: 1280, height: 900, full: true });
    await page.shot('v3-dashboard-mobile.png', { width: 390, height: 844, mobile: true });
    await page.goto(`${base}/alerts`);
    await page.waitFor(`document.querySelector('.site-nav a.on') && document.querySelector('.site-nav a.on').getAttribute('href') === '/alerts'`, 3000, 'Alerts is the current tab');
    for (const t of ['tip', 'rant', 'follow', 'sub', 'gift_sub', 'kicks']) if (!await page.eval(`!!document.querySelector('[data-test-alert="${t}"]')`)) throw new Error('missing test button ' + t);
    await page.eval(`document.querySelector('[data-test-alert="follow"]').click()`);
    await page.waitFor(`/sent to your overlay/.test(document.getElementById('test-alert-result').textContent)`, 5000, 'per-type test acknowledged');
    await ov.waitFor(`document.body.innerText.includes('TestFollower')`, 30000, 'test follow shown on the overlay');
    await page.shot('v3-alerts.png', { width: 1280, height: 900, full: true });
    await page.shot('v3-alerts-mobile.png', { width: 390, height: 844, mobile: true });
    if (await page.eval(`document.documentElement.scrollWidth > 392`)) throw new Error('phone layout overflows horizontally: ' + await page.eval('document.documentElement.scrollWidth'));
    // phone menu: button toggles aria-expanded, shows the nav, Escape closes it
    const navShown = `getComputedStyle(document.getElementById('site-nav')).display !== 'none'`;
    if (await page.eval(navShown)) throw new Error('phone nav should start closed');
    if (await page.eval(`getComputedStyle(document.querySelector('.here')).display === 'none' || document.querySelector('.here').textContent !== 'Alerts'`)) throw new Error('current page label missing in the phone header');
    await page.eval(`document.querySelector('.menu-btn').click()`);
    await page.waitFor(`document.querySelector('.menu-btn').getAttribute('aria-expanded') === 'true' && ${navShown} && document.activeElement && document.activeElement.closest('#site-nav')`, 3000, 'menu opens and focuses the nav');
    await sleep(250);
    await page.shot('v3-mobile-menu.png', { width: 390, height: 844, mobile: true });
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.waitFor(`document.querySelector('.menu-btn').getAttribute('aria-expanded') === 'false' && !(${navShown}) && document.activeElement === document.querySelector('.menu-btn')`, 3000, 'Escape closes the menu');
    await page.goto(`${base}/settings`);
    await page.shot('v3-settings.png', { width: 1280, height: 900, full: true });

    step('PWA after a deploy: versioned /static URLs, network-first service worker ignores stale cached JS/CSS');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await page.goto(`${base}/dashboard`);
    const unversioned = await page.eval(`[...document.querySelectorAll('script[src^="/static/"], link[href^="/static/"]')].map((e) => e.getAttribute('src') || e.getAttribute('href')).filter((u) => !/\\?v=[A-Za-z0-9._-]+$/.test(u))`);
    if (unversioned.length) throw new Error('static URLs without ?v=build: ' + unversioned.join(', '));
    await page.waitFor(`!!navigator.serviceWorker.controller`, 10000, 'service worker controls the dashboard').catch(async () => { await page.goto(`${base}/dashboard`); await page.waitFor(`!!navigator.serviceWorker.controller`, 10000, 'service worker controls the dashboard'); });
    const poisoned = await page.eval(`(async () => { let n = 0; for (const k of await caches.keys()) { const c = await caches.open(k); for (const r of await c.keys()) { const css = /\\.css/.test(r.url); if (!/\\.(js|css)/.test(r.url)) continue; await c.put(r, new Response(css ? 'body{display:none!important}' : 'throw new Error("STALE_CACHED_JS")', { headers: { 'Content-Type': css ? 'text/css' : 'text/javascript' } })); n++; } } return n; })()`);
    if (!poisoned) throw new Error('service worker cached nothing to poison');
    await page.goto(`${base}/dashboard`);
    await page.eval(`document.querySelector('.dash-tabs [data-tab="events"]').click()`);
    await page.waitFor(`getComputedStyle(document.body).display !== 'none' && getComputedStyle(document.querySelector('.dash-events')).display !== 'none'`, 4000, 'fresh CSS + tabs work despite a stale cache');
    const tt0 = await page.eval(`document.getElementById('tts-toggle').textContent`);
    await page.eval(`document.getElementById('tts-toggle').click()`);
    await page.waitFor(`document.getElementById('tts-toggle').textContent !== ${JSON.stringify(tt0)}`, 4000, 'TTS button works');
    await page.eval(`document.getElementById('tts-toggle').click()`);
    if (page.logs.some((l) => l.includes('STALE_CACHED_JS'))) throw new Error('stale cached JS was executed');
    // regression: reopening the dashboard with Chat as the remembered tab must not kill the tab handlers
    await page.eval(`localStorage.setItem('dash-tab', 'live')`);
    const exBefore = page.logs.filter((l) => l.startsWith('exception')).length;
    await page.goto(`${base}/dashboard`);
    await page.waitFor(`document.getElementById('dash').dataset.tab === 'live'`, 4000, 'Chat tab restored');
    await page.eval(`document.querySelector('.dash-tabs [data-tab="stats"]').click()`);
    await page.waitFor(`document.getElementById('dash').dataset.tab === 'stats' && getComputedStyle(document.querySelector('.dash-stats')).display !== 'none'`, 3000, 'tabs switch after reopening on Chat');
    if (page.logs.filter((l) => l.startsWith('exception')).length > exBefore) throw new Error('exception on load with Chat tab remembered: ' + page.logs.slice(-1));
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    step('multichat: platform filter chips + timestamps toggle, remembered per user, view-only');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(`${base}/dashboard?platform=all&period=day`);
    await page.waitFor(`document.getElementById('chat-log').innerText.includes('KickFan') && document.querySelector('#mc-bar .mc-chip.p-kick')`, 8000, 'filter chips');
    await page.waitFor(`Number(document.querySelector('#mc-bar .p-kick .mc-n').textContent) > 0`, 5000, 'Kick message count');
    await page.eval(`document.querySelector('#mc-bar .p-kick').click()`);
    const vis = `[...document.querySelectorAll('#chat-log .line')].filter((l) => l.offsetParent !== null)`;
    if (!await page.eval(`${vis}.length > 0 && ${vis}.every((l) => l.dataset.platform === 'kick') && document.querySelector('#mc-bar .p-kick').getAttribute('aria-pressed') === 'true'`)) throw new Error('Kick-only filter failed');
    await page.eval(`document.querySelector('#mc-bar .mc-ts').click()`);
    if (await page.eval(`[...document.querySelectorAll('#chat-log .ts')].some((t) => t.offsetParent !== null)`)) throw new Error('timestamps toggle failed');
    await page.goto(`${base}/dashboard/chat`);
    await page.waitFor(`document.querySelector('#mc-bar .p-kick') && document.querySelector('#mc-bar .p-kick').getAttribute('aria-pressed') === 'true' && document.getElementById('chat-log').classList.contains('mc-no-ts')`, 8000, 'filters remembered on the Chat page');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    if (await page.eval('document.documentElement.scrollWidth > 392')) throw new Error('Chat page overflows at 390px with the filter bar');
    await page.eval(`document.getElementById('mc-bar').scrollIntoView({ block: 'start' }); window.scrollBy(0, -70)`);
    await page.shot('final-multichat-mobile.png', { width: 390, height: 844, mobile: true });
    await page.eval(`document.querySelector('#mc-bar .mc-all').click(); document.querySelector('#mc-bar .mc-ts').click()`);
    if (!await page.eval(`document.querySelector('#mc-bar .mc-all').getAttribute('aria-pressed') === 'true' && !document.getElementById('chat-log').className.includes('mc-hide')`)) throw new Error('All did not reset the filter');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    step('final polish: every logged-in page fits 390px; final screenshots');
    for (const path of ['/dashboard', '/dashboard/chat', '/alerts', '/dashboard/links', '/stats', '/settings/media', '/settings/chat', '/settings/profile', '/team', '/settings']) {
      await page.goto(`${base}${path}`);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await sleep(200);
      const w = await page.eval('document.documentElement.scrollWidth');
      if (w > 392) throw new Error(`${path} overflows at 390px (${w}px)`);
      await page.shot(`final-m${path.replace(/\//g, '-')}.png`, { width: 390, height: 844, mobile: true });
    }
    await page.goto(`${base}/dashboard?platform=all&period=day`);
    await page.waitFor(`document.getElementById('chat-log').innerText.includes('KickFan')`, 8000, 'dashboard chat');
    await sleep(400);
    await page.shot('final-dashboard-desktop.png', { width: 1280, height: 900, full: true });
    await page.shot('final-dashboard-mobile.png', { width: 390, height: 844, mobile: true });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(`${base}/settings`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.shot('clean-settings-desktop.png', { width: 1280, height: 900, full: true });
    await page.shot('clean-settings-mobile.png', { width: 390, height: 844, full: true, mobile: true });
    await page.goto(`${base}/team`);
    await page.shot('clean-team-mobile.png', { width: 390, height: 844, full: true, mobile: true });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(`${base}/settings#kick`);
    await page.eval(`document.querySelector('.accounts-grid, #kick').scrollIntoView()`);
    await page.shot('final-settings-accounts.png', { width: 1280, height: 1100 });
    await tp.goto(`${base}/tip/smokestreamer`);
    await tp.waitFor(`!!document.querySelector('iframe[src^="https://player.kick.com/"]')`, 8000, 'live player');
    await sleep(1500);
    await tp.shot('final-tip-desktop-live.png', { width: 1280, height: 900, full: true });
    await tp.shot('final-tip-mobile.png', { width: 390, height: 844, full: true, mobile: true });
    mk.state.live = false;
    await hook('livestream.status.updated', mk.payloads.live ? mk.payloads.live(false) : { broadcaster: { user_id: 4242, username: 'smokestreamer' }, is_live: false });
    await sleep(500);
    await tp.goto(`${base}/tip/smokestreamer`);
    await tp.waitFor(`!!document.querySelector('.player.offline') && !document.querySelector('iframe[src^="https://player.kick.com/"]')`, 8000, 'offline card').catch(async (e) => { console.log(await tp.eval(`[...document.querySelectorAll('.card,.chip')].map((c) => c.className + ':' + c.innerText.slice(0, 60).replace(/\\s+/g, ' ')).join(' | ')`)); throw e; });
    await tp.shot('final-tip-desktop-offline.png', { width: 1280, height: 900, full: true });
    const lg = page;
    await page.goto(`${base}/settings`);
    await page.eval(`document.querySelector('form[action="/logout"]').requestSubmit()`);
    await sleep(800);
    await lg.goto(`${base}/login`);
    await lg.waitFor(`!!document.querySelector('.btn-kick')`, 5000, 'Sign in with Kick button');
    await lg.shot('final-login.png', { width: 1280, height: 860 });
    await lg.shot('final-login-mobile.png', { width: 390, height: 844, mobile: true });

    step('fresh signup: Stripe tips in 3 steps (Settings > Payments) -> working card tip; then Connect with Stripe (mock Stripe)');
    {
      const fp = lg;
      await fp.goto(`${base}/signup`);
      await fp.submit('form[action="/signup"]', { username: 'freshtipper', email: 'fresh@example.com', password: 'another horse battery staple' });
      await fp.waitFor(`location.pathname === '/dashboard'`, 8000, 'dashboard after fresh sign-up');
      const fu = ctx.store.getUserByUsername('freshtipper');
      if (!await fp.eval(`!!document.querySelector('.setup-banner a[href="/settings#payments"]')`)) throw new Error('setup banner has no link to Settings > Payments');
      await fp.eval(`document.querySelector('.setup-banner a[href="/settings#payments"]').click()`);
      await fp.waitFor(`location.pathname === '/settings' && location.hash === '#payments' && document.readyState === 'complete'`, 8000, 'banner -> Settings > Payments');
      if (!await fp.eval(`/tips not enabled yet/.test(document.querySelector('#stripe .card-head').textContent) && !!document.querySelector('#stripe button.stripe-connect:not([disabled])')`)) throw new Error('Stripe card: expected "not enabled" pill + Connect button');
      await fp.eval(`document.querySelector('details.pay-manual').open = true`);
      // step 1: secret key (+ test); step 2: webhook URL + event; step 3: signing secret
      await fp.submit('form[action="/settings/stripe-checkout"]', { secret_key: mp.stripeKey }, 'button[value="save_key"]');
      const html1 = await fp.eval('document.documentElement.outerHTML');
      if (html1.includes(mp.stripeKey)) throw new Error('secret key echoed in the page');
      await fp.submit('form[action="/settings/stripe-checkout"]', {}, 'button[formaction="/settings/stripe/test"]');
      if (!await fp.eval(`/Stripe connection OK/.test(document.body.innerText)`)) throw new Error('Test Stripe connection did not report OK');
      const hookUrl = await fp.eval(`document.getElementById('webhook-url').value || document.getElementById('webhook-url').textContent`);
      const evName = await fp.eval(`document.getElementById('webhook-event').value || document.getElementById('webhook-event').textContent`);
      if (hookUrl !== `${base}/webhook/stripe/${fu.webhook_token}` || evName !== 'checkout.session.completed') throw new Error(`webhook step shows ${hookUrl} / ${evName}`);
      const whsec = 'whsec_smoke_fresh_' + Date.now();
      await fp.eval(`document.querySelector('details.pay-manual').open = true`);
      await fp.submit('form[action="/settings/stripe"]', { secret: whsec }, 'button[value="save"]');
      if (!await fp.eval(`/tips enabled/.test(document.querySelector('#stripe .card-head').textContent) && document.querySelectorAll('#stripe .pay-manual .pill.ok').length >= 2`)) throw new Error('pills not "saved" after the 3 steps');
      const cardShot = async (file, width, mobile) => {   // just the Stripe card
        await fp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: mobile ? 2 : 1, mobile }); await sleep(300);
        const r = await fp.eval(`(() => { const b = document.getElementById('stripe').getBoundingClientRect(); return { x: b.left + scrollX - 8, y: b.top + scrollY - 8, width: b.width + 16, height: b.height + 16 }; })()`);
        const shot = await fp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...r, scale: 1 } });
        fs.writeFileSync(path.join(OUT, file), Buffer.from(shot.data, 'base64')); console.log(`  screenshot ${path.join(OUT, file)}`);
      };
      await cardShot('payments-stripe-desktop.png', 1280, false);
      await cardShot('payments-stripe-mobile.png', 390, true);
      await fp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      // tip page on (Profile switch), overlay open
      await fp.goto(`${base}/settings/profile`);
      if (await fp.eval(`document.getElementById('tip-state-text').textContent`) !== 'Public') await fp.eval(`document.getElementById('tip-enabled').click()`);
      for (let i = 0; i < 30 && !ctx.store.getProfile(fu.id).tip_enabled; i++) await sleep(100);
      const fov = await open();
      await fov.goto(`${base}/overlay/${fu.overlay_token}`);
      await sleep(600);
      // a donor (plain HTTP client; the browser would leave for checkout.stripe.com) tips by card
      const donorTip = async (who) => {
        const g = await fetch(`${base}/tip/freshtipper`);
        const html = await g.text(); const cookie = (g.headers.getSetCookie ? g.headers.getSetCookie() : [g.headers.get('set-cookie')]).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
        if (!html.includes('value="stripe"')) throw new Error('tip page offers no card payment');
        const csrf = html.match(/name="_csrf" value="([^"]+)"/)[1];
        const r = await fetch(`${base}/tip/freshtipper/checkout`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: base },
          body: new URLSearchParams({ _csrf: csrf, provider: 'stripe', amount: '6', donor: who, message: 'card tip from smoke' }).toString() });
        if (r.status !== 303 || !/^https:\/\/checkout\.stripe\.com\//.test(r.headers.get('location'))) throw new Error(`checkout -> ${r.status} ${(await r.text()).slice(0, 200)}`);
        return mp.find((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').pop();
      };
      const evtFor = (call, id, extra = {}) => ({ id, type: 'checkout.session.completed', ...extra, data: { object: { id: 'cs_' + id, object: 'checkout.session', amount_total: Number(call.form['line_items[0][price_data][unit_amount]']),
        currency: 'usd', payment_status: 'paid', client_reference_id: call.form.client_reference_id, metadata: { pending_tip_id: call.form['metadata[pending_tip_id]'] } } } });
      const send = async (url, evt, secret) => { const body = JSON.stringify(evt); const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(body, secret) }, body }); if (r.status !== 200) throw new Error(`webhook ${url} -> ${r.status}`); };
      const c1 = await donorTip('Card Fan');
      if (c1.headers.authorization !== `Bearer ${mp.stripeKey}` || c1.headers['stripe-account']) throw new Error('own-key tip did not use the streamer key');
      await send(hookUrl, evtFor(c1, 'evt_smoke_own'), whsec);
      await fov.waitFor(`document.body.innerText.includes('Card Fan')`, 8000, 'card tip alert (own keys)');
      // Connect with Stripe: mock OAuth in the browser, then tips are direct charges routed by event.account
      await fp.goto(`${base}/settings#stripe`);
      await fp.eval(`document.querySelector('form[action="/settings/stripe/connect"]').requestSubmit()`);
      await fp.waitFor(`location.pathname === '/settings' && /Connected with Stripe/.test(document.body.innerText)`, 8000, 'connected after OAuth');
      const acct = ctx.stripeConnect.info(fu.id).account;
      await fp.eval(`document.getElementById('stripe').scrollIntoView()`);
      await fp.shot('payments-stripe-connected.png', { width: 1280, height: 900 });
      const c2 = await donorTip('Connect Fan');
      if (c2.headers['stripe-account'] !== acct || c2.headers.authorization !== `Bearer ${mp.platformKey}`) throw new Error('Connect tip was not a direct charge on the streamer account');
      const e2 = evtFor(c2, 'evt_smoke_connect', { account: acct });
      await send(`${base}/webhook/stripe-connect`, e2, CONNECT_WHSEC);
      await send(hookUrl, e2, whsec);   // same event also reaches the streamer's own endpoint: must not double count
      await fov.waitFor(`document.body.innerText.includes('Connect Fan')`, 8000, 'card tip alert (Connect)');
      await sleep(500);
      const n = ctx.store.db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND donor = 'Connect Fan'").get(fu.id).n;
      if (n !== 1) throw new Error(`Connect tip counted ${n} times`);
      fov.ws.close();
    }

    const errs = [page, ov, chatOv, vw, tp].flatMap((p) => p.logs);
    if (errs.length) console.log('page errors:\n  ' + errs.join('\n  '));
    console.log(`\nSMOKE OK: ${steps.length} steps passed`);
    if (errs.some((e) => e.startsWith('exception'))) process.exitCode = 1;
  } finally { await cleanup(); }
}

main().catch((e) => { console.error('\nSMOKE FAILED at step "' + steps[steps.length - 1] + '":', e.message); process.exit(1); });
