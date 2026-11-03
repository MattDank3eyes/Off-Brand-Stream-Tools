'use strict';
// Per-user chat / overlay / TTS settings: defaults, merge, and validation of the settings form.
const TTS_MODES = ['off', 'all', 'command', 'subs_donors'];
const ENGINES = ['browser', 'server'];
const SERVER_ENGINES = ['espeak-ng', 'piper', 'google'];
const DEFAULT_BOTS = ['botrix', 'kickbot', 'nightbot', 'streamelements', 'streamlabs', 'moobot', 'fossabot', 'wizebot', 'sery_bot', 'kicklet'];

// Logo variants per platform (Simple Icons, vendored as public/static/brand-<file>.svg); first = default.
const LOGO_VARIANTS = Object.freeze({ youtube: [['youtube', 'YouTube', 'youtube'], ['youtube-gaming', 'YouTube Gaming', 'youtube-gaming']] });
const DEFAULTS = Object.freeze({
  overlay: { maxLines: 12, fontSize: 22, fade: true, fadeAfterSec: 30, showBadges: true, showIcons: true, hideCommands: false },
  tts: {
    mode: 'off', command: '!tts', platforms: { rumble: true, kick: true, x: true, test: true },
    ignoredUsers: DEFAULT_BOTS, blockedWords: [], readUsername: true,
    perMinute: 6, userCooldownSec: 30, maxQueue: 10, maxChars: 200,
    profanity: 'mask', links: 'replace', emotes: 'strip',
    engine: 'browser', serverEngine: 'espeak-ng', autoFallback: true, voice: '', rate: 1, volume: 1,
    intervalSec: 0,        // pause between two chat TTS messages (dashboard slider, 0-30 s)
    paused: false,         // dashboard play/pause: a paused queue keeps collecting and resumes where it stopped
  },
  // Viewer count widget: separate=false -> one combined total next to the Off-Brand logo; true -> one entry per platform logo
  viewerWidget: { separate: false, layout: 'horizontal', showTotal: false, logos: { youtube: 'youtube' } },
  emoteWall: { maxOnScreen: 40, size: 64, durationSec: 8, style: 'float' },
  // Kick events that also become alerts on the tip overlay (they always show in the chat feed).
  kickAlerts: { follow: false, sub: true, gift_sub: true, kicks: true, raid: true },
});

const clone = (o) => JSON.parse(JSON.stringify(o));
function merge(base, over) {
  const out = clone(base);
  if (!over || typeof over !== 'object') return out;
  for (const k of Object.keys(out)) {
    if (!(k in over)) continue;
    const b = out[k], v = over[k];
    if (b && typeof b === 'object' && !Array.isArray(b)) out[k] = merge(b, v);
    else if (Array.isArray(b)) { if (Array.isArray(v)) out[k] = v.map(String); }
    else if (typeof v === typeof b) out[k] = v;
  }
  return out;
}

// Stored settings merged over defaults. (The retired Rumble-only chat TTS setting is migrated by src/chat/store.js.)
function settingsFor(chatStore, userId) {
  return merge(DEFAULTS, chatStore.getSettingsRaw(userId));
}

const intIn = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
const numIn = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const listOf = (v, maxItems, maxLen) => String(v || '').split(/[\s,]+/).map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter((s) => s && s.length <= maxLen && !/[\u0000-\u001f]/.test(s)).slice(0, maxItems);

