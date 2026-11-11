'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseEnumeratorJson, suggestCardMode, presentVideoNodes, probeVideoFormats, captureCardPlan } = require('../desktop/broadcast/v4l2');
const { parsePactlSources, mixAudio } = require('../desktop/broadcast/audio-devices');
const { blockedLaunchMessage, differentAlphaMessage } = require('../desktop/instance');
const { PUBLIC_FEED, PUBLIC_RELEASES_PAGE } = require('../desktop/updates');

const NODES = {
  tool: 'v4l2-enum',
  nodes: [
    { path: '/dev/video0', name: 'Integrated Camera: Integrated C', product: '', usb: 'usb1/1-7/1-7:1.0', index: 0, capture: true, metadata: false, openError: '', modes: [{ fourcc: 'MJPG', width: 1280, height: 720, fps: 30, stepwise: false }] },
    { path: '/dev/video1', name: 'Integrated Camera: Integrated C', product: '', usb: 'usb1/1-7/1-7:1.0', index: 1, capture: false, metadata: true, openError: '', modes: [] },
    { path: '/dev/video2', name: 'Integrated Camera: Integrated I', product: '', usb: 'usb1/1-7/1-7:1.2', index: 0, capture: true, metadata: false, openError: '', modes: [{ fourcc: 'YUYV', width: 640, height: 480, fps: 30, stepwise: false }] },
    { path: '/dev/video3', name: 'Integrated Camera: Integrated I', product: '', usb: 'usb1/1-7/1-7:1.2', index: 1, capture: false, metadata: true, openError: '', modes: [] },
    { path: '/dev/video4', name: 'HD Pro Webcam C920', product: 'HD Pro Webcam C920', usb: 'usb1/2-1/2-1:1.0', index: 0, capture: true, metadata: false, openError: '', modes: [{ fourcc: 'MJPG', width: 1280, height: 720, fps: 30, stepwise: false }] },
    { path: '/dev/video5', name: 'HD Pro Webcam C920', product: '', usb: 'usb1/2-1/2-1:1.0', index: 1, capture: false, metadata: true, openError: '', modes: [] },
    { path: '/dev/video6', name: 'MiraBox Capture: MiraBox Captur', product: 'MiraBox Capture', usb: 'usb1/1-3/1-3:1.0', index: 0, capture: true, metadata: false, openError: '', modes: [
      { fourcc: 'MJPG', width: 1920, height: 1080, fps: 60, stepwise: false },
      { fourcc: 'MJPG', width: 1920, height: 1080, fps: 30, stepwise: false },
      { fourcc: 'YUYV', width: 1920, height: 1080, fps: 5, stepwise: false },
      { fourcc: 'YUYV', width: 1280, height: 720, fps: 10, stepwise: false },
    ] },
    { path: '/dev/video7', name: 'MiraBox', product: '', usb: 'usb1/1-3/1-3:1.0', index: 1, capture: false, metadata: true, openError: 'Inappropriate ioctl for device', modes: [] },
  ],
};

const PACTL = [
  '0\talsa_input.usb-MACROSILICON_MiraBox_Capture-02.analog-stereo\t1\ts16le 2ch 48000Hz\tSUSPENDED',
  '1\talsa_input.usb-Logitech_Blue_Snowball_iCE_mono-fallback\t2\ts16le 1ch 48000Hz\tSUSPENDED',
  '2\talsa_input.usb-MV-SILICON_fifine_SC3_analog-stereo\t3\ts16le 2ch 48000Hz\tSUSPENDED',
  '3\talsa_input.usb-046d_HD_Pro_Webcam_C920_analog-stereo\t4\ts16le 2ch 32000Hz\tSUSPENDED',
  '4\talsa_input.pci-0000_00_1f.3.analog-stereo\t5\ts16le 2ch 48000Hz\tSUSPENDED',
  '5\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\t6\ts16le 2ch 48000Hz\tSUSPENDED',
].join('\n');

