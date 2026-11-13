'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { mixAudio, parsePactlSources, defaultDesktopMonitor } = require('../desktop/broadcast/audio-devices');
const { buildFfmpegArgs, validateArgs } = require('../desktop/broadcast/pipeline');
const { planFor } = require('../desktop/broadcast/encoders');

const LIST = [
  '0\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\t1\ts16le 2ch 48000Hz\tRUNNING',
  '1\talsa_input.usb-Blue_Microphones_Blue_Snowball.analog-stereo\t2\ts16le 2ch 48000Hz\tRUNNING',
  '2\talsa_output.firefox.monitor\t1\ts16le 2ch 48000Hz\tRUNNING',
].join('\n');

test('the ffmpeg command mixes the desktop monitor and the microphone with amix', () => {
  const listed = parsePactlSources(LIST);
  const desktop = defaultDesktopMonitor(listed);
  const mic = listed.find((d) => d.name.includes('Snowball'));
  assert.strictEqual(desktop.monitor, true);
  assert.strictEqual(desktop.selectable, false);
  assert.match(desktop.label, /Desktop audio/);
  assert.strictEqual(mic.selectable, true);
  const app = listed.find((d) => d.name.includes('firefox'));
  assert.match(app.label, /App audio/);

  const mix = mixAudio({
    desktop,
    mic,
    desktopVolume: 100,
    micVolume: 80,
    micOffsetMs: 120,
    firstAudioIndex: 1,
  });
  assert.strictEqual(mix.inputs.length, 2);
  assert.match(mix.filter, /amix=inputs=2/);
  assert.match(mix.filter, /adelay=120/);
  assert.ok(mix.inputs.some((args) => args.join(' ').includes('analog-stereo.monitor')));
  assert.ok(mix.inputs.some((args) => args.join(' ').includes('Snowball')));

  const args = buildFfmpegArgs({
    plan: planFor('libx264'),
    input: {
      video: ['-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30'],
      audioInputs: mix.inputs,
      audioFilter: mix.filter,
      videoKbps: 2500,
    },
    muted: false,
    port: 9,
  });
  validateArgs(args, { video: true });
  const joined = args.join(' ');
  assert.ok(joined.includes('-f pulse -i alsa_output.pci-0000_00_1f.3.analog-stereo.monitor'), joined);
  assert.ok(joined.includes('Snowball'), joined);
  assert.ok(joined.includes('amix=inputs=2'), joined);
});

test('capture-card audio joins the same mix when a card is used', () => {
  const listed = parsePactlSources(LIST);
  const card = { id: 'pulse:card', backend: 'pulse', name: 'alsa_input.usb-MACROSILICON_MiraBox.analog-stereo', selectable: true };
  const mix = mixAudio({
    card,
    desktop: defaultDesktopMonitor(listed),
    mic: listed.find((d) => d.name.includes('Snowball')),
    firstAudioIndex: 1,
  });
  assert.strictEqual(mix.inputs.length, 3);
  assert.match(mix.filter, /amix=inputs=3/);
  assert.ok(mix.inputs.some((args) => args.join(' ').includes('MiraBox')));
});
