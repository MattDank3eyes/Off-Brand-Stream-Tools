#!/usr/bin/env node
'use strict';
// Click-through check of the dashboard against a running site (default: the live Railway app) in headless Chrome,
// at 390px (phone) and 1280px. Logs in with LIVE_USER / LIVE_PASSWORD (env; never printed). Reports console errors,
// CSP violations and every control that does not respond. Usage: LIVE_URL=... LIVE_USER=... LIVE_PASSWORD=... node scripts/live-check.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net');
const { spawn } = require('child_process'); const WebSocket = require('ws');
const src = fs.readFileSync(path.join(__dirname, 'smoke-e2e.js'), 'utf8');
const OUT = process.env.LIVE_OUT || '/workspace/live';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Page = new Function('fs', 'path', 'OUT', 'sleep', 'WebSocket', src.slice(src.indexOf('class Page'), src.indexOf('async function main')) + '\nreturn Page;')(fs, path, OUT, sleep, WebSocket);
const CHROME = process.env.CHROME_BIN || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
const BASE = (process.env.LIVE_URL || 'https://off-brand-stream-tools-production.up.railway.app').replace(/\/$/, '');
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function main() {
  const cport = await freePort(); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-'));
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${path.join(tmp, 'chrome')}`, '--no-first-run', '--disable-gpu', '--no-sandbox', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  const fails = [];
  try {
    let ver; for (let i = 0; i < 50; i++) { try { ver = await (await fetch(`http://127.0.0.1:${cport}/json/version`)).json(); break; } catch { await sleep(200); } }
    const bws = new WebSocket(ver.webSocketDebuggerUrl, { perMessageDeflate: false }); await new Promise((r) => bws.once('open', r));
    const browser = new Page(bws);
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const ws = new WebSocket(`ws://127.0.0.1:${cport}/devtools/page/${targetId}`, { perMessageDeflate: false }); await new Promise((r) => ws.once('open', r));
    const page = new Page(ws); await page.send('Page.enable'); await page.send('Runtime.enable'); await page.send('Log.enable');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__csp=[];document.addEventListener('securitypolicyviolation',(e)=>window.__csp.push(e.violatedDirective+' '+e.blockedURI+' '+(e.sourceFile||'')+':'+e.lineNumber));` });
    const check = async (name, fn) => { try { await fn(); console.log('  ok   ' + name); } catch (e) { fails.push(name + ': ' + e.message.split('\n')[0]); console.log('  FAIL ' + name + ': ' + e.message.split('\n')[0]); } };
    await page.goto(`${BASE}/login`);
    // fill the credentials via CDP arguments so they never appear in error messages or logs
    const { result } = await page.send('Runtime.evaluate', { expression: 'document.querySelector(\'form[action="/login"]\')' });
    await page.send('Runtime.callFunctionOn', { objectId: result.objectId, arguments: [{ value: process.env.LIVE_USER || '' }, { value: process.env.LIVE_PASSWORD || '' }],
      functionDeclaration: 'function (u, p) { this.identifier.value = u; this.password.value = p; this.requestSubmit(); }' });
    await sleep(500);
    await page.waitFor(`location.pathname === '/dashboard'`, 10000, 'dashboard after login');
    if (process.env.LIVE_STALE_REF) {
      // simulate a phone whose service worker cache still holds static files from an older deploy
      await page.goto(`${BASE}/dashboard`); await page.waitFor('navigator.serviceWorker && navigator.serviceWorker.controller !== null', 15000, 'service worker controls the page').catch(async () => { await page.goto(`${BASE}/dashboard`); await page.waitFor('!!navigator.serviceWorker.controller', 10000, 'sw control'); });
      const files = {}; for (const f of ['dashboard.js', 'dash-live.js', 'chat-common.js', 'nav.js', 'tts-controls.js', 'links.js', 'alert-core.js', 'style.css', 'pwa.js']) { try { files[f] = require('child_process').execFileSync('git', ['show', `${process.env.LIVE_STALE_REF}:public/static/${f}`], { encoding: 'utf8' }); } catch { /* not in that ref */ } }
      const n = await page.eval(`(async () => { const keys = await caches.keys(); const c = await caches.open(keys.find((k) => k.startsWith('obst-shell-'))); const files = ${JSON.stringify(files)}; for (const r of await c.keys()) { const f = new URL(r.url).pathname.replace('/static/', ''); if (files[f]) await c.put(r, new Response(files[f], { headers: { 'Content-Type': f.endsWith('.css') ? 'text/css' : 'text/javascript' } })); } for (const [f, t] of Object.entries(files)) await c.put('/static/' + f, new Response(t, { headers: { 'Content-Type': f.endsWith('.css') ? 'text/css' : 'text/javascript' } })); return keys.join(',') + ' <- ' + Object.keys(files).length; })()`);
      console.log('  seeded stale cache: ' + n);
    }
    for (const [w, h, mobile] of [[390, 844, true], [1280, 900, false]]) {
      console.log(`- ${w}px`);
      await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await page.goto(`${BASE}/dashboard`); await sleep(1500);
      const vis = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.offsetParent !== null && getComputedStyle(e).display !== 'none'; })()`;
      if (mobile) {
        await check('mobile tabs', async () => { for (const [tab, panel] of [['live', '.dash-live'], ['events', '.dash-events'], ['tools', '.dash-tools'], ['stats', '.dash-stats']]) { await page.eval(`document.querySelector('.dash-tabs [data-tab="${tab}"]').click()`); await page.waitFor(vis(panel), 2000, 'panel ' + panel); } });
        await check('menu dropdown', async () => { await page.eval(`document.querySelector('.menu-btn').click()`); await page.waitFor(`document.querySelector('.menu-btn').getAttribute('aria-expanded') === 'true'`, 2000, 'menu open'); await page.eval(`document.querySelector('.menu-btn').click()`); });
      }
      await check('period chip', async () => { await page.eval(`document.querySelector('[data-period="week"]').click()`); await page.waitFor(`location.search.includes('period=week')`, 5000, 'period nav'); await sleep(800); });
      await check('platform chip', async () => { await page.eval(`document.querySelector('[data-platform="kick"]').click()`); await page.waitFor(`location.search.includes('platform=kick')`, 5000, 'platform nav'); await sleep(800); });
      if (mobile) await page.eval(`document.querySelector('.dash-tabs [data-tab="live"]').click()`);
      await check('chat filter chips', async () => { await page.waitFor(`!!document.querySelector('#mc-bar .mc-ts')`, 4000, 'filter bar rendered'); const before = await page.eval(`document.querySelector('#mc-bar .mc-ts').getAttribute('aria-pressed')`); await page.eval(`document.querySelector('#mc-bar .mc-ts').click()`); await page.waitFor(`document.querySelector('#mc-bar .mc-ts').getAttribute('aria-pressed') !== ${JSON.stringify(before)}`, 2000, 'ts toggled'); await page.eval(`document.querySelector('#mc-bar .mc-ts').click()`); });
      if (mobile) await page.eval(`document.querySelector('.dash-tabs [data-tab="events"]').click()`);
      await check('TTS buttons', async () => { const t0 = await page.eval(`document.getElementById('tts-toggle').textContent`); await page.eval(`document.getElementById('tts-toggle').click()`); await page.waitFor(`document.getElementById('tts-toggle').textContent !== ${JSON.stringify(t0)}`, 4000, 'toggle'); await page.eval(`document.getElementById('tts-toggle').click()`); await page.waitFor(`document.getElementById('tts-toggle').textContent === ${JSON.stringify(t0)}`, 4000, 'toggle back'); });
      if (mobile) await page.eval(`document.querySelector('.dash-tabs [data-tab="tools"]').click()`);
      await check('test tip', async () => { await page.eval(`document.querySelector('button[form="test-tip"], #test-tip button[type=submit]').click()`); await page.waitFor(`/sent|queued|ok|overlay/i.test(document.getElementById('test-result').textContent)`, 5000, 'test-result'); });
      if (mobile) await page.eval(`document.querySelector('.dash-tabs [data-tab="events"]').click()`);
      await check('Replay', async () => { await page.waitFor(`!!document.querySelector('#events [data-replay], #events button')`, 5000, 'replay button'); await page.eval(`document.querySelector('#events [data-replay], #events button').click()`); await page.waitFor(`document.getElementById('replay-result').textContent.trim().length > 0`, 5000, 'replay-result'); });
      if (await page.eval(`!!document.querySelector('.setup-banner')`)) await check('setup banner dismiss', async () => { await page.eval(`document.querySelector('.setup-banner button').click()`); await page.waitFor(`document.readyState === 'complete' && !document.querySelector('.setup-banner')`, 6000, 'banner gone'); });
      for (const tab of mobile ? ['stats', 'live', 'events', 'tools'] : ['all']) {
        if (mobile) await page.eval(`document.querySelector('.dash-tabs [data-tab="${tab}"]').click()`);
        await sleep(300);
        const covered = await page.eval(fs.readFileSync(path.join(__dirname, 'hit-test.js'), 'utf8'));
        if (covered !== 'no covered controls') fails.push(`${w}px tab ${tab}: covered controls:\n    ` + covered.split('\n').join('\n    '));
      }
      const csp = await page.eval('JSON.stringify(window.__csp || [])');
      if (csp !== '[]') fails.push(`${w}px CSP: ${csp}`);
      await page.shot(`live-dashboard-${w}.png`, { width: w, height: h, mobile });
    }
    const logs = page.logs.filter((l) => !/favicon/.test(l));
    if (logs.length) { console.log('console/exceptions:\n  ' + logs.join('\n  ')); if (logs.some((l) => /exception|Content Security Policy|Refused/.test(l))) fails.push('console errors'); }
  } finally { try { chrome.kill('SIGKILL'); } catch { /* */ } }
  console.log(fails.length ? `\nLIVE CHECK FAILED (${fails.length}):\n  ${fails.join('\n  ')}` : '\nLIVE CHECK OK');
  process.exitCode = fails.length ? 1 : 0;
}
main().catch((e) => { console.error('live check crashed:', e.message); process.exit(1); });
