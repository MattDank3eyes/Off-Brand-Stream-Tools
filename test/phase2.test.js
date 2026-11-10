'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { compositeKind, previewScaleChain, scaleChain } = require('../desktop/broadcast/gpu-composite');
const { parseFrames, gameCapturePlan } = require('../desktop/broadcast/game-hook');
const { createStudioBus } = require('../desktop/broadcast/studio-bus');
const { voiceChain } = require('../desktop/broadcast/audio-filters');
const { encodeForOutputs, buildVideoOutput, audioEncodeArgs } = require('../desktop/broadcast/encode-profile');
const { profileFor } = require('../desktop/broadcast/platforms');

test('NVENC scales on CUDA and everything else stays on the CPU', () => {
  const cuda = new Set(['scale_cuda', 'hwupload_cuda', 'scale_vaapi']);
  assert.equal(compositeKind('h264_nvenc', cuda), 'cuda');
  assert.equal(compositeKind('h264_vaapi', cuda), 'vaapi');
  assert.equal(compositeKind('libx264', cuda), 'cpu');
  assert.equal(previewScaleChain('cpu'), 'scale=960:540,fps=30');
  assert.match(scaleChain(1920, 1080, 'cuda'), /scale_cuda=1920:1080/);
  assert.match(previewScaleChain('cuda'), /hwupload_cuda,scale_cuda=960:540/);
});

test('a game hook frame is parsed, and a quiet hook falls back', () => {
  const header = Buffer.alloc(28);
  header.write('OBGC', 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(2, 8);
  header.writeUInt32LE(8, 12);
  header.writeUInt32LE(1, 16);
  header.writeBigUInt64LE(42n, 20);
  const pixels = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const parsed = parseFrames(Buffer.concat([Buffer.from('junk'), header, pixels]));
  assert.equal(parsed.frames.length, 1);
  assert.equal(parsed.frames[0].width, 2);
  assert.equal(parsed.frames[0].timestamp, 42);
  assert.equal(parsed.frames[0].pixels.length, 16);
  assert.equal(gameCapturePlan({ hookFrames: 3, portal: true }).mode, 'hook');
  assert.equal(gameCapturePlan({ hookFrames: 0, portal: true }).mode, 'portal');
  assert.equal(gameCapturePlan({ hookFrames: 0, portal: false }).mode, 'screen-crop');
});

test('studio mode edits preview until Take copies it onto program', () => {
  const studio = createStudioBus('live');
  studio.setStudio(true);
  studio.edit('window');
  assert.equal(studio.bus.previewId, 'window');
  assert.equal(studio.bus.programId, 'live');
  const fade = studio.take(300);
  assert.equal(fade.kind, 'fade');
  assert.equal(studio.bus.programId, 'live');
  fade.commit();
  assert.equal(studio.bus.programId, 'window');
  studio.setStudio(false);
  studio.edit('camera');
  assert.equal(studio.bus.programId, 'camera');
  assert.equal(studio.take(0).kind, 'cut');
});

test('mic filters name RNNoise, the gate, and the compressor', () => {
  const chain = voiceChain({ rnnoise: true, gate: true, compressor: true });
  assert.match(chain, /arnndn=m=/);
  assert.match(chain, /agate=threshold=-40dB/);
  assert.match(chain, /acompressor=threshold=-18dB/);
  assert.equal(voiceChain({}), '');
});

test('Rumble alone uses 0 B-frames and 128 kbps AAC', () => {
  const solo = encodeForOutputs(profileFor('rumble'), [{ host: 'live.rumble.com' }]);
  assert.equal(solo.bFrames, 0);
  assert.equal(solo.audioBitrate, '128k');
  const video = buildVideoOutput('libx264', solo);
  assert.ok(video.includes('0'));
  assert.match(video.join(' '), /bframes=0/);
  assert.equal(audioEncodeArgs(solo)[audioEncodeArgs(solo).indexOf('-b:a') + 1], '128k');
  const shared = encodeForOutputs(profileFor('rumble'), [{ host: 'live.rumble.com' }, { host: 'live.twitch.tv' }]);
  assert.equal(shared.bFrames, 2);
  assert.equal(shared.audioBitrate, '160k');
  assert.equal(audioEncodeArgs().indexOf('160k') > 0, true);
});
