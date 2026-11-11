'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { assertSha512, sha512Base64, mayCheck, mayApply, loopbackFeed, CHECK_EVERY_MS } = require('../desktop/update-policy');

test('sha512 matches the file and a mismatch is rejected', () => {
  const file = path.join(os.tmpdir(), `ob-sha-${process.pid}.bin`);
  const bytes = Buffer.from('off-brand-update-fixture');
  fs.writeFileSync(file, bytes);
  assert.strictEqual(assertSha512(file, sha512Base64(bytes)), sha512Base64(bytes));
  assert.throws(() => assertSha512(file, sha512Base64(Buffer.from('other'))), (err) => err.code === 'ERR_CHECKSUM_MISMATCH');
  fs.rmSync(file, { force: true });
});

test('a live send blocks the check and the restart', () => {
  assert.strictEqual(mayCheck({ live: true }), false);
  assert.strictEqual(mayCheck({ live: false }), true);
  assert.ok(CHECK_EVERY_MS >= 60 * 60 * 1000);
  const blocked = mayApply({ live: true, downloaded: true, explicit: true });
  assert.strictEqual(blocked.ok, false);
  assert.match(blocked.message, /live/);
  assert.match(blocked.message, /downloaded/i);
  const ready = mayApply({ live: false, downloaded: true, explicit: true });
  assert.strictEqual(ready.ok, true);
  assert.strictEqual(ready.action, 'restart');
  assert.strictEqual(loopbackFeed('http://127.0.0.1:9/updates'), 'http://127.0.0.1:9/updates');
  assert.strictEqual(loopbackFeed('https://offbrandstreamertools.stream/updates'), null);
});

function electronBinary() {
  try {
    const bin = require('electron');
    return typeof bin === 'string' && fs.existsSync(bin) ? bin : '';
  } catch {
    return '';
  }
}

function runFeed(flag) {
  const bin = electronBinary();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-upd-app-'));
  const script = path.join(__dirname, '../scripts/update-feed-check.js');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'update-fixture', version: '0.2.5', main: 'main.js' }));
  fs.writeFileSync(path.join(dir, 'main.js'), `require(${JSON.stringify(script)});\n`);
  const currentImage = path.join(dir, 'current.AppImage');
  fs.writeFileSync(currentImage, 'current');
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [dir, flag, '--no-sandbox'], {
      cwd: dir,
      detached: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', APPIMAGE: currentImage, DISPLAY: process.env.DISPLAY },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      reject(new Error('update feed timed out\n' + out + err));
    }, 40000);
    child.stdout.on('data', (b) => { out += b.toString(); });
    child.stderr.on('data', (b) => { err += b.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.split('\n').find((row) => row.startsWith('UPDATE_RESULT '));
      if (!line) reject(new Error(`no result (exit ${code})\n${out}\n${err}`));
      else resolve({ code, result: JSON.parse(line.slice('UPDATE_RESULT '.length)), err });
    });
  });
}

test('a loopback feed updates 0.2.5 to 0.2.6 and a bad sha512 is rejected', { skip: !process.env.DISPLAY || !electronBinary() }, async () => {
  const good = await runFeed('--good');
  assert.strictEqual(good.result.action, 'downloaded', good.result.message);
  assert.strictEqual(good.result.next, '0.2.6');
  assert.strictEqual(good.result.authorization, false);
  const mismatch = await runFeed('--bad');
  assert.strictEqual(mismatch.result.action, 'rejected');
  assert.match(mismatch.result.message, /sha512/);
  assert.strictEqual(mismatch.result.authorization, false);
});
