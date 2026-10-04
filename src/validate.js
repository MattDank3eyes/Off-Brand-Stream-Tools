'use strict';
// Input validation for account + settings fields.
const USERNAME_RE = /^[A-Za-z0-9_-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateSignup({ username, email, password }) {
  username = String(username || '').trim(); email = String(email || '').trim(); password = String(password || '');
  if (!USERNAME_RE.test(username)) return { error: 'Username must be 3-32 characters: letters, digits, "_" or "-".' };
  if (email.length > 254 || !EMAIL_RE.test(email)) return { error: 'Enter a valid email address.' };
  if (password.length < 10) return { error: 'Password must be at least 10 characters.' };
  if (password.length > 200) return { error: 'Password must be at most 200 characters.' };
  return { value: { username, email: email.toLowerCase(), password } };
}

const CHAT_MODES = ['off', 'command', 'all'];
function validateOverlaySettings(f, maxMessageLen = 300) {
  const intIn = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
  const max_length = intIn(f.max_length, 10, maxMessageLen);
  const hold_ms = intIn(f.hold_ms, 1000, 60000);
  const voice = String(f.voice || '').trim();
  const chat_tts_mode = String(f.chat_tts_mode || 'off');
  if (max_length === null) return { error: `Max length must be a whole number from 10 to ${maxMessageLen}.` };
  if (hold_ms === null) return { error: 'Hold time must be 1000-60000 ms.' };
  if (voice.length > 64 || /[\u0000-\u001f\u007f]/.test(voice)) return { error: 'Voice name is too long or has control characters.' };
  if (!CHAT_MODES.includes(chat_tts_mode)) return { error: 'Unknown chat TTS mode.' };
  return { value: { tts_enabled: f.tts_enabled ? 1 : 0, max_length, voice, hold_ms, chat_tts_mode } };
}

// Rumble Live Stream API URL supplied by a user. Server-side requests go to it, so restrict it (SSRF):
// https only, no credentials, host must be on the allow-list (default rumble.com + subdomains).
// http://127.0.0.1 is accepted only when RUMBLE_ALLOW_LOOPBACK is on (dev/test mock server).
const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
function validateRumbleUrl(raw, cfg) {
  raw = String(raw || '').trim();
  if (raw.length < 12 || raw.length > 600) return { error: 'Enter the full Rumble Live Stream API URL.' };
  let u; try { u = new URL(raw); } catch { return { error: 'That is not a valid URL.' }; }
  if (u.username || u.password) return { error: 'The URL must not contain a username or password.' };
  const host = u.hostname.toLowerCase();
  if (cfg.rumbleAllowLoopback && isLoopback(host) && (u.protocol === 'http:' || u.protocol === 'https:')) return { value: u.href };
  if (u.protocol !== 'https:') return { error: 'The URL must start with https://' };
  if (u.port && u.port !== '443') return { error: 'Unexpected port in URL.' };
  const ok = cfg.rumbleAllowedHosts.some((h) => host === h || host.endsWith('.' + h));
  if (!ok) return { error: `Host must be ${cfg.rumbleAllowedHosts.join(' or ')} (or a subdomain).` };
  return { value: u.href };
}
function validateStripeSecret(raw) {
  raw = String(raw || '').trim();
  if (!/^whsec_[A-Za-z0-9_\-]{8,200}$/.test(raw)) return { error: 'A Stripe webhook signing secret starts with "whsec_".' };
  return { value: raw };
}

// last 4 characters only; used so users can recognise which secret is stored without revealing it
const hint = (s) => (s && s.length > 8 ? '\u2022\u2022\u2022\u2022' + s.slice(-4) : '\u2022\u2022\u2022\u2022');
const maskRumbleUrl = (raw) => {
  try { const u = new URL(raw); return `${u.origin}${u.pathname}?key=${hint([...u.searchParams.values()].pop() || raw)}`; }
  catch { return '(unreadable)'; }
};

module.exports = { validateSignup, validateOverlaySettings, validateRumbleUrl, validateStripeSecret, hint, maskRumbleUrl, CHAT_MODES };
