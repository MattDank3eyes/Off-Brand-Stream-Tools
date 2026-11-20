'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { createCustomOutputs, needsOwnEncode } = require('../desktop/broadcast/custom-outputs');
const { createKeyVault } = require('../desktop/broadcast/custom-keys');
const { createRelay } = require('../desktop/broadcast/relay');
const { startBroadcast } = require('../desktop/broadcast/pipeline');
const { parseRtmpTarget, startPassthrough } = require('../desktop/broadcast/rtmp');
const { profileFor } = require('../desktop/broadcast/platforms');

const report = { ffmpeg: true, softwareListed: true, hardware: [{ id: 'h264_nvenc', usable: false }] };

function codec() {
  return {
    encrypt(plain) { return Buffer.from('enc:' + String(plain)); },
    decrypt(buf) { return buf.toString().replace(/^enc:/, ''); },
  };
}

test('custom outputs keep stream keys out of the saved list and allow more than three', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-custom-'));
  try {
    const keys = createKeyVault(dir, codec());
    let saved = [];
    const store = createCustomOutputs({
      load: () => saved,
      save: (rows) => { saved = rows; },
      keys,
    });
    const names = ['Rumble main', 'Backup', 'Restream', 'Fourth'];
    const added = names.map((name, i) => store.add({
      name,
      serverUrl: `rtmp${i === 1 ? 's' : ''}://example.test/live`,
      streamKey: `secret-${name}`,
      bitrateCap: i === 1 ? 800 : '',
      enabled: i !== 3,
    }));
    const dumped = JSON.stringify(saved) + fs.readFileSync(keys.file, 'utf8');
    for (const name of names) assert.equal(dumped.includes(`secret-${name}`), false);
    assert.equal(store.key(added[0].id), 'secret-Rumble main');
    assert.equal(added[1].keyMask, 'Saved');
    assert.equal(added[1].separateEncode, false);
    assert.equal(needsOwnEncode(800, 2500), false);
    assert.equal(needsOwnEncode('', 2500), false);
    assert.equal(needsOwnEncode(6000, 2500), false);
    assert.equal(store.list(2500)[1].separateEncode, false);
    assert.equal(store.list(2500).length, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function listen(port, file) {
  return spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/local-key`, '-c', 'copy', file], { stdio: 'ignore' });
}

async function listenReady(port, file) {
  let last = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (last) { try { last.kill('SIGKILL'); } catch { /* gone */ } }
    last = listen(port, file);
    const up = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 1200);
      last.once('exit', () => { clearTimeout(timer); resolve(false); });
      setTimeout(() => { clearTimeout(timer); resolve(true); }, 700);
    });
    if (up && last.exitCode == null) return last;
  }
  throw new Error('listener did not stay up');
}

test('three custom outputs plus a platform stay live, then one custom stops', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-custom-live-'));
  const relay = await createRelay({ dir });
  let handle = null;
  const servers = [];
  const pushes = [];
  try {
    handle = await startBroadcast({
      relay, report, source: 'test', allowSoftware: true, muted: true,
      sinks: ['kick'], videoKbps: 800,
      encodeProfile: Object.assign(profileFor('kick', 800), { fps: 30, keyframeSec: 2 }),
    });
    const pid = handle.pid;
    for (let i = 0; i < 3; i++) {
      const port = await freePort();
      const file = path.join(dir, `custom-${i}.flv`);
      servers.push(await listenReady(port, file));
      const target = parseRtmpTarget(`rtmp://127.0.0.1:${port}/live`, 'local-key');
      let push = null;
      let connected = false;
      for (let attempt = 0; attempt < 4 && !connected; attempt++) {
        push = startPassthrough(target);
        try {
          await push.ready;
          connected = true;
        } catch (e) {
          await push.stop().catch(() => {});
          push = null;
          if (!/ECONNREFUSED/.test(String(e && e.message)) || attempt === 3) throw e;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      relay.addTap(push.stdin, { maxQueueBytes: 2 * 1024 * 1024 });
      pushes.push({ push, file });
    }
    const waitSize = async (file, min) => {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        if (fs.existsSync(file) && fs.statSync(file).size > min) return fs.statSync(file).size;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error('no bytes in ' + file);
    };
    for (const row of pushes) await waitSize(row.file, 400);
    const kick = relay.snapshot().sinks.find((s) => s.id === 'kick').path;
    const kickBefore = fs.statSync(kick).size;
    const keepBefore = await waitSize(pushes[1].file, 400);
    await pushes[0].push.stop();
    await waitSize(pushes[1].file, keepBefore);
    await waitSize(pushes[2].file, 400);
    assert.equal(handle.pid, pid);
    assert.ok(fs.statSync(kick).size > kickBefore);
  } finally {
    for (const row of pushes) { try { await row.push.stop(); } catch { /* closed */ } }
    for (const server of servers) { try { server.kill('SIGKILL'); } catch { /* closed */ } }
    if (handle) { try { await handle.stop(); } catch { /* closed */ } }
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
