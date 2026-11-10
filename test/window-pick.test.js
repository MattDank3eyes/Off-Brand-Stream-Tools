'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CancelToken, withDeadline } = require('../desktop/broadcast/deadline');
const { captureCardChoices } = require('../desktop/broadcast/device-class');

test('a window pick that never returns times out while the event loop keeps running', async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 5);
  const started = Date.now();
  await assert.rejects(
    withDeadline(new Promise(() => {}), 40, 'window picker'),
    /window picker timed out/,
  );
  assert.ok(Date.now() - started < 400);
  await new Promise((resolve) => setTimeout(resolve, 25));
  clearInterval(timer);
  assert.ok(ticks >= 4, `event loop ticks while the pick was pending: ${ticks}`);
});

test('cancel settles a window pick without waiting for the portal', async () => {
  const cancel = new CancelToken();
  const pending = withDeadline(new Promise(() => {}), 5000, 'window picker', cancel);
  const started = Date.now();
  cancel.cancel();
  await assert.rejects(pending, /Cancelled/);
  assert.ok(Date.now() - started < 400);
});

test('a webcam is not a capture card, and a missing card is an empty choice', () => {
  const rows = [
    { path: '/dev/video0', role: 'camera', chip: 'C920', friendly: 'HD Pro Webcam C920', selectable: true },
    { path: '/dev/video2', role: 'video', friendly: 'USB Video', selectable: true },
    { path: '/dev/video9', role: 'capture-card', friendly: 'HD Pro Webcam C920', chip: 'C920', selectable: true },
  ];
  assert.deepEqual(captureCardChoices(rows).map((d) => d.path), []);
  const card = { path: '/dev/video6', role: 'capture-card', chip: 'MS2109', friendly: 'MiraBox Capture', selectable: true };
  assert.deepEqual(captureCardChoices(rows.concat(card)).map((d) => d.path), ['/dev/video6']);
});
