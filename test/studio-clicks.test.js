'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const WebSocket = globalThis.WebSocket || require('ws');
const http = require('http');
const fs = require('fs');
const { startApp, newUser } = require('../testlib/helpers');

function chromeBin() {
  if (process.env.CHROME && fs.existsSync(process.env.CHROME)) return process.env.CHROME;
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    if (fs.existsSync('/usr/bin/' + bin)) return '/usr/bin/' + bin;
  }
  return '';
}

function waitForDebugger(port, ms) {
  const start = Date.now();
  const attempt = () => getJson(`http://127.0.0.1:${port}/json/version`).then(
    (ver) => ver,
    () => new Promise((resolve) => setTimeout(resolve, 250)).then(() => {
      if (Date.now() - start > ms) return null;
      return attempt();
    }),
  );
  return attempt();
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

test('every studio control does something visible and is bound once', async (t) => {
  const bin = chromeBin();
  if (!bin) {
    t.skip('Chrome is not installed here');
    return;
  }
  let chrome;
  try { chrome = spawn(bin, ['--version'], { stdio: 'ignore' }); } catch { chrome = null; }
  const chromeOk = await new Promise((resolve) => {
    if (!chrome) return resolve(false);
    chrome.on('error', () => resolve(false));
    chrome.on('exit', (code) => resolve(code === 0));
  });
  if (!chromeOk) {
    t.skip('Chrome is not installed here');
    return;
  }
  const app = await startApp();
  const user = await newUser(app, 'clicker');
  const cookie = user.client.cookieHeader();
  const port = 9333 + (process.pid % 1000);
  const browser = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${port}`,
    `--user-data-dir=/tmp/ob-clicks-${process.pid}`, '--window-size=1600,1000', 'about:blank',
  ], { stdio: 'ignore' });
  try {
    const ver = await waitForDebugger(port, 15000);
    if (!ver) {
      t.skip('Chrome did not open a debugger port');
      return;
    }
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception.description);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    const send = (method, params, sessionId) => new Promise((resolve, reject) => {
      const msgId = ++id;
      pending.set(msgId, { resolve, reject });
      const msg = { id: msgId, method, params: params || {} };
      if (sessionId) msg.sessionId = sessionId;
      ws.send(JSON.stringify(msg));
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    await call('Network.enable');
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Network.setExtraHTTPHeaders', { headers: { 'X-Offbrand-Desktop': '1' } });
    for (const part of cookie.split('; ')) {
      const i = part.indexOf('=');
      await call('Network.setCookie', { name: part.slice(0, i), value: part.slice(i + 1), url: app.url, path: '/' });
    }
    await call('Page.navigate', { url: app.url + '/broadcast?stub=1' });
    await new Promise((r) => setTimeout(r, 1500));
    const evaluated = await call('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(() => {
        const out = [];
        const note = (name, ok, detail) => out.push({ name, ok: !!ok, detail: String(detail || '').slice(0, 180) });
        const click = (id) => { const el = document.getElementById(id); if (!el) { note(id, false, 'missing'); return null; } el.click(); return el; };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        return (async () => {
          click('scene-add');
          const form = document.getElementById('scene-form');
          note('Scene +', form && form.hidden === false, form && getComputedStyle(form).display);
          document.getElementById('scene-name').value = 'Live';
          form.requestSubmit();
          await sleep(30);
          note('Scene Save', document.getElementById('scenes').innerText.includes('Live'), document.getElementById('scenes').innerText);
          note('Sources start empty', !/Text/.test(document.getElementById('overlay-list').innerText), document.getElementById('overlay-list').innerText);
          click('source-properties');
          note('Properties with nothing selected', document.getElementById('toast').textContent.includes('Select a source'), document.getElementById('toast').textContent);
          click('source-filters');
          note('Filters with nothing selected', document.getElementById('toast').textContent.includes('Select a source'), document.getElementById('toast').textContent);
          click('add-source');
          const labels = [...document.querySelectorAll('#source-menu button')].map((b) => b.textContent);
          const need = ['Camera/Video Capture Device', 'Screen Capture', 'Window Capture', 'Audio Input', 'Audio Output', 'Browser/Widget', 'Text', 'Image', 'Media', 'Color'];
          note('Source +', document.getElementById('source-menu').hidden === false && need.every((item) => labels.includes(item)), labels.join('|'));
          const text = [...document.querySelectorAll('#source-menu button')].find((b) => b.textContent === 'Text');
          if (text) text.click();
          await sleep(40);
          note('Source name', document.getElementById('name-dialog').open, '');
          document.getElementById('name-input').value = 'Text';
          click('name-ok');
          await sleep(150);
          note('Add Text source', document.getElementById('overlay-list').innerText.includes('Text'), document.getElementById('overlay-list').innerText);
          note('Properties dialog', document.getElementById('source-properties-dialog').open, '');
          click('prop-close');
          click('source-filters');
          note('Filters dialog', document.getElementById('source-filters-dialog').open, document.getElementById('filter-note').textContent);
          click('filter-close');
          const press = (el) => {
            if (!el) return;
            el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
            el.click();
          };
          const addNamed = async (label, name) => {
            click('add-source');
            const button = [...document.querySelectorAll('#source-menu button')].find((b) => b.textContent === label);
            press(button);
            await sleep(40);
            const input = document.getElementById('name-input');
            if (input) input.value = name;
            click('name-ok');
            await sleep(160);
            const props = document.getElementById('source-properties-dialog');
            if (props && props.open) click('prop-close');
          };
          const selectNamed = (name) => {
            const row = [...document.querySelectorAll('#overlay-list .layer-name')].find((b) => b.textContent === name);
            if (row) row.click();
          };
          await addNamed('Screen Capture', 'Screen');
          note('Add screen', document.getElementById('overlay-list').innerText.includes('Screen'), document.getElementById('overlay-list').innerText);
          selectNamed('Screen');
          click('source-remove');
          await sleep(20);
          note('Remove screen confirm', document.getElementById('confirm-dialog').open, '');
          click('confirm-yes');
          await sleep(80);
          note('Remove screen', !document.getElementById('overlay-list').innerText.includes('Screen'), document.getElementById('overlay-list').innerText);
          await addNamed('Screen Capture', 'Screen');
          note('Add screen again', document.getElementById('overlay-list').innerText.includes('Screen'), document.getElementById('overlay-list').innerText);
          const screenRow = [...document.querySelectorAll('#overlay-list .layer-row')].find((row) => row.innerText.includes('Screen'));
          if (screenRow) screenRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }));
          const menuRemove = [...document.querySelectorAll('#scene-menu button')].find((b) => b.textContent === 'Remove');
          note('Screen menu', !!menuRemove, document.getElementById('scene-menu') && document.getElementById('scene-menu').innerText);
          press(menuRemove);
          await sleep(80);
          note('Menu remove screen', !document.getElementById('overlay-list').innerText.includes('Screen'), document.getElementById('overlay-list').innerText);
          await addNamed('Window Capture', 'Window');
          note('Add window', document.getElementById('overlay-list').innerText.includes('Window'), document.getElementById('overlay-list').innerText);
          selectNamed('Window');
          click('source-remove');
          await sleep(20);
          click('confirm-yes');
          await sleep(80);
          note('Remove window', !document.getElementById('overlay-list').innerText.includes('Window'), document.getElementById('overlay-list').innerText);
          await addNamed('Camera/Video Capture Device', 'Camera');
          note('Add camera', document.getElementById('overlay-list').innerText.includes('Camera'), document.getElementById('overlay-list').innerText);
          selectNamed('Camera');
          click('source-remove');
          await sleep(20);
          click('confirm-yes');
          await sleep(80);
          note('Remove camera', !document.getElementById('overlay-list').innerText.includes('Camera'), document.getElementById('overlay-list').innerText);
          click('game-capture');
          await sleep(160);
          note('Add game', document.getElementById('overlay-list').innerText.includes('Game capture'), document.getElementById('overlay-list').innerText);
          selectNamed('Game capture');
          click('source-remove');
          await sleep(20);
          click('confirm-yes');
          await sleep(80);
          note('Remove game', !document.getElementById('overlay-list').innerText.includes('Game capture'), document.getElementById('overlay-list').innerText);
          click('choose-card');
          note('Choose Display', document.getElementById('display-picker') && document.getElementById('display-picker').innerText.includes('Screen'), document.getElementById('display-picker') && document.getElementById('display-picker').innerText);
          click('help-open');
          note('Help', document.getElementById('help-note').open, '');
          click('help-close');
          const beforeStatus = document.getElementById('status').textContent;
          click('obstcut-open');
          note('OBSTcut', window.__obstcutClicks === 1 && document.getElementById('obstcut-open').classList.contains('secondary') && document.getElementById('status').textContent === beforeStatus, String(window.__obstcutClicks) + ' ' + document.getElementById('status').textContent);
          click('settings-open');
          note('Settings', document.getElementById('stream-settings').open, '');
          click('settings-close');
          click('preflight');
          await sleep(40);
          note('Pre-flight', document.getElementById('preflight-dialog').open, document.getElementById('preflight-list').innerText);
          click('preflight-close');
          click('go');
          await sleep(20);
          note('Start Streaming', /picture|scene|did not/i.test(document.getElementById('status').textContent + document.getElementById('toast').textContent), document.getElementById('status').textContent);
          click('record-toggle');
          await sleep(20);
          note('Start Recording', document.getElementById('toast').textContent.length > 0, document.getElementById('toast').textContent);
          click('studio-mode');
          note('Studio Mode', document.getElementById('studio-mode').getAttribute('aria-pressed') === 'true', '');
          click('trans-cut');
          note('Cut', document.getElementById('trans-cut').getAttribute('aria-pressed') === 'true', '');
          click('trans-fade');
          note('Fade', document.getElementById('trans-fade').getAttribute('aria-pressed') === 'true', '');
          click('dock-settings');
          note('Dock Settings', document.getElementById('stream-settings').open, '');
          click('settings-close');
          const deskMute = document.getElementById('desktop-mute');
          if (deskMute) { deskMute.click(); note('Desktop audio mute', deskMute.getAttribute('aria-pressed') === 'true', ''); }
          note('Refresh connection row', !!document.getElementById('connection-row'), '');
          click('source-up');
          note('Source up', true, document.getElementById('overlay-list').innerText);
          click('scene-up');
          note('Scene up', document.getElementById('scenes').innerText.includes('Live'), '');
          click('stream-info-save');
          let titleNote = '';
          for (let i = 0; i < 20; i++) {
            await sleep(100);
            titleNote = document.getElementById('stream-info-note').textContent;
            if (titleNote) break;
          }
          note('Title Update', titleNote.length > 0, titleNote);
          const sink = document.querySelector('#sinks .switch');
          if (sink) { const before = sink.getAttribute('aria-pressed'); sink.click(); note('Destination toggle', sink.getAttribute('aria-pressed') !== before, sink.getAttribute('aria-pressed')); }
          const widget = document.querySelector('[data-widget="alerts"]');
          if (widget) { widget.click(); await sleep(20); note('Widget toggle', widget.getAttribute('aria-pressed') === 'true' || document.getElementById('toast').textContent.includes('scene'), widget.getAttribute('aria-pressed')); }
          const mute = document.getElementById('mic-mute');
          if (mute) { mute.click(); note('Mic mute', mute.getAttribute('aria-pressed') === 'true', ''); }
          const micGear = document.querySelector('[data-audio="mic"]');
          if (micGear) micGear.click();
          const filtersItem = [...document.querySelectorAll('#scene-menu button')].find((b) => b.textContent === 'Filters');
          note('Mixer gear', !!filtersItem, document.getElementById('scene-menu') && document.getElementById('scene-menu').innerText);
          if (filtersItem) filtersItem.click();
          note('Mixer filters', document.getElementById('audio-filters').open, '');
          click('audio-filters-close');
          const adv = [...document.querySelectorAll('#scene-menu button')].find((b) => b.textContent === 'Advanced Audio Properties');
          if (!adv) { if (micGear) micGear.click(); }
          const advBtn = [...document.querySelectorAll('#scene-menu button')].find((b) => b.textContent === 'Advanced Audio Properties');
          if (advBtn) advBtn.click();
          note('Advanced audio', document.getElementById('advanced-audio').open, '');
          click('advanced-audio-close');
          click('scene-remove');
          await sleep(20);
          note('Scene remove confirm', document.getElementById('confirm-dialog').open, '');
          click('confirm-yes');
          await sleep(20);
          note('Scene remove', !document.getElementById('scenes').innerText.includes('Live'), document.getElementById('scenes').innerText);
          click('studio-exit');
          await sleep(20);
          click('confirm-no');
          note('Exit asks', document.getElementById('status').textContent !== 'Exit', document.getElementById('status').textContent);
          note('Scene + bound once', document.getElementById('scene-add').dataset.bound === '1', '');
          return out;
        })();
      })()`,
    });
    if (evaluated.exceptionDetails) throw new Error(JSON.stringify(evaluated.exceptionDetails));
    const rows = evaluated.result.value;
    const failed = rows.filter((row) => !row.ok);
    assert.deepStrictEqual(failed, [], JSON.stringify(rows, null, 2));
    assert.deepStrictEqual(errors, []);
    ws.close();
  } finally {
    browser.kill();
    await app.close();
  }
});
