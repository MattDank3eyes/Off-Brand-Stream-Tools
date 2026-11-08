'use strict';
// Overlay cost guards: no idle animation loop, no repeated viewer pushes, chat lines and their timers stay bounded.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { startApp, newUser, sleep, waitFor } = require('../testlib/helpers');
const { chatSocket } = require('../testlib/chat-helpers');

const rootDir = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');

function dom() {
  function node(tag) {
    const n = {
      tagName: String(tag).toUpperCase(), nodeType: 1, className: '', children: [], parent: null,
      style: {}, dataset: {}, id: '', src: '', alt: '', title: '',
    };
    n.style.setProperty = (k, v) => { n.style[k] = v; };
    n.classList = {
      add(c) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); s.add(c); n.className = [...s].join(' '); },
      remove(c) { n.className = n.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      contains(c) { return n.className.split(/\s+/).includes(c); },
    };
    n.append = (...kids) => {
      for (const k of kids) {
        if (k == null || k === false) continue;
        if (k.tagName === 'FRAGMENT') { const moved = k.children.splice(0); n.append(...moved); continue; }
        if (typeof k === 'string') { n.children.push({ nodeType: 3, textContent: k }); continue; }
        k.parent = n; n.children.push(k);
      }
    };
    Object.defineProperty(n, 'textContent', {
      get() { return n.children.length ? n.children.map((c) => c.textContent || '').join('') : (n._text || ''); },
      set(v) { n._text = String(v); n.children = []; },
    });
    Object.defineProperty(n, 'firstElementChild', { get() { return n.children.find((c) => c.nodeType === 1) || null; } });
    Object.defineProperty(n, 'isConnected', { get() { let p = n; while (p) { if (p === doc) return true; p = p.parent; } return false; } });
    n.remove = () => { if (n.parent) { n.parent.children = n.parent.children.filter((c) => c !== n); n.parent = null; } };
    n.prepend = (k) => { k.parent = n; n.children.unshift(k); };
    n.setAttribute = () => {};
    n.addEventListener = () => {};
    n.replaceChildren = (...kids) => { n.children = []; if (kids.length) n.append(...kids); };
    n.querySelectorAll = (sel) => {
      const out = [];
      const cls = sel.startsWith('.') ? sel.slice(1) : '';
      (function walk(e) { if (cls && String(e.className || '').split(/\s+/).includes(cls)) out.push(e); for (const c of e.children || []) if (c.nodeType === 1) walk(c); })(n);
      return out;
    };
    n.querySelector = (sel) => {
      if (sel === ':scope > .gb') return n.children.find((c) => c.nodeType === 1 && String(c.className).split(/\s+/).includes('gb')) || null;
      const idm = /\[data-id="([^"]+)"\]/.exec(sel);
      if (idm) {
        const walk = (e) => {
          if (e.dataset && String(e.dataset.id) === idm[1]) return e;
          for (const c of e.children || []) if (c.nodeType === 1) { const f = walk(c); if (f) return f; }
          return null;
        };
        return walk(n);
      }
      if (sel.startsWith('.')) return n.querySelectorAll(sel)[0] || null;
      return null;
    };
    Object.defineProperty(n, 'offsetWidth', { get() { return 120; } });
    Object.defineProperty(n, 'scrollWidth', { get() { return 100; } });
    Object.defineProperty(n, 'scrollHeight', { get() { return 40; } });
    return n;
  }
  const doc = node('document');
  doc.documentElement = node('html');
  doc.body = node('body');
  doc.hidden = false;
  const root = node('div'); root.id = 'root'; root.parent = doc;
  const debug = node('div'); debug.id = 'debug';
  doc.getElementById = (id) => (id === 'root' ? root : id === 'debug' ? debug : null);
  doc.createElement = (t) => node(t);
  doc.createTextNode = (t) => ({ nodeType: 3, textContent: String(t) });
  doc.createDocumentFragment = () => { const f = node('fragment'); f.tagName = 'FRAGMENT'; return f; };
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);
  return { doc, root };
}

