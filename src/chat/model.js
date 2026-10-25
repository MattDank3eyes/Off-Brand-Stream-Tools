'use strict';
// Unified chat message model. Every platform adapter turns its native payload into this shape before
// anything else (hub, overlays, TTS, dashboard) sees it:
//   { platform, id, user, displayName, color, badges:[{type,text,count?}], text,
//     fragments:[{type:'text',text} | {type:'emote',name,url}], ts }
// plus optional { userId (platform user id, for moderation), kind ('chat' | 'event'), replyTo }.
// Everything is length-capped and type-checked here so later code can trust it.
const crypto = require('crypto');

const PLATFORMS = ['rumble', 'kick', 'x', 'antislave', 'twitch', 'youtube', 'tiktok', 'test'];
const MAX_TEXT = 500;            // Kick's own limit is 500 characters
const MAX_FRAGMENTS = 120;
const MAX_BADGES = 8;
// Emote images may only come from these https hosts (they end up in <img src> in overlays and in the CSP).
const EMOTE_HOSTS = ['files.kick.com'];

const PALETTE = ['#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9', '#4dabf7', '#748ffc', '#da77f2', '#f783ac', '#63e6be', '#a9e34b', '#ffc078'];

const str = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')   // control + bidi override chars
  .slice(0, max);

function colorFor(name) {
  const h = crypto.createHash('sha1').update(String(name || '').toLowerCase()).digest();
  return PALETTE[h[0] % PALETTE.length];
}
function safeColor(c, fallbackName) {
  return typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c.trim()) ? c.trim().toLowerCase() : colorFor(fallbackName);
}
function safeEmoteUrl(u) {
  try {
    const url = new URL(String(u));
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!EMOTE_HOSTS.includes(url.hostname.toLowerCase())) return null;
    return url.href;
  } catch { return null; }
}

function normBadges(b) {
  // Kick: [{text,type,count}]; Rumble: array of strings (help page) or an object (cocorum) - accept all.
  let list = [];
  if (Array.isArray(b)) list = b;
  else if (b && typeof b === 'object') list = Object.keys(b).filter((k) => b[k]);
  return list.slice(0, MAX_BADGES).map((x) => {
    if (typeof x === 'string') return { type: str(x, 32).toLowerCase(), text: str(x, 32) };
    if (x && typeof x === 'object') {
      const out = { type: str(x.type || x.text, 32).toLowerCase(), text: str(x.text || x.type, 32) };
      if (Number.isFinite(Number(x.count)) && x.count !== null && x.count !== undefined) out.count = Math.max(0, Math.min(1e6, Math.floor(Number(x.count))));
      return out;
    }
    return null;
  }).filter((x) => x && x.type);
}

function normFragments(frags, text) {
  if (!Array.isArray(frags) || !frags.length) return text ? [{ type: 'text', text }] : [];
  const out = [];
  for (const f of frags.slice(0, MAX_FRAGMENTS)) {
    if (!f || typeof f !== 'object') continue;
    if (f.type === 'emote') {
      const url = safeEmoteUrl(f.url); const name = str(f.name, 64);
      if (url) out.push({ type: 'emote', name, url });
      else if (name) out.push({ type: 'text', text: name });
    } else if (f.type === 'text') {
      const t = str(f.text, MAX_TEXT);
      if (t) out.push({ type: 'text', text: t });
    }
  }
  return out;
}

// Plain text of a message: text fragments verbatim, emotes as their name.
const fragmentsToText = (frags) => frags.map((f) => (f.type === 'emote' ? f.name : f.text)).join('');

let seq = 0;
// Returns a normalized message or null when it is unusable (unknown platform / nothing to show).
function makeMessage(input) {
  const m = input && typeof input === 'object' ? input : {};
  const platform = str(m.platform, 16).toLowerCase();
  if (!PLATFORMS.includes(platform)) return null;
  const user = str(m.user, 64).trim();
  const fragments = normFragments(m.fragments, str(m.text, MAX_TEXT));
  const text = str(m.text, MAX_TEXT) || fragmentsToText(fragments).slice(0, MAX_TEXT);
  if (!text && !fragments.length) return null;
  const ts = Number.isFinite(Number(m.ts)) && Number(m.ts) > 0 ? Math.floor(Number(m.ts)) : Date.now();
  const msg = {
    platform,
    id: str(m.id, 128) || `${platform}-${Date.now().toString(36)}-${(++seq).toString(36)}`,
    user: user || 'anonymous',
    displayName: str(m.displayName, 64).trim() || user || 'Anonymous',
    color: safeColor(m.color, user),
    badges: normBadges(m.badges),
    text,
    fragments,
    ts,
    kind: m.kind === 'event' ? 'event' : 'chat',
  };
  if (m.userId !== undefined && m.userId !== null && /^[A-Za-z0-9_-]{1,64}$/.test(String(m.userId))) msg.userId = String(m.userId);
  if (m.event) msg.event = str(m.event, 48);
  return msg;
}

// Rumble badge names are undocumented beyond "array"; 'premium' is the one seen in samples.
const SUB_BADGE = /^(sub|subscriber|founder|premium|og|vip|sub_gifter)$/i;
const isSubscriber = (msg) => msg.badges.some((b) => SUB_BADGE.test(b.type));
const isModerator = (msg) => msg.badges.some((b) => /moderator|broadcaster|owner|admin/.test(b.type));

module.exports = { makeMessage, fragmentsToText, colorFor, safeColor, safeEmoteUrl, isSubscriber, isModerator, PLATFORMS, EMOTE_HOSTS, MAX_TEXT };