test('MiraBox video6 is the capture card and opens as BGR3 through libv4l2', () => {
  const parsed = parseEnumeratorJson(JSON.stringify(NODES));
  const audio = parsePactlSources(PACTL);
  const { devices, notes } = presentVideoNodes(parsed, audio);
  const card = devices.find((d) => d.path === '/dev/video6');
  const meta = devices.find((d) => d.path === '/dev/video7');
  const c920 = devices.find((d) => d.path === '/dev/video4');
  const ir = devices.find((d) => d.path === '/dev/video2');
  assert.strictEqual(card.friendly, 'MiraBox Capture');
  assert.strictEqual(card.role, 'capture-card');
  assert.strictEqual(card.selectable, true);
  assert.strictEqual(meta.selectable, false);
  assert.match(notes.join(' '), /video7 skipped/);
  assert.strictEqual(c920.friendly, 'HD Pro Webcam C920');
  assert.strictEqual(c920.role, 'camera');
  assert.strictEqual(ir.friendly, 'Integrated Camera IR');
  const suggestion = suggestCardMode(card.modes);
  assert.strictEqual(suggestion.mode.ffmpegFormat, 'bgr24');
  assert.strictEqual(suggestion.mode.fps, 60);
  assert.match(suggestion.reason, /YUYV 1920x1080 was listed at 5 fps/);
  assert.strictEqual(card.cardAudioId, 'pulse:alsa_input.usb-MACROSILICON_MiraBox_Capture-02.analog-stereo');
  const snowball = audio.find((d) => d.name.includes('Snowball'));
  const fifine = audio.find((d) => d.name.includes('fifine'));
  const laptop = audio.find((d) => d.name.includes('pci-0000'));
  const monitor = audio.find((d) => d.monitor);
  assert.strictEqual(snowball.selectable, true);
  assert.strictEqual(fifine.selectable, true);
  assert.strictEqual(laptop.builtIn, true);
  assert.strictEqual(monitor.selectable, false);
  const plan = captureCardPlan({ device: card, mode: suggestion.mode });
  assert.ok(plan.video.includes('bgr24'));
  assert.ok(plan.video.includes('-use_libv4l2'));
  assert.ok(plan.video.includes('1920x1080'));
  assert.ok(plan.video.includes('60'));
  assert.ok(!plan.video.includes('yuyv422'));
  assert.ok(!plan.video.includes('mjpeg'));
  const mix = mixAudio({
    card: audio.find((d) => d.id === card.cardAudioId),
    mic: snowball,
    cardVolume: 100,
    micVolume: 80,
  });
  assert.match(mix.filter, /aresample=48000/);
  assert.ok(mix.inputs.some((args) => args.join(' ').includes('alsa_input.usb-MACROSILICON_MiraBox_Capture-02.analog-stereo')));
  assert.ok(mix.inputs.some((args) => args.join(' ').includes('Snowball')));
});

test('ffmpeg listing a format and then exiting is not a missing device', async () => {
  const run = async (cmd) => {
    if (String(cmd).includes('v4l2-ctl')) return { code: 1, out: '', err: 'not used' };
    return {
      code: 1,
      out: '',
      err: '[v4l2] Compressed:       mjpeg :          Motion-JPEG : 1920x1080\nError opening input file /dev/video6.\n',
    };
  };
  const probed = await probeVideoFormats('/dev/video6', { run, ffmpeg: 'ffmpeg', env: { PATH: '' }, node: { path: '/dev/video6', name: 'MiraBox Capture' } });
  assert.strictEqual(probed.tool, 'ffmpeg');
  assert.ok(probed.modes.some((m) => m.ffmpegFormat === 'mjpeg' && m.width === 1920));
  assert.doesNotMatch(probed.probeError, /Inappropriate ioctl/);
});

test('a second launch focuses the open window', () => {
  const blocked = blockedLaunchMessage({ alpha: '0.2.5', packageVersion: '0.1.4' });
  assert.match(blocked.message, /0\.2\.5/);
  assert.match(blocked.message, /focused/);
  assert.match(blocked.detail, /0\.1\.4/);
  const other = differentAlphaMessage({ running: '0.2.5', launched: '0.2.6' });
  assert.match(other.message, /0\.2\.5/);
  assert.match(other.detail, /0\.2\.6/);
  assert.strictEqual(PUBLIC_FEED.provider, 'github');
  assert.strictEqual(PUBLIC_FEED.repo, 'Off-Brand-Stream-Tools-Releases');
  assert.strictEqual(Object.hasOwn(PUBLIC_FEED, 'token'), false);
  assert.doesNotMatch(JSON.stringify(PUBLIC_FEED), /token|Authorization/);
  assert.match(PUBLIC_RELEASES_PAGE, /Off-Brand-Stream-Tools-Releases/);
});
