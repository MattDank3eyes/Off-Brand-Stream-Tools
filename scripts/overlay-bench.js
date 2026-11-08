'use strict';
// Reproducible overlay cost check (headless Chrome + this app). Not part of npm test.
// Measures main-thread work and Chrome CPU for the OBS browser pages. A headless VM is not the
// broadcaster's PC: compare scenarios on the same machine, and confirm in OBS Stats afterwards.
//
//   node scripts/overlay-bench.js
//   node scripts/overlay-bench.js --out /tmp/overlay-bench.json
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = globalThis.WebSocket || require('ws');
const { startApp, newUser, sleep } = require('../testlib/helpers');

const OUT = (() => { const i = process.argv.indexOf('--out'); return i >= 0 ? process.argv[i + 1] : ''; })();
const SAMPLE_MS = 4000;
const CLK = 100;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFElEQVQY02P8z8DwHwYGBgYGBgYGAACJAAE+q1QvAAAAAElFTkSuQmCC', 'base64');

function chromeTicks() {
  let ticks = 0, rss = 0, n = 0;
  let pids;
  try { pids = fs.readdirSync('/proc'); } catch { return { ticks: 0, rss: 0, n: 0 }; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let comm = '';
    try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8'); } catch { continue; }
    if (!/^chrome/i.test(comm.trim())) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { continue; }
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ut = Number(rest[11]), st = Number(rest[12]), rssPages = Number(rest[21]);
    if (!Number.isFinite(ut)) continue;
    ticks += ut + st; rss += (Number.isFinite(rssPages) ? rssPages : 0) * 4096; n++;
  }
  return { ticks, rss, n };
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0; let stopped = false; const waiters = new Map(); const events = [];
  const ready = new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (m.id && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); if (m.error) w.reject(new Error(m.error.message || JSON.stringify(m.error))); else w.resolve(m.result || {}); }
    else if (m.method) events.push(m);
  });
  async function send(method, params = {}, sessionId) {
    await ready;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      waiters.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async function until(method, ms = 10000) {
    const t0 = Date.now();
    for (;;) {
      if (stopped) throw new Error('stopped');
      const i = events.findIndex((e) => e.method === method);
      if (i >= 0) return events.splice(i, 1)[0];
      if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + method);
      await sleep(20);
    }
  }
  return { send, until, close() { stopped = true; try { ws.close(); } catch { /* ignore */ } } };
}

