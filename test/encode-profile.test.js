'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildVideoOutput, audioEncodeArgs, resolved } = require('../desktop/broadcast/encode-profile');
const { PLATFORMS, profileFor, APP_MAX_KBPS } = require('../desktop/broadcast/platforms');
const { parseVideoKbps } = require('../desktop/broadcast/bitrate');
const { planFor } = require('../desktop/broadcast/encoders');
const { createReconnect, attachOutput } = require('../desktop/broadcast/reconnect');
const { mkvCopyArgs, remuxToMp4Args } = require('../desktop/broadcast/recording');
const { audioClockFilter, monotonicMs, clampOffset } = require('../desktop/broadcast/sync');

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : '';
}

test('the video encode is CBR with matching rate, maxrate, and buffer', () => {
  for (const id of ['libx264', 'h264_nvenc']) {
    const args = buildVideoOutput(id, profileFor('twitch'));
    assert.equal(flag(args, '-b:v'), '6000k');
    assert.equal(flag(args, '-maxrate'), '6000k');
    assert.equal(flag(args, '-bufsize'), '6000k');
    assert.equal(flag(args, '-bf'), '2');
    assert.ok(args.includes('yuv420p') || id === 'h264_vaapi');
    assert.equal(flag(args, '-g'), '120');
  }
  const nvenc = planFor('h264_nvenc', null, profileFor('youtube'));
  assert.equal(flag(nvenc.output, '-preset'), 'p6');
  assert.equal(flag(nvenc.output, '-tune'), 'hq');
  assert.ok(!nvenc.output.includes('p1'));
  const software = planFor('libx264');
  assert.equal(software.kind, 'software');
  assert.equal(flag(software.output, '-preset'), 'veryfast');
  assert.ok(!software.output.includes('ultrafast'));
});

test('X uses a 3 second keyframe and YouTube can exceed 8000 kbps', () => {
  const x = profileFor('x');
  assert.equal(x.keyframeSec, 3);
  assert.equal(resolved(x).gop, 90);
  assert.equal(parseVideoKbps(9000, 'x'), 9000);
  assert.throws(() => parseVideoKbps(13000, 'x'), /12000/);
  assert.equal(parseVideoKbps(12000, 'youtube'), 12000);
  assert.equal(parseVideoKbps(50000, 'youtube'), 50000);
  assert.throws(() => parseVideoKbps(9000, 'twitch'), /6000/);
  assert.throws(() => parseVideoKbps(9000, 'kick'), /8000/);
  assert.equal(APP_MAX_KBPS, 50000);
  const ids = PLATFORMS.map((row) => row.id);
  assert.deepEqual(ids, ['rumble', 'twitch', 'kick', 'x', 'youtube']);
});

test('audio is AAC at 48 kHz and 160 kbps, and each source can be delayed', () => {
  const audio = audioEncodeArgs();
  assert.equal(flag(audio, '-b:a'), '160k');
  assert.equal(flag(audio, '-ar'), '48000');
  assert.match(audioClockFilter(40), /adelay=40:all=1/);
  assert.match(audioClockFilter(-25), /atrim=start=0.025/);
  assert.match(audioClockFilter(0), /aresample=48000:async=1/);
  assert.equal(clampOffset(9000), 2000);
  assert.ok(monotonicMs() > 0);
});

test('a dropped output retries with backoff and does not stop capture', async () => {
  const machine = createReconnect({ delays: [20, 40, 80] });
  const capture = { stopped: false };
  let opens = 0;
  const output = attachOutput({
    start: async () => {
      opens += 1;
      let rejectDone;
      const done = new Promise((_, reject) => { rejectDone = reject; });
      return { done, stop() { capture.stopped = false; }, fail: () => rejectDone(new Error('dropped')) };
    },
    machine,
    isStopped: () => capture.stopped,
  });
  const first = output.connect();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(machine.state, 'live');
  assert.equal(opens, 1);
  assert.equal(capture.stopped, false);
  await first;
  output.stop();
  assert.equal(machine.state, 'stopped');
  assert.equal(machine.markDropped(), null);
});

test('reconnect counts a drop and waits, while a stop cancels the next try', async () => {
  const machine = createReconnect({ delays: [15, 30] });
  machine.markConnecting();
  machine.markLive();
  assert.equal(machine.markDropped(), 15);
  assert.equal(machine.state, 'reconnecting');
  assert.equal(machine.reconnects, 1);
  machine.markLive();
  assert.equal(machine.markDropped(), 15);
  machine.stop();
  assert.equal(machine.markDropped(), null);
  const mkv = mkvCopyArgs('/tmp/clip.mkv').join(' ');
  assert.match(mkv, /-c copy/);
  assert.match(mkv, /matroska/);
  assert.doesNotMatch(mkv, /-c:v/);
  assert.match(remuxToMp4Args('/tmp/clip.mkv', '/tmp/clip.mp4').join(' '), /-f mp4/);
});