// Form fields -> { value } | { error }. `section` limits which group is validated (separate forms on the page).
function validateChatSettings(f, current, section) {
  const s = clone(current);
  if (section === 'tts') {
    const t = s.tts;
    if (!TTS_MODES.includes(f.mode)) return { error: 'Unknown chat TTS mode.' };
    t.mode = f.mode;
    const cmd = String(f.command || '!tts').trim().toLowerCase();
    if (!/^[!./]?[a-z0-9_]{1,20}$/.test(cmd)) return { error: 'TTS command must be like !tts (letters/digits, max 20).' };
    t.command = cmd;
    for (const p of ['rumble', 'kick', 'x', 'test']) t.platforms[p] = !!f['platform_' + p];
    t.ignoredUsers = listOf(f.ignored_users, 200, 64);
    t.blockedWords = listOf(f.blocked_words, 200, 40);
    t.readUsername = !!f.read_username;
    const per = intIn(f.per_minute, 1, 60), cd = intIn(f.user_cooldown_sec, 0, 3600), mq = intIn(f.max_queue, 1, 50), mc = intIn(f.max_chars, 10, 500);
    if (per === null) return { error: 'Messages per minute must be 1-60.' };
    if (cd === null) return { error: 'Per-viewer cooldown must be 0-3600 seconds.' };
    if (mq === null) return { error: 'Queue length must be 1-50.' };
    if (mc === null) return { error: 'Max characters must be 10-500.' };
    Object.assign(t, { perMinute: per, userCooldownSec: cd, maxQueue: mq, maxChars: mc });
    if (!['mask', 'skip', 'off'].includes(f.profanity)) return { error: 'Unknown profanity option.' };
    if (!['replace', 'remove', 'skip'].includes(f.links)) return { error: 'Unknown link option.' };
    if (!['strip', 'read'].includes(f.emotes)) return { error: 'Unknown emote option.' };
    if (!ENGINES.includes(f.engine)) return { error: 'Unknown TTS engine.' };
    if (!SERVER_ENGINES.includes(f.server_engine)) return { error: 'Unknown server TTS engine.' };
    Object.assign(t, { profanity: f.profanity, links: f.links, emotes: f.emotes, engine: f.engine, serverEngine: f.server_engine, autoFallback: !!f.auto_fallback });
    const voice = String(f.voice || '').trim();
    if (voice.length > 64 || /[\u0000-\u001f\u007f]/.test(voice)) return { error: 'Voice name too long.' };
    const rate = numIn(f.rate, 0.5, 2), vol = numIn(f.volume, 0, 1);
    if (rate === null || vol === null) return { error: 'Rate must be 0.5-2 and volume 0-1.' };
    Object.assign(t, { voice, rate, volume: vol });
    if (f.interval_sec !== undefined && f.interval_sec !== '') {
      const iv = numIn(f.interval_sec, 0, 30);
      if (iv === null) return { error: 'Interval between messages must be 0-30 seconds.' };
      t.intervalSec = Math.round(iv * 10) / 10;
    }
  } else if (section === 'overlay' || section === 'chat_overlay' || section === 'emote_wall') {
    const o = s.overlay;
    if (section !== 'emote_wall') {
    const ml = intIn(f.max_lines, 1, 100), fs = intIn(f.font_size, 8, 96), fa = intIn(f.fade_after_sec, 1, 3600);
    if (ml === null || fs === null || fa === null) return { error: 'Max lines 1-100, font size 8-96, fade after 1-3600 s.' };
    Object.assign(o, { maxLines: ml, fontSize: fs, fadeAfterSec: fa, fade: !!f.fade, showBadges: !!f.show_badges, showIcons: !!f.show_icons, hideCommands: !!f.hide_commands });
    }
    if (section !== 'chat_overlay') {
    const e = s.emoteWall;
    const mx = intIn(f.emote_max, 1, 200), sz = intIn(f.emote_size, 16, 256), du = intIn(f.emote_duration, 2, 60);
    if (mx === null || sz === null || du === null) return { error: 'Emote wall: max 1-200, size 16-256 px, duration 2-60 s.' };
    if (!['float', 'bounce'].includes(f.emote_style)) return { error: 'Unknown emote wall style.' };
    Object.assign(e, { maxOnScreen: mx, size: sz, durationSec: du, style: f.emote_style });
    }
  } else if (section === 'viewers') {
    const w = s.viewerWidget;
    const layout = f.layout_toggle ? (f.vertical ? 'vertical' : 'horizontal') : f.layout;   // toggle switch (Alerts page) or explicit value
    if (!['horizontal', 'vertical'].includes(layout)) return { error: 'Layout must be horizontal or vertical.' };
    Object.assign(w, { separate: !!f.separate, layout, showTotal: !!f.show_total });
    for (const [p, opts] of Object.entries(LOGO_VARIANTS)) {
      const v = f['logo_' + p]; if (v === undefined || v === '') continue;
      if (!opts.some(([id]) => id === v)) return { error: 'Unknown logo choice.' };
      w.logos[p] = v;
    }
  } else if (section === 'alerts') {
    // Alerts tab -> "Alert types": which Kick events pop up on the alert overlay (they are recorded either way)
    for (const k of ['follow', 'sub', 'gift_sub', 'kicks', 'raid']) s.kickAlerts[k] = !!f['kick_alert_' + k];
  } else return { error: 'Unknown settings section.' };
  return { value: s };
}

// Live dashboard controls (play/pause, speech rate, interval). Partial: only the given keys change.
function validateTtsControls(body) {
  const out = {};
  if (body.paused !== undefined) out.paused = !!body.paused;
  if (body.rate !== undefined) {
    const r = numIn(body.rate, 0.5, 2);
    if (r === null) return { error: 'rate must be 0.5-2' };
    out.rate = Math.round(r * 100) / 100;
  }
  if (body.intervalSec !== undefined) {
    const iv = numIn(body.intervalSec, 0, 30);
    if (iv === null) return { error: 'intervalSec must be 0-30' };
    out.intervalSec = Math.round(iv * 10) / 10;
  }
  if (!Object.keys(out).length) return { error: 'nothing to change' };
  return { value: out };
}

// What overlays receive (no internal fields).
function overlaySettings(s) {
  return { overlay: s.overlay, emoteWall: s.emoteWall, viewerWidget: s.viewerWidget, tts: { voice: s.tts.voice, rate: s.tts.rate, volume: s.tts.volume } };
}

module.exports = { LOGO_VARIANTS, DEFAULTS, DEFAULT_BOTS, TTS_MODES, ENGINES, SERVER_ENGINES, merge, settingsFor, validateChatSettings, validateTtsControls, overlaySettings };