async function launchChrome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obst-bench-'));
  const port = 9300 + Math.floor(Math.random() * 500);
  const bin = process.env.CHROME || 'google-chrome';
  const proc = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--disable-extensions', '--no-first-run', '--disable-background-networking',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--force-device-scale-factor=1',
    '--window-size=1920,1080', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`,
    'about:blank',
  ], { stdio: 'ignore' });
  let ver;
  for (let i = 0; i < 40; i++) {
    try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(100); }
  }
  if (!ver) { proc.kill('SIGKILL'); throw new Error('Chrome DevTools did not come up'); }
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  const client = cdp(page.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Performance.enable');
  await client.send('Fetch.enable', { patterns: [{ urlPattern: 'https://files.kick.com/*', requestStage: 'Request' }] });
  // fulfill Kick emote images locally so the wall animates without the public CDN
  (async function fulfill() {
    for (;;) {
      let ev;
      try { ev = await client.until('Fetch.requestPaused', 600000); } catch { return; }
      const id = ev.params.requestId;
      try {
        await client.send('Fetch.fulfillRequest', { requestId: id, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: PNG.toString('base64') });
      } catch { /* request already gone */ }
    }
  })();
  await client.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__raf = 0;
    const __raf0 = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = function (cb) {
      return __raf0(function (t) { window.__raf++; return cb(t); });
    };
  ` });
  return {
    port, proc, client,
    async stop() { try { client.close(); } catch { /* ignore */ } proc.kill('SIGKILL'); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}

function metricMap(list) {
  const o = {};
  for (const m of list || []) o[m.name] = m.value;
  return o;
}

async function sample(client, during) {
  await client.send('Runtime.evaluate', { expression: 'window.__raf = 0', returnByValue: true });
  const m0 = metricMap((await client.send('Performance.getMetrics')).metrics);
  const c0 = chromeTicks();
  const t0 = Date.now();
  if (during) await during();
  else await sleep(SAMPLE_MS);
  const elapsed = (Date.now() - t0) / 1000;
  const m1 = metricMap((await client.send('Performance.getMetrics')).metrics);
  const c1 = chromeTicks();
  const evald = await client.send('Runtime.evaluate', { expression: `({ raf: window.__raf, nodes: document.getElementsByTagName('*').length, imgs: document.images.length })`, returnByValue: true });
  const dom = evald.result && evald.result.value || {};
  const pick = (name) => Math.round(((m1[name] || 0) - (m0[name] || 0)) * 1000) / 1000;
  return {
    seconds: Math.round(elapsed * 1000) / 1000,
    raf: dom.raf || 0,
    rafPerSec: Math.round((dom.raf || 0) / elapsed),
    nodes: dom.nodes || 0,
    imgs: dom.imgs || 0,
    layouts: pick('LayoutCount'),
    layoutMs: pick('LayoutDuration'),
    styleRecalcs: pick('RecalcStyleCount'),
    styleMs: pick('RecalcStyleDuration'),
    scriptMs: pick('ScriptDuration'),
    taskMs: pick('TaskDuration'),
    jsHeap: m1.JSHeapUsedSize || 0,
    chromeCpuPct: Math.round(((c1.ticks - c0.ticks) / CLK) / elapsed * 1000) / 10,
    chromeRss: c1.rss,
    chromeProcs: c1.n,
  };
}

async function open(client, url) {
  const fired = client.until('Page.loadEventFired', 15000);
  await client.send('Page.navigate', { url });
  await fired;
  await sleep(800);   // let sockets connect and the first paint settle
}

async function main() {
  const app = await startApp();
  const browser = await launchChrome();
  const report = { at: new Date().toISOString(), node: process.version, sampleMs: SAMPLE_MS, note: 'Headless Chrome on this VM. Absolute CPU is not the broadcaster PC. Compare before/after on the same command.', scenarios: {} };
  try {
    const U = await newUser(app, 'bench');
    const token = U.refresh().overlay_token;
    const uid = U.user.id;
    const base = app.url;

    await open(browser.client, `${base}/studio/${token}`);
    report.scenarios['studio-idle'] = await sample(browser.client);

    const since = Date.now() - 1000;
    app.store.updateProfile(uid, { goal: { active: 'g1', goals: [{ id: 'g1', kind: 'tips', title: 'Mic fund', target: 100, start: 0, since, style: 'glow', fill: '#8b5cf6', track: '#1b1f2a', text: '#ffffff', show: 'both', celebrate: true, on_tip: true }] } });
    app.store.db.prepare('INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, is_test) VALUES (?,?,?,?,?,?,?,?)').run(uid, since + 1, 'stripe', 'card', 'Ava', 40, 'USD', 0);
    await open(browser.client, `${base}/studio/${token}`);
    await sleep(3500);   // steady state: a one-shot highlight has finished; an infinite one is still running
    report.scenarios['studio-goal-shine'] = await sample(browser.client);

    await open(browser.client, `${base}/widget/emotes/${token}`);
    report.scenarios['emote-idle'] = await sample(browser.client);

    report.scenarios['emote-busy'] = await sample(browser.client, async () => {
      const t0 = Date.now();
      let n = 0;
      while (Date.now() - t0 < SAMPLE_MS) {
        app.ctx.chat.ingest(uid, { platform: 'kick', user: 'fan' + (n % 30), text: 'KEKW', fragments: [{ type: 'emote', name: 'KEKW', url: 'https://files.kick.com/emotes/bench/fullsize' }] });
        n++;
        await sleep(80);
      }
      report.emotesSent = n;
    });

    await open(browser.client, `${base}/widget/viewers/${token}?separate=1&layout=horizontal`);
    app.ctx.chat.setViewers(uid, 'kick', { count: 120, live: true });
    app.ctx.chat.setViewers(uid, 'twitch', { count: 80, live: true });
    app.ctx.chat.setViewers(uid, 'youtube', { count: 40, live: true });
    await sleep(300);
    let same = 0;
    report.scenarios['viewers-unchanged'] = await sample(browser.client, async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < SAMPLE_MS) {
        app.ctx.chat.setViewers(uid, 'kick', { count: 120, live: true });
        same++;
        await sleep(100);
      }
    });
    report.viewerSameCalls = same;

    let changed = 0;
    report.scenarios['viewers-changing'] = await sample(browser.client, async () => {
      const t0 = Date.now();
      let c = 120;
      while (Date.now() - t0 < SAMPLE_MS) {
        c += 1;
        app.ctx.chat.setViewers(uid, 'kick', { count: c, live: true });
        changed++;
        await sleep(100);
      }
    });
    report.viewerChangeCalls = changed;

    await open(browser.client, `${base}/chat/${token}`);
    let msgs = 0;
    report.scenarios['chat-flood'] = await sample(browser.client, async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < SAMPLE_MS) {
        for (let i = 0; i < 15; i++) {
          app.ctx.chat.ingest(uid, { platform: 'rumble', id: 'm' + msgs, user: 'viewer' + (msgs % 40), text: 'hello from the raid ' + msgs, fragments: [{ type: 'text', text: 'hello from the raid ' + msgs }] });
          msgs++;
        }
        await sleep(50);
      }
    });
    report.chatMessages = msgs;
  } finally {
    await browser.stop();
    await app.close();
  }
  const text = JSON.stringify(report, null, 2);
  if (OUT) fs.writeFileSync(OUT, text);
  console.log(text);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
