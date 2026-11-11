'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createPortalFlight, createSettledGate, portalWaitMs, portalErrorCopy, portalLogLine, HANDSHAKE_MS, PICKER_MS } = require('../desktop/broadcast/portal-flight');

test('a second portal request joins the one already open, and cancel closes it', async () => {
  const flight = createPortalFlight();
  let closed = 0;
  const first = flight.run('screen', (token) => {
    token.close = () => { closed += 1; };
    return new Promise(() => {});
  });
  const second = flight.run('screen', () => { throw new Error('must not start'); });
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.promise, first.promise);
  assert.equal(flight.pending(), true);
  const done = assert.rejects(first.promise, /Cancelled/);
  flight.cancel();
  await done;
  assert.equal(closed, 1);
  assert.equal(flight.pending(), false);
  const again = flight.run('window', async () => 'ok');
  assert.equal(again.started, true);
  assert.equal(await again.promise, 'ok');
});

test('a screen list stays single-flight until the first request settles', async () => {
  const gate = createSettledGate();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const first = gate.run(() => held);
  const second = gate.run(() => 'nope');
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(gate.pending(), true);
  release('screens');
  assert.equal(await first.promise, 'screens');
  assert.equal(await second.promise, 'screens');
  assert.equal(gate.pending(), false);
  const third = gate.run(async () => 'next');
  assert.equal(third.started, true);
  assert.equal(await third.promise, 'next');
});

test('the picker wait is 60s and the handshake wait stays short', () => {
  assert.equal(portalWaitMs(false), HANDSHAKE_MS);
  assert.equal(HANDSHAKE_MS, 8000);
  assert.equal(portalWaitMs(true), PICKER_MS);
  assert.ok(PICKER_MS >= 60000);
  const copy = portalErrorCopy('screen list timed out');
  assert.equal(copy.hint, 'If no KDE picker appeared, restart the screen-sharing service');
  assert.equal(copy.retry, true);
  assert.match(copy.detail, /timed out/);
  assert.match(portalLogLine({ kind: 'screen', code: 2, pickerShown: false, state: 'error' }), /response 2 pickerShown=false/);
});
