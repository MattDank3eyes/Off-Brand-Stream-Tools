'use strict';
// One output can stop while the encode keeps feeding the others.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { createRelay } = require('../desktop/broadcast/relay');

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test('stopping one output mid-stream keeps the others sending', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-out-'));
  const relay = await createRelay({ dir });
  let sock = null;
  try {
    const armed = relay.arm({ sinks: ['kick', 'rumble', 'twitch'] });
    sock = net.connect({ host: '127.0.0.1', port: relay.mediaPort });
    await armed.live;
    const chunk = Buffer.alloc(8192, 0x47);
    for (let i = 0; i < 8; i++) sock.write(chunk);
    await wait(50);
    const file = (id) => path.join(armed.sessionDir, id + '.ts');
    const size = (id) => fs.statSync(file(id)).size;
    assert.ok(size('kick') > 0 && size('rumble') > 0 && size('twitch') > 0);
    const held = size('rumble');
    assert.equal(relay.holdSink('rumble'), true);
    const kickAtStop = size('kick');
    const twitchAtStop = size('twitch');
    for (let i = 0; i < 8; i++) sock.write(chunk);
    await wait(50);
    assert.equal(size('rumble'), held, 'the stopped output does not receive more bytes');
    assert.ok(size('kick') > kickAtStop, 'Kick keeps the same encode');
    assert.ok(size('twitch') > twitchAtStop, 'Twitch keeps the same encode');
    assert.equal(relay.resumeSink('rumble'), true);
    for (let i = 0; i < 4; i++) sock.write(chunk);
    await wait(50);
    assert.ok(size('rumble') > held, 'starting that output again does not restart the others');
    assert.equal(sock.destroyed, false);
  } finally {
    sock.destroy();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
