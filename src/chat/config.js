'use strict';
// Chat / Kick / TTS configuration. Reads the environment passed to createApp(); every key can also be
// given as a createApp() override (tests/embedders), which wins. Kept separate from src/config.js.
const fs = require('fs');
const path = require('path');

const truthy = (v) => /^(1|on|true|yes)$/i.test(String(v == null ? '' : v).trim());
const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : d; };

// Find an executable on PATH (no shell involved).
function which(bin, env = process.env) {
  if (!bin) return null;
  if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of String(env.PATH || env.Path || process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) { const p = path.join(dir, bin + ext); try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ } }
  }
  if (process.platform === 'win32' && bin === 'espeak-ng') {
    for (const p of ['C:\\Program Files\\eSpeak NG\\espeak-ng.exe', 'C:\\Program Files (x86)\\eSpeak NG\\espeak-ng.exe']) if (fs.existsSync(p)) return p;
  }
  return null;
}

function loadChatConfig(cfg, env = {}) {
  const pick = (key, name) => (cfg[key] !== undefined ? cfg[key] : env[name]);
  const publicUrl = String(cfg.publicUrl || '').replace(/\/+$/, '');
  const kickClientId = String(pick('kickClientId', 'KICK_CLIENT_ID') || '').trim();
  const kickClientSecret = String(pick('kickClientSecret', 'KICK_CLIENT_SECRET') || '').trim();
  const kickRedirectUri = String(pick('kickRedirectUri', 'KICK_REDIRECT_URI') || (publicUrl ? `${publicUrl}/auth/kick/callback` : '')).trim();
  const out = {
    publicUrl,
    kick: {
      clientId: kickClientId, clientSecret: kickClientSecret, redirectUri: kickRedirectUri,
      enabled: !!(kickClientId && kickClientSecret && kickRedirectUri),
      // Base URLs are code-only overrides (tests point them at a local mock); never user input.
      apiBase: cfg.kickApiBase || 'https://api.kick.com',
      idBase: cfg.kickIdBase || 'https://id.kick.com',
      webhookUrl: publicUrl ? `${publicUrl}/webhook/kick` : '',
      viewerPollMs: num(pick('kickViewerPollSec', 'KICK_VIEWER_POLL_SEC'), 30, 0.05, 3600) * 1000,
      // Optional extra scopes the user may tick when connecting (moderation needs them; see README).
      // Relay client (local mode): receive Kick webhooks forwarded by a cloud deployment.
      relayUrl: String(pick('kickRelayUrl', 'KICK_RELAY_URL') || '').trim(),
      relayToken: String(pick('kickRelayToken', 'KICK_RELAY_TOKEN') || '').trim(),
    },
    twitch: { ircUrl: String(pick('twitchIrcUrl', 'TWITCH_IRC_URL') || '').trim() || undefined, eventsubUrl: cfg.twitchEventsubUrl, helixBase: cfg.twitchHelixBase },
    youtube: { apiKey: String(pick('youtubeApiKey', 'YOUTUBE_API_KEY') || '').trim(), apiBase: String(pick('youtubeApiBase', 'YOUTUBE_API_BASE') || '').trim() || undefined },
    x: {
      // Placeholder only: X Livestream API access is limited to whitelisted apps. Nothing reads chat yet.
      clientId: String(pick('xClientId', 'X_CLIENT_ID') || '').trim(),
    },
    tts: {
      espeakBin: cfg.espeakBin !== undefined ? cfg.espeakBin : which(String(env.ESPEAK_NG_BIN || 'espeak-ng'), env),
      piperBin: cfg.piperBin !== undefined ? cfg.piperBin : (env.PIPER_BIN ? which(String(env.PIPER_BIN), env) : null),
      piperModel: String(pick('piperModel', 'PIPER_MODEL') || ''),
      googleKey: String(pick('googleTtsKey', 'GOOGLE_TTS_API_KEY') || ''),
      maxConcurrent: num(pick('ttsMaxConcurrent', 'TTS_MAX_CONCURRENT'), 2, 1, 16),
      disabled: truthy(pick('ttsServerDisabled', 'TTS_SERVER_DISABLED')),
    },
    // "Monitor by username" (src/chat/monitor.js). Base URLs are code-only overrides (tests point them at mocks).
    monitor: {
      enabled: !/^(0|off|false|no)$/i.test(String(pick('monitorEnabled', 'MONITOR_ENABLED') ?? '1').trim()),
      kickWebBase: cfg.kickWebBase || 'https://kick.com',
      rumbleBase: cfg.rumbleWebBase || 'https://rumble.com',
      pusherUrl: (() => { const u = String(pick('kickPusherUrl', 'KICK_PUSHER_URL') || '').trim(); return /^wss:\/\//.test(u) || (cfg.kickPusherUrl && /^ws:\/\//.test(u)) ? u : undefined; })(),
      kickPollMs: num(pick('monitorKickPollSec', 'MONITOR_KICK_POLL_SEC'), 60, cfg.monitorKickPollSec !== undefined ? 0.05 : 30, 3600) * 1000,
      rumblePollMs: num(pick('monitorRumblePollSec', 'MONITOR_RUMBLE_POLL_SEC'), 120, cfg.monitorRumblePollSec !== undefined ? 0.05 : 60, 3600) * 1000,
      maxChannels: num(pick('monitorMaxChannels', 'MONITOR_MAX_CHANNELS'), 300, 1, 5000),
      minGapMs: cfg.monitorMinGapMs !== undefined ? cfg.monitorMinGapMs : 1000,
    },
    maxChatSocketsPerUser: num(pick('maxChatSocketsPerUser', 'MAX_CHAT_SOCKETS_PER_USER'), 12, 1, 100),
  };
  return out;
}

module.exports = { loadChatConfig, which };
