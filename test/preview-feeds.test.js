'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { watchDecision, failFeed } = require('../desktop/broadcast/preview-feeds');

test('a screen and a camera stay up together, and one failing does not take the other', () => {
  let active = {};
  const screen = watchDecision(active, { kind: 'screen', key: 'screen:picker' });
  assert.strictEqual(screen.action, 'start');
  assert.deepStrictEqual(screen.stop, []);
  active = screen.active;

  const camera = watchDecision(active, { kind: 'camera', key: 'camera|/dev/video0|720p30' });
  assert.strictEqual(camera.action, 'start');
  assert.deepStrictEqual(camera.stop, []);
  assert.strictEqual(camera.active.screen, 'screen:picker');
  assert.ok(camera.active.camera);
  active = camera.active;

  const again = watchDecision(active, { kind: 'screen', key: 'screen:picker' });
  assert.strictEqual(again.action, 'reuse');
  assert.deepStrictEqual(again.stop, []);
  assert.strictEqual(again.active.camera, camera.active.camera);

  const restarted = watchDecision(active, { kind: 'camera', key: 'camera|/dev/video0|1080p60', replace: true });
  assert.strictEqual(restarted.action, 'start');
  assert.deepStrictEqual(restarted.stop, ['camera']);
  assert.strictEqual(restarted.active.screen, 'screen:picker');

  const afterFail = failFeed(restarted.active, 'screen');
  assert.strictEqual(afterFail.screen, undefined);
  assert.ok(afterFail.camera);
});
