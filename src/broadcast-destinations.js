'use strict';
// What this build can send to. A connected account is not an ingest URL.
// Custom RTMP is the direct path. There is no hosted relay in this milestone.
function platform(id, connected, reason) {
  return { id, connected: !!connected, direct: false, reason };
}

function directDestinations(flags = {}) {
  return {
    hostedRelay: false,
    uploads: 'One encode, then one upload from this computer for each custom destination. Two destinations use about twice the upload. This is not a remote fan-out.',
    custom: { supported: true, max: 3 },
    platforms: [
      platform('rumble', flags.rumble, 'A saved Rumble Live Stream API connection fills the RTMP ingest and stream key when the API returns stream_key.'),
      platform('twitch', flags.twitch, 'Twitch sign-in fetches the stream key with channel:read:stream_key and uses rtmp://live.twitch.tv/app or the closest ingest.'),
      platform('youtube', flags.youtube, 'YouTube sign-in reads the bound or default live stream ingestion address and stream name.'),
      platform('kick', flags.kick, 'Kick sign-in reads the RTMP ingest URL and stream key with streamkey:read.'),
      platform('x', flags.x, flags.xLivestreamApproved
        ? 'X is linked from the signed-in account. If the Livestream API does not return a stream key, open Media Studio Producer to copy one.'
        : 'X login links the account in Destinations. If the API cannot fetch a stream key, open Media Studio Producer. Livestream API access for this app may still be pending.'),
      platform('tiktok', flags.tiktok, 'TikTok scopes in this app do not include live ingest.'),
    ],
  };
}

module.exports = { directDestinations };
