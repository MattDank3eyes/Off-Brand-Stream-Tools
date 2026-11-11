'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { layoutOf, WIDGETS, W, HGT } = require('../src/studio');
const { placeWidget, toggleWidget, parseWidgetCommand, syncWidgetLayout } = require('../desktop/broadcast/widgets');

const SAVED = {
  alerts: { on: true, x: 560, y: 760, w: 800, h: 320 },
  chat: { on: true, x: 40, y: 200, w: 420, h: 640 },
  media: { on: false, x: 100, y: 120, w: 640, h: 360 },
  goal: { on: true, x: 480, y: 900, w: 960, h: 140 },
  viewers: { on: true, x: 20, y: 20, w: 300, h: 80 },
  emotes: { on: false, x: 0, y: 0, w: 1920, h: 400 },
  top: { on: true, x: 1500, y: 80, w: 380, h: 280 },
  recent: { on: true, x: 80, y: 80, w: 360, h: 240 },
};

test('each widget is placed on the saved layout box, scaled to the scene', () => {
  const layout = { boxes: layoutOf({ boxes: SAVED }).boxes, canvas: { w: W, h: HGT } };
  const scene = { w: W, h: HGT };
  for (const id of Object.keys(WIDGETS)) {
    const place = placeWidget(id, layout, scene);
    assert.deepEqual(place, { x: SAVED[id].x, y: SAVED[id].y, w: SAVED[id].w, h: SAVED[id].h }, id);
  }
  const half = placeWidget('alerts', layout, { w: W / 2, h: HGT / 2 });
  assert.deepEqual(half, { x: 280, y: 380, w: 400, h: 160 });
  const anchored = placeWidget('alerts', {
    boxes: { alerts: { anchor: 'bottom-center', ox: 0, oy: 0, w: 800, h: 320 } },
    canvas: { w: 1920, h: 1080 },
  }, scene);
  assert.deepEqual(anchored, { x: 560, y: 760, w: 800, h: 320 });
});

test('the switch and the voice command use that same placement', () => {
  const layout = { boxes: SAVED, canvas: { w: 1920, h: 1080 } };
  const scene = { w: 1920, h: 1080 };
  const item = { id: 'goal', name: 'Tip goal', url: 'http://127.0.0.1/studio/t?only=goal', layout, scene };
  const on = toggleWidget([], item, true);
  assert.equal(on[0].x, 480);
  assert.equal(on[0].y, 900);
  assert.equal(on[0].w, 960);
  assert.equal(on[0].h, 140);
  const moved = { ...SAVED, goal: { on: true, x: 10, y: 20, w: 300, h: 80 } };
  const synced = syncWidgetLayout(on, { boxes: moved, canvas: { w: 1920, h: 1080 } }, scene);
  assert.deepEqual({ x: synced[0].x, y: synced[0].y, w: synced[0].w, h: synced[0].h }, { x: 10, y: 20, w: 300, h: 80 });
  const voice = parseWidgetCommand('turn on new mic fund');
  assert.deepEqual(voice, { id: 'goal', on: true });
  const again = toggleWidget([], { ...item, id: voice.id, name: 'New mic fund' }, voice.on);
  assert.equal(again[0].x, item.layout.boxes.goal.x);
  assert.deepEqual(parseWidgetCommand('turn off test donor tip'), { id: 'alerts', on: false });
  assert.deepEqual(parseWidgetCommand('turn on chat box'), { id: 'chat', on: true });
  assert.deepEqual(parseWidgetCommand('turn off media share'), { id: 'media', on: false });
  assert.deepEqual(parseWidgetCommand('turn on viewer count'), { id: 'viewers', on: true });
  assert.deepEqual(parseWidgetCommand('turn off emote wall'), { id: 'emotes', on: false });
  assert.deepEqual(parseWidgetCommand('turn on top tippers'), { id: 'top', on: true });
  assert.equal(parseWidgetCommand('turn on the lights'), null);
});
