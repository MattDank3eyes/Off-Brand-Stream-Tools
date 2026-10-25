'use strict';
// Platforms without a usable chat API. They implement the adapter interface honestly: status only, no fake data.
const { ChatAdapter, fatal } = require('../adapter');

// X: the Livestream API (chat via the X Activity API `broadcast.chat` event) is limited to whitelisted apps
// (https://docs.x.com/livestream-api/introduction). Config placeholder: X_CLIENT_ID. Nothing is read until
// access is granted and a real implementation lands.
class XAdapter extends ChatAdapter {
  constructor(opts) { super({ ...opts, platform: 'x' }); this.clientId = (opts.xCfg && opts.xCfg.clientId) || ''; }
  async connect() { throw fatal('Awaiting X API approval: the Livestream API is limited to whitelisted apps.', 'awaiting_approval'); }
  extraStatus() { return { configured: !!this.clientId, docs: 'https://docs.x.com/livestream-api/introduction', accessForm: 'https://docs.x.com/forms/livestream-api-access' }; }
}

// AntiSlave: no public API (see platforms-research). Its private backend is NOT scraped.
class AntiSlaveAdapter extends ChatAdapter {
  constructor(opts) { super({ ...opts, platform: 'antislave' }); }
  async connect() { throw fatal("No public API - use AntiSlave's built-in overlay.", 'unavailable'); }
  extraStatus() { return { note: "No public API - use AntiSlave's built-in overlay (Dashboard -> Streamer Tools on antislave)." }; }
}

// TikTok: LIVE chat has no official public API. Unofficial "webcast" libraries reverse-engineer TikTok's private
// protocol (signing service, frequent breakage, ToS risk), so it is deliberately not connected.
class TikTokAdapter extends ChatAdapter {
  constructor(opts) { super({ ...opts, platform: 'tiktok' }); }
  async connect() { throw fatal('TikTok LIVE has no official chat API; only your TikTok link is shown on the tip page.', 'unavailable'); }
  extraStatus() { return { note: 'No official TikTok LIVE chat API. Link only.' }; }
}

module.exports = { XAdapter, AntiSlaveAdapter, TikTokAdapter };
