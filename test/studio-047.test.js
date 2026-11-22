'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createDisplayPicker, decideDesktopOpen } = require('../desktop/broadcast/portal-session');
const { clampPopup } = require('../desktop/scene-edit');
const { presentFrame } = require('../desktop/preview-draw');

test('a screen is asked for once, then reused, and delete lets it be added again', async () => {
  const picker = createDisplayPicker();
  let calls = 0;
  const load = () => {
    calls += 1;
    return { id: 'screen:1:0', name: 'Screen' };
  };
  const first = await picker.request({ kind: 'screen', load });
  const second = await picker.request({ kind: 'screen', load });
  assert.equal(calls, 1);
  assert.equal(first.picker, true);
  assert.equal(second.picker, false);
  assert.equal(second.source.id, 'screen:1:0');
  let joined = 0;
  const slow = picker.request({
    kind: 'window',
    replace: true,
    load: () => new Promise((resolve) => setTimeout(() => resolve({ id: 'window:2' }), 20)),
  });
  const again = picker.request({ kind: 'window', load: () => { joined += 1; return { id: 'other' }; } });
  const [a, b] = await Promise.all([slow, again]);
  assert.equal(joined, 0);
  assert.equal(a.source.id, 'window:2');
  assert.equal(b.source.id, 'window:2');
  picker.forget('screen');
  assert.equal(picker.savedId('screen'), '');
  assert.equal(decideDesktopOpen({ kind: 'screen', token: 'screen:1:0' }).mode, 'restore');
  assert.equal(decideDesktopOpen({ kind: 'screen', pending: true }).mode, 'join');
  assert.equal(decideDesktopOpen({ kind: 'screen', replace: true, token: 'screen:1:0' }).mode, 'picker');
});

test('menus flip back inside the window', () => {
  const bottom = clampPopup(900, 700, 200, 180, { width: 1000, height: 760 });
  assert.ok(bottom.left + 200 <= 992);
  assert.ok(bottom.top + 180 <= 752);
  assert.ok(bottom.top >= 8);
  const edge = clampPopup(-40, -20, 100, 40, { width: 800, height: 600 });
  assert.ok(edge.left >= 8);
  assert.ok(edge.top >= 8);
});

test('preview frames stay on the same canvas and stay opaque', () => {
  let alpha = 0;
  const canvas = {
    _w: 0,
    _h: 0,
    get width() { return this._w; },
    set width(v) { this._w = v; },
    get height() { return this._h; },
    set height(v) { this._h = v; },
    getContext() {
      return {
        set globalAlpha(v) { alpha = v; },
        get globalAlpha() { return alpha; },
        globalCompositeOperation: '',
        drawImage() {},
        fillRect() {},
      };
    },
  };
  const first = presentFrame(canvas, 960, 540, () => {});
  const second = presentFrame(canvas, 960, 540, () => {});
  assert.equal(first.resize, true);
  assert.equal(second.resize, false);
  assert.equal(alpha, 1);
  assert.equal(canvas.width, 960);
});
