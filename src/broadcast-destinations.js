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
      platform('rumble', flags.rumble, 'A saved Rumble Live Stream API connection is for alerts. This build does not turn that into an ingest URL. Paste the RTMP URL and stream key from Rumble Studio.'),
      platform('twitch', flags.twitch, 'Twitch sign-in in this app does not fetch a stream key. channel:manage:broadcast may be on the connection, and this build does not call Twitch for an ingest.'),
      platform('youtube', flags.youtube, 'YouTube is connected for chat and titles. This build does not read a live ingest address from Google.'),
      platform('kick', flags.kick, 'Kick is connected for chat and channel status. This build has no Kick ingest call.'),
      platform('x', flags.x, flags.xLivestreamApproved
        ? 'X Livestream access is marked approved and this build still does not create a broadcast or read an ingest URL.'
        : 'X login does not grant a stream key. Livestream API access for this app is still pending, including when broadcast.read or broadcast.write was requested.'),
      platform('tiktok', flags.tiktok, 'TikTok scopes in this app do not include live ingest.'),
    ],
  };
}

module.exports = { directDestinations };
