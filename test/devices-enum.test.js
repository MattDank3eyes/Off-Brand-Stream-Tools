'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { parseEnumeratorJson, probeVideoFormats, selectListedMode } = require('../desktop/broadcast/v4l2');
const { parseAlsaPcm } = require('../desktop/broadcast/audio-devices');
const { diagnosticReport } = require('../desktop/broadcast/diagnostics');
const { parseProgress } = require('../desktop/broadcast/pipeline');

const CARD = {
  tool: 'v4l2-enum',
  nodes: [
    {
      path: '/dev/video0', name: 'USB Video', product: 'USB3.0 Capture', driver: 'uvcvideo',
      capture: true, metadata: false, openError: '',
      modes: [
        { fourcc: 'MJPG', stepwise: false, width: 1920, height: 1080, fps: 60 },
        { fourcc: 'MJPG', stepwise: false, width: 1920, height: 1080, fps: 59.94 },
        { fourcc: 'YUYV', stepwise: false, width: 1920, height: 1080, fps: 30 },
      ],
    },
    {
      path: '/dev/video1', name: 'USB Video', product: 'USB3.0 Capture', driver: 'uvcvideo',
      capture: false, metadata: true, openError: '', modes: [],
    },
    {
      path: '/dev/video2', name: 'USB Video', product: '', driver: '',
      capture: false, metadata: false,
      openError: 'permission denied. This account cannot open the device. It may need to be in the video group.',
      modes: [],
    },
  ],
};

test('enumerator JSON keeps 60 and 59.94 apart and explains skipped nodes', () => {
  const nodes = parseEnumeratorJson(JSON.stringify(CARD));
  assert.strictEqual(nodes[0].selectable, true);
  assert.strictEqual(nodes[0].product, 'USB3.0 Capture');
  const sixty = selectListedMode(nodes[0].modes, { width: 1920, height: 1080, fps: 60, ffmpegFormat: 'mjpeg' });
  const film = selectListedMode(nodes[0].modes, { width: 1920, height: 1080, fps: 59.94, ffmpegFormat: 'mjpeg' });
  assert.strictEqual(sixty.ok, true);
  assert.strictEqual(film.ok, true);
  assert.notStrictEqual(sixty.mode.fps, film.mode.fps);
  assert.match(nodes[1].skipReason, /Metadata/);
  assert.strictEqual(nodes[1].selectable, false);
  assert.match(nodes[2].skipReason, /permission denied/);
  const report = diagnosticReport({
    ffmpeg: { path: '/usr/bin/ffmpeg', version: '6.1', pipewire: false },
    wayland: { blocker: 'This build does not capture a Wayland desktop.' },
    videoNotes: ['Formats and frame rates were read by the bundled V4L2 enumerator. v4l2-ctl is not required.'],
    captureDevices: nodes,
    audioDevices: [],
    audioNotes: ['pactl is not on PATH, so Pulse sources were not listed.'],
  }, { alpha: '0.2.4' });
  assert.match(report, /USB3.0 Capture/);
  assert.match(report, /Metadata node/);
  assert.match(report, /not blocked by the Wayland/);
  assert.doesNotMatch(report, /rtmp:\/\//);
  assert.doesNotMatch(report, /stream key:/i);
});

test('a v4l2-ctl failure falls through to ffmpeg and does not invent 60 fps', async () => {
  const calls = [];
  const run = async (cmd) => {
    calls.push(cmd);
    if (String(cmd).endsWith('v4l2-ctl')) {
      return { code: 1, out: '', err: 'Cannot open device /dev/video0' };
    }
    return { code: 1, out: '', err: '[x] Compressed:       mjpeg :          Motion-JPEG : 1920x1080 1280x720\n' };
  };
  const probed = await probeVideoFormats('/dev/video0', {
    run, ffmpeg: 'ffmpeg', env: { PATH: '' }, v4l2Ctl: true, node: { path: '/dev/video0', name: 'USB Video', product: 'USB3.0 Capture' },
  });
  assert.ok(calls.some((c) => String(c).endsWith('ffmpeg')));
  assert.strictEqual(probed.tool, 'ffmpeg');
  assert.ok(probed.modes.every((m) => m.fps === 0 && m.selectable === false));
  assert.match(probed.skipReason, /60 fps was not assumed/);
  assert.strictEqual(probed.selectable, false);
});

test('ALSA capture is read from /proc when arecord is absent', () => {
  const rows = parseAlsaPcm(
    '00-00: ALC256 Analog : ALC256 Analog : playback 1 : capture 1\n01-00: USB Audio : USB Audio : capture 1\n',
    ' 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n 1 [Capture        ]: USB-Audio - USB3.0 Capture\n',
  );
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[1].name, 'plughw:1,0');
  assert.match(rows[1].label, /USB3.0 Capture/);
});

test('ffmpeg progress reports bitrate, fps, and dropped frames only when present', () => {
  const parsed = parseProgress('frame=10\nfps=30.00\nbitrate=2500.1kbits/s\ndrop_frames=2\nprogress=continue\n');
  assert.strictEqual(parsed.fps, 30);
  assert.strictEqual(parsed.bitrate, '2500.1kbits/s');
  assert.strictEqual(parsed.dropped, 2);
  assert.deepStrictEqual(parseProgress(''), { bitrate: null, fps: null, dropped: null });
});

const helper = path.join(__dirname, '../desktop/broadcast/bin/v4l2-enum');
test('the bundled enumerator runs and prints a node list', { skip: !fs.existsSync(helper) }, async () => {
  const { stdout } = await promisify(execFile)(helper, [], { timeout: 4000 });
  const data = JSON.parse(stdout);
  assert.strictEqual(data.tool, 'v4l2-enum');
  assert.ok(Array.isArray(data.nodes));
});