function context(extra = {}) {
  const { doc, root } = dom();
  const rafs = [];
  const timers = [];
  const sandbox = {
    window: null, document: doc, location: { search: '', pathname: '/chat/' + 'a'.repeat(24), protocol: 'http:', host: '127.0.0.1' },
    requestAnimationFrame(fn) { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame(id) { if (id) rafs[id - 1] = null; },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
    setInterval() { return 0; }, clearInterval() {},
    performance: { now: () => sandbox._now },
    console, Math, Number, String, Date, JSON, parseInt, parseFloat, isNaN, Object, Array, Set, Map, RegExp, encodeURIComponent, decodeURIComponent,
    addEventListener() {}, removeEventListener() {},
    URLSearchParams, URL, Intl, CSS: { escape: (s) => String(s) },
    _now: 1000,
    ...extra,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.innerWidth = 1920; sandbox.innerHeight = 1080;
  sandbox.window.innerWidth = 1920; sandbox.window.innerHeight = 1080;
  vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(read(rel), sandbox, { filename: rel });
  return { sandbox, doc, root, rafs, timers, load, liveTimers: () => timers.filter(Boolean).length };
}

test('goal highlight runs once per amount change, not forever', () => {
  const css = read('public/static/goal-bar.css');
  assert.match(css, /\.gb-shine \.gb-fill::after \{ animation:gb-shine 2\.8s linear 1; \}/);
  assert.match(css, /contain:\s*paint/);
  assert.doesNotMatch(css, /animation:\s*gb-shine[^;]*infinite/);
  const { sandbox, doc, load } = context();
  load('public/static/goal-bar.js');
  const host = doc.createElement('div');
  const goal = { title: 'Mic', target: 100, current: 40, currency: 'USD', pct: 40, since: 5, style: 'glow', fill: '#8b5cf6', track: '#1b1f2a', text: '#ffffff', show: 'both' };
  sandbox.ObstGoal.render(host, goal);
  const bar = host.querySelector('.gb');
  assert.ok(bar.classList.contains('gb-shine'), 'first paint sweeps once');
  assert.match(bar.querySelector('.gb-num').textContent, /40/);
  sandbox.ObstGoal.render(host, goal);
  assert.strictEqual(bar.className.match(/gb-shine/g).length, 1, 'same amount does not stack the class');
  sandbox.ObstGoal.render(host, { ...goal, current: 55, pct: 55 });
  assert.ok(bar.classList.contains('gb-shine'));
  assert.match(bar.querySelector('.gb-num').textContent, /55/);
});

test('emote wall does not animate until an emote exists, and a failed image does not stick', () => {
  const { sandbox, root, rafs, load } = context();
  sandbox.location.pathname = '/widget/emotes/' + 'b'.repeat(24);
  let handler;
  load('public/static/chat-common.js');
  sandbox.ChatCommon.connect = (_p, h) => { handler = h; return { send() {}, state: () => 1, close() {} }; };
  load('public/static/chat-emotes.js');
  assert.strictEqual(rafs.filter(Boolean).length, 0, 'idle wall schedules no frames');
  handler.onMessage({ type: 'emotes', items: [{ name: 'KEKW', url: 'https://files.kick.com/emotes/1/fullsize' }] });
  assert.strictEqual(root.children.length, 1);
  assert.strictEqual(rafs.filter(Boolean).length, 1);
  const img = root.children[0];
  img.onerror();
  assert.strictEqual(root.children.length, 0, 'broken emote is removed');
  rafs[0](sandbox._now + 16);
  assert.strictEqual(rafs.filter(Boolean).length, 1, 'no further frame once nothing is on screen');
});

test('emote wall stops its frame loop when the last emote expires', () => {
  const { sandbox, root, rafs, load } = context();
  sandbox.location.search = '?duration=2';
  sandbox.location.pathname = '/widget/emotes/' + 'c'.repeat(24);
  let handler;
  load('public/static/chat-common.js');
  sandbox.ChatCommon.connect = (_p, h) => { handler = h; return { send() {}, state: () => 1, close() {} }; };
  load('public/static/chat-emotes.js');
  handler.onMessage({ type: 'emotes', items: [{ name: 'KEKW', url: 'https://files.kick.com/emotes/1/fullsize' }] });
  const start = rafs.filter(Boolean).length;
  assert.strictEqual(start, 1);
  rafs[0](sandbox._now + 3000);
  assert.strictEqual(root.children.length, 0);
  assert.strictEqual(rafs.filter(Boolean).length, 1, 'expired emote does not schedule another frame');
});

test('chat overlay keeps at most maxLines nodes and one fade timer each', () => {
  const box = context();
  let handler;
  box.load('public/static/chat-common.js');
  box.sandbox.ChatCommon.connect = (_p, h) => { handler = h; return { send() {}, state: () => 1, close() {} }; };
  box.load('public/static/chat-overlay.js');
  for (let i = 0; i < 40; i++) handler.onMessage({ type: 'msg', msg: { id: 'm' + i, platform: 'kick', user: 'a' + i, text: 'hello ' + i, fragments: [{ type: 'text', text: 'hello ' + i }], kind: 'chat', ts: 1 } });
  assert.strictEqual(box.rafs.filter(Boolean).length, 1, 'a burst is one paint');
  box.rafs[0](0);
  assert.strictEqual(box.root.children.length, 12, 'default max lines');
  assert.strictEqual(box.liveTimers(), 12, 'removed lines do not keep fade timers');
  handler.onMessage({ type: 'delete', id: 'm39' });
  assert.strictEqual(box.root.children.length, 11);
  assert.strictEqual(box.liveTimers(), 11);
});

test('viewer widget updates the count in place and keeps platform order and logos', () => {
  const { sandbox, root, load } = context();
  sandbox.location.search = '?separate=1';
  sandbox.location.pathname = '/widget/viewers/' + 'd'.repeat(24);
  let handler;
  load('public/static/chat-common.js');
  sandbox.ChatCommon.connect = (_p, h) => { handler = h; return { send() {}, state: () => 1, close() {} }; };
  load('public/static/chat-viewers.js');
  handler.onMessage({ type: 'viewers', total: 0, platforms: {
    youtube: { count: 3, live: true }, kick: { count: 9, live: true }, twitch: { count: 4, live: true },
  } });
  const order = [...root.querySelectorAll('.vw-item')].map((n) => n.dataset.platform);
  assert.deepStrictEqual(order, ['kick', 'twitch', 'youtube']);
  const imgs = root.querySelectorAll('.vw-brand');
  assert.deepStrictEqual(imgs.map((i) => i.src), ['/static/brand-kick.svg', '/static/brand-twitch.svg', '/static/brand-youtube.svg']);
  handler.onMessage({ type: 'viewers', total: 0, platforms: {
    youtube: { count: 3, live: true }, kick: { count: 15, live: true }, twitch: { count: 4, live: true },
  } });
  assert.strictEqual(root.querySelectorAll('.vw-brand')[0], imgs[0], 'logo element is not recreated');
  assert.strictEqual(root.querySelectorAll('.vw-num')[0].textContent, '15');
  assert.strictEqual(root.querySelectorAll('.vw-num')[1].textContent, '4');
});

test('viewer fit remeasures when the row shape changes and the text does not', () => {
  const { sandbox, root, load } = context();
  sandbox.location.search = '?fit=1';
  sandbox.location.pathname = '/widget/viewers/' + 'e'.repeat(24);
  let fonts = 0;
  const orig = sandbox.document.documentElement.style.setProperty;
  sandbox.document.documentElement.style.setProperty = (k, v) => { if (k === '--chat-font') fonts++; return orig.call(sandbox.document.documentElement.style, k, v); };
  let handler;
  load('public/static/chat-common.js');
  sandbox.ChatCommon.connect = (_p, h) => { handler = h; return { send() {}, state: () => 1, close() {} }; };
  load('public/static/chat-viewers.js');
  const msg = { type: 'viewers', total: 10, platforms: { kick: { count: 10, live: true } } };
  handler.onMessage(msg);
  const afterFirst = fonts;
  assert.ok(afterFirst > 0, 'fit measures the first row');
  handler.onMessage(msg);
  assert.strictEqual(fonts, afterFirst, 'same shape and text does not measure again');
  handler.onMessage({ type: 'config', settings: { viewerWidget: { separate: false, layout: 'vertical', showTotal: false, logos: { youtube: 'youtube' } } } });
  assert.ok(fonts > afterFirst, 'a layout change measures again even when the count text is unchanged');
  assert.strictEqual(root.firstElementChild.className, 'vw vw-vertical');
});

test('unchanged viewer polls are not pushed to overlay sockets', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'vperf');
    const sock = await chatSocket(app, A.refresh().overlay_token, { role: 'viewers' });
    await waitFor(() => sock.of('viewers').length >= 1, 2000, 'initial viewers');
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 10, live: true });
    await waitFor(() => sock.of('viewers').some((m) => m.platforms.kick && m.platforms.kick.count === 10), 2000, 'first count');
    const n = sock.of('viewers').length;
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 10, live: true });
    app.ctx.chat.setViewers(A.user.id, 'twitch', { count: 0, live: false });
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 10, live: true, updatedAt: Date.now() });
    await sleep(100);
    assert.ok(sock.of('viewers').length >= n, 'a real change still arrives');
    const after = sock.of('viewers').length;
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 10, live: true });
    await sleep(80);
    assert.strictEqual(sock.of('viewers').length, after, 'same count is not sent again');
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 11, live: true });
    await waitFor(() => sock.of('viewers').at(-1).platforms.kick.count === 11, 2000, 'next count');
    const n3 = sock.of('viewers').length;
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 11, live: true, title: 'Raid: finals', url: 'https://kick.com/a' });
    await waitFor(() => sock.of('viewers').at(-1).platforms.kick.title === 'Raid: finals', 2000, 'title with a colon');
    app.ctx.chat.setViewers(A.user.id, 'kick', { count: 11, live: true, title: 'Raid: finals', url: 'https://kick.com/a' });
    await sleep(80);
    assert.strictEqual(sock.of('viewers').length, n3 + 1, 'same title is not sent twice');
    const page = await fetch(`${app.url}/studio/${A.refresh().overlay_token}`);
    assert.match(await page.text(), /\/static\/studio\.js\?v=[A-Za-z0-9._-]+/);
    const ov = await fetch(`${app.url}/overlay/${A.refresh().overlay_token}`);
    assert.match(await ov.text(), /\/static\/overlay\.js\?v=[A-Za-z0-9._-]+/);
    assert.match(read('public/static/studio.css'), /#z-chat \{ contain:\s*paint/);
  } finally { await app.close(); }
});
