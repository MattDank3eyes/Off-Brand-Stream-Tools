'use strict';
// One encode is shared by every output. Each preset is the published ingest
// recommendation for that platform, checked against the pages named in `source`.
// Twitch and Kick keep their own ceilings. YouTube and X are allowed up to the
// rates those pages recommend, which is why the old 8000 kbps app cap is gone.
const PLATFORMS = Object.freeze([
  {
    id: 'rumble',
    label: 'Rumble',
    kbps: 6000,
    maxKbps: 8000,
    width: 1920,
    height: 1080,
    fps: 60,
    keyframeSec: 2,
    nvencPreset: 'p6',
    nvencTune: 'hq',
    source: 'https://rumble.support/help/livestream-settings',
    note: '1080p60, 4000–6000 kbps recommended, 8000 kbps max, keyframe every 2 seconds, CBR.',
  },
  {
    id: 'twitch',
    label: 'Twitch',
    kbps: 6000,
    maxKbps: 6000,
    width: 1920,
    height: 1080,
    fps: 60,
    keyframeSec: 2,
    nvencPreset: 'p5',
    nvencTune: 'll',
    source: 'https://help.twitch.tv/s/article/broadcasting-guidelines',
    note: '1080p60 at 6000 kbps, CBR, keyframe every 2 seconds.',
  },
  {
    id: 'kick',
    label: 'Kick',
    kbps: 6000,
    maxKbps: 8000,
    width: 1920,
    height: 1080,
    fps: 60,
    keyframeSec: 2,
    nvencPreset: 'p6',
    nvencTune: 'ull',
    source: 'https://help.kick.com/en/articles/7066931-how-to-stream-on-kick-com',
    note: 'Up to 8000 kbps, 1080p60, CBR, keyframe every 2 seconds, NVENC P6.',
  },
  {
    id: 'x',
    label: 'X',
    kbps: 9000,
    maxKbps: 12000,
    width: 1280,
    height: 720,
    fps: 30,
    keyframeSec: 3,
    nvencPreset: 'p5',
    nvencTune: 'll',
    source: 'https://help.x.com/en/using-x/x-live',
    note: '720p30 recommended, 9000 kbps, 12000 kbps max, keyframe every 3 seconds.',
  },
  {
    id: 'youtube',
    label: 'YouTube',
    kbps: 12000,
    maxKbps: 50000,
    width: 1920,
    height: 1080,
    fps: 60,
    keyframeSec: 2,
    nvencPreset: 'p6',
    nvencTune: 'hq',
    source: 'https://support.google.com/youtube/answer/2853702',
    note: '1080p60 H.264, CBR, keyframe every 2 seconds. 4K60 recommended video rate is 50 Mbps.',
  },
]);

const BY_ID = new Map(PLATFORMS.map((row) => [row.id, row]));
const APP_MAX_KBPS = Math.max(...PLATFORMS.map((row) => row.maxKbps));

const DEFAULT_PROFILE = Object.freeze({
  id: 'custom',
  label: 'Custom',
  kbps: 2500,
  maxKbps: APP_MAX_KBPS,
  width: 1280,
  height: 720,
  fps: 30,
  keyframeSec: 2,
  nvencPreset: 'p5',
  nvencTune: 'hq',
  source: '',
  note: '720p30 at 2500 kbps until a platform preset is chosen. Keyframe every 2 seconds.',
});

function platformById(id) {
  return BY_ID.get(id) || null;
}

function profileFor(id, kbps) {
  const row = platformById(id) || DEFAULT_PROFILE;
  const rate = kbps == null || kbps === '' ? row.kbps : Number(kbps);
  return {
    id: row.id,
    label: row.label,
    kbps: rate,
    maxKbps: row.maxKbps,
    width: row.width,
    height: row.height,
    fps: row.fps,
    keyframeSec: row.keyframeSec,
    nvencPreset: row.nvencPreset,
    nvencTune: row.nvencTune,
    source: row.source || '',
    note: row.note,
  };
}

function publicPlatforms() {
  return PLATFORMS.map((row) => ({
    id: row.id,
    label: row.label,
    kbps: row.kbps,
    maxKbps: row.maxKbps,
    width: row.width,
    height: row.height,
    fps: row.fps,
    keyframeSec: row.keyframeSec,
    note: row.note,
  }));
}

module.exports = { PLATFORMS, APP_MAX_KBPS, DEFAULT_PROFILE, platformById, profileFor, publicPlatforms };
