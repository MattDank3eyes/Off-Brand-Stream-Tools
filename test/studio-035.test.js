'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { savedScenes, isStockCatalog, STOCK } = require('../desktop/broadcast/scene-list');
const { buildStreamUpdate } = require('../desktop/broadcast/stream-form');
const { parseHostedWidgets } = require('../desktop/broadcast/hosted-widgets');
const { saveOverlays, loadOverlays } = require('../desktop/broadcast/overlay-store');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('scenes start empty, including a saved copy of the old built-in list', () => {
  assert.deepStrictEqual(savedScenes(''), []);
  assert.deepStrictEqual(savedScenes('nope'), []);
  assert.equal(isStockCatalog(STOCK.map((scene) => ({ ...scene, source: scene.id }))), true);
  assert.deepStrictEqual(savedScenes(JSON.stringify(STOCK.map((scene) => ({ ...scene, source: scene.id })))), []);
  const mine = savedScenes(JSON.stringify([{ id: 's1', label: 'Chatting', source: 'screen' }]));
  assert.deepStrictEqual(mine, [{ id: 's1', label: 'Chatting', source: 'screen' }]);
});

test('a title update goes to Kick, Twitch, and YouTube, and names Rumble and X for the manual step', () => {
  const body = buildStreamUpdate({
    title: 'Tonight',
    game: 'Chess',
    picked: { twitch: { id: '743', name: 'Chess' } },
    connected: { kick: true, twitch: true, youtube: true, rumble: true, x: false },
  });
  assert.equal(body.title, 'Tonight');
  assert.deepStrictEqual(body.platforms, ['kick', 'twitch', 'youtube', 'rumble']);
  assert.deepStrictEqual(body.category.twitch, { id: '743', name: 'Chess' });
  assert.deepStrictEqual(body.game, { name: 'Chess' });
  assert.equal(body.category.kick, undefined);
});

test('website widget settings are read from the alerts page without keeping the page', () => {
  const token = 'a'.repeat(24);
  const boxes = { alerts: { on: true, x: 10, y: 20, w: 400, h: 200 }, chat: { on: false, x: 1, y: 2, w: 300, h: 400 } };
  const html = `<a href="/overlay/${token}">overlay</a><div data-layout="${JSON.stringify(boxes).replace(/"/g, '&quot;')}"></div>`;
  const parsed = parseHostedWidgets(html);
  assert.equal(parsed.token, token);
  assert.equal(parsed.boxes.alerts.on, true);
  assert.equal(parsed.boxes.chat.on, false);
  assert.equal(parseHostedWidgets('<p>none</p>').token, '');
});

test('a scene the user added keeps its sources', () => {
  const file = path.join(os.tmpdir(), `ob-scene-${process.pid}.json`);
  saveOverlays(file, {
    scenes: {
      smi3k: [{ id: 'alerts', kind: 'builtin', name: 'Alerts', url: 'http://127.0.0.1/overlay/tokentokentokentoken12', x: 12, y: 24, w: 400, h: 180 }],
      '../etc': [{ id: 'bad', kind: 'browser', name: 'nope', url: 'http://x' }],
    },
  });
  const loaded = loadOverlays(file);
  assert.equal(loaded.scenes.smi3k[0].name, 'Alerts');
  assert.equal(loaded.scenes.smi3k[0].x, 12);
  assert.equal(loaded.scenes['../etc'], undefined);
  assert.ok(Array.isArray(loaded.scenes.capture));
  fs.rmSync(file, { force: true });
});
