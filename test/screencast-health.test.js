'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  createBlackDetector, createRecovery, pipewireLog, forceShmDefault, chromiumScreenSwitches, readForceShm, LOST_BADGE,
} = require('../desktop/broadcast/screencast-health');

test('a healthy screen that falls under 5 percent is lost, and a PipeWire error is lost immediately', () => {
  const detector = createBlackDetector();
  assert.equal(detector.sample({ at: 0, nonBlackPercent: 80.7 }).lost, false);
  assert.equal(detector.sample({ at: 5000, nonBlackPercent: 12 }).lost, false);
  const pending = detector.sample({ at: 10000, nonBlackPercent: 4.7 });
  assert.equal(pending.lost, false);
  assert.equal(pending.pending, true);
  const lost = detector.sample({ at: 13000, nonBlackPercent: 4.1 });
  assert.equal(lost.lost, true);
  assert.equal(lost.reason, 'empty');
  const again = createBlackDetector();
  again.sample({ at: 0, nonBlackPercent: 40 });
  const pipe = again.sample({ at: 1000, nonBlackPercent: 40, pipewireState: 'error' });
  assert.equal(pipe.lost, true);
  assert.equal(pipe.reason, 'pipewire');
});

test('recovery reconnects once onto shared memory and does not start a second reconnect', () => {
  const recovery = createRecovery({ forceShm: false });
  const first = recovery.observe({ lost: true, reason: 'empty' });
  assert.equal(first.action, 'reconnect');
  assert.equal(first.state, 'reconnecting');
  assert.equal(first.buffer, 'memfd');
  assert.equal(first.restore, true);
  assert.equal(first.badge, LOST_BADGE);
  const second = recovery.observe({ lost: true, reason: 'empty' });
  assert.equal(second.action, 'wait');
  assert.equal(recovery.attempts, 1);
  const back = recovery.observe({ lost: false });
  assert.equal(back.action, 'live');
  assert.equal(back.state, 'restored');
  const againLost = recovery.observe({ lost: true, reason: 'empty' });
  assert.equal(againLost.action, 'wait');
  recovery.reset();
  assert.equal(recovery.observe({ lost: true, reason: 'empty' }).action, 'reconnect');
  assert.match(pipewireLog({ from: 'streaming', to: 'error', buffer: 'dmabuf', modifier: 'NVIDIA' }), /streaming -> error buffer=dmabuf modifier=NVIDIA/);
});

test('DMA-BUF stays on unless shared memory was saved, and a saved choice still disables it', () => {
  assert.equal(forceShmDefault({ nvidia: true }), false);
  assert.equal(forceShmDefault({ nvidia: false }), false);
  assert.equal(forceShmDefault({ nvidia: true, saved: true }), true);
  assert.equal(readForceShm('{"forceShm":true}', true), true);
  assert.equal(readForceShm('', true), false);
  const switches = chromiumScreenSwitches({ forceShm: true });
  assert.deepEqual(switches.disable, ['WebRTCPipeWireCapturerDmaBuf']);
  assert.deepEqual(chromiumScreenSwitches({ forceShm: false }).disable, []);
});
