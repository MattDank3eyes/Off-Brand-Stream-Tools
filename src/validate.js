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

function validateOverlaySettings(f, maxMessageLen = 300) {
  const intIn = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
  const max_length = intIn(f.max_length, 10, maxMessageLen);
  const hold_ms = intIn(f.hold_ms, 1000, 60000);
  const voice = String(f.voice || '').trim();
  if (max_length === null) return { error: `Max length must be a whole number from 10 to ${maxMessageLen}.` };
  if (hold_ms === null) return { error: 'Hold time must be 1000-60000 ms.' };
  if (voice.length > 64 || /[\u0000-\u001f\u007f]/.test(voice)) return { error: 'Voice name is too long or has control characters.' };
  // chat_tts_mode is retired (chat TTS lives in Chat & TTS, src/chat/); the column stays 'off'
  return { value: { tts_enabled: f.tts_enabled ? 1 : 0, max_length, voice, hold_ms, chat_tts_mode: 'off' } };
}

// Rumble Live Stream API URL supplied by a user. Server-side requests go to it, so restrict it (SSRF):
// https only, no credentials, host must be on the allow-list (default rumble.com + subdomains).
// http://127.0.0.1 is accepted only when RUMBLE_ALLOW_LOOPBACK is on (dev/test mock server).
const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
// Accepts what users actually paste: the full URL, just the key, the URL without https://, a URL with extra
// params (utm, &amp;, trailing spaces/quotes), or "key=XXXX". Canonical form: https://rumble.com/-livestream-api/get-data?key=KEY
const RUMBLE_KEY_RE = /^[A-Za-z0-9_\-.~]{6,300}$/;
const RUMBLE_API_PATH = '/-livestream-api/get-data';
function validateRumbleUrl(raw, cfg) {
  raw = String(raw || '').replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, '').trim().replace(/^["'<\s]+|["'>\s]+$/g, '').replace(/&amp;/gi, '&');
  if (!raw) return { error: 'Paste your Rumble Live Stream API key or URL.' };
  if (raw.length > 1000) return { error: 'That is too long for a Rumble Live Stream API key or URL.' };
  const m = /^key=([^&\s]+)$/i.exec(raw);
  if (m) raw = m[1];
  if (RUMBLE_KEY_RE.test(raw) && !/rumble\.com/i.test(raw)) {
    return { value: `https://rumble.com${RUMBLE_API_PATH}?key=${encodeURIComponent(raw)}` };
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && /^(www\.)?rumble\.com\//i.test(raw)) raw = 'https://' + raw;
  let u; try { u = new URL(raw); } catch { return { error: 'That does not look like a Rumble Live Stream API key or URL. Copy it from rumble.com/account/livestream-api.' }; }
  if (u.username || u.password) return { error: 'The URL must not contain a username or password.' };
  const host = u.hostname.toLowerCase();
  if (cfg.rumbleAllowLoopback && isLoopback(host) && (u.protocol === 'http:' || u.protocol === 'https:')) return { value: u.href };
  if (u.protocol !== 'https:') return { error: 'The URL must start with https://' };
  if (u.port && u.port !== '443') return { error: 'Unexpected port in URL.' };
  const ok = cfg.rumbleAllowedHosts.some((h) => host === h || host.endsWith('.' + h));
  if (!ok) return { error: `Host must be ${cfg.rumbleAllowedHosts.join(' or ')} (or a subdomain).` };
  const key = (u.searchParams.get('key') || '').trim();
  if (!key) return { error: 'That Rumble URL has no key in it. Copy the full Live Stream API URL (it ends in ?key=...) from rumble.com/account/livestream-api.' };
  if (!RUMBLE_KEY_RE.test(key)) return { error: 'The key in that URL has unexpected characters. Copy it again from rumble.com/account/livestream-api.' };
  // keep only the key: drops tracking params and anything else pasted along with it
  return { value: `https://${host}${u.pathname.startsWith('/-livestream-api/') ? u.pathname : RUMBLE_API_PATH}?key=${encodeURIComponent(key)}` };
}
function validateStripeSecret(raw) {
  raw = String(raw || '').trim();
  if (!/^whsec_[A-Za-z0-9_\-]{8,200}$/.test(raw)) return { error: 'A Stripe webhook signing secret starts with "whsec_".' };
  return { value: raw };
}

// ---- public profile / tip page ----
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f]/;              // allows \t and \n (bio)
const CTRL_ALL = /[\u0000-\u001f\u007f]/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'];          // 2-decimal currencies both PayPal and Stripe accept
const GIPHY_RATINGS = ['g', 'pg', 'pg-13', 'r'];
const PLATFORMS = {
  // alphabetical (src/platforms.js ORDER)
  antislave: { label: 'AntiSlave', hosts: null },              // host not known to us: any https URL
  kick: { label: 'Kick', hosts: ['kick.com'] },
  rumble: { label: 'Rumble', hosts: ['rumble.com'] },
  tiktok: { label: 'TikTok', hosts: ['tiktok.com'] },
  twitch: { label: 'Twitch', hosts: ['twitch.tv'] },
  x: { label: 'X', hosts: ['x.com', 'twitter.com'] },
  youtube: { label: 'YouTube', hosts: ['youtube.com', 'youtu.be'] },
};
function httpsUrl(raw, hosts, max = 300) {
  raw = String(raw || '').trim();
  if (!raw) return { value: '' };
  if (raw.length > max) return { error: 'URL is too long.' };
  let u; try { u = new URL(raw); } catch { return { error: `"${raw.slice(0, 60)}" is not a valid URL.` }; }
  if (u.protocol !== 'https:') return { error: 'Links must start with https://' };
  if (u.username || u.password) return { error: 'Links must not contain a username or password.' };
  const h = u.hostname.toLowerCase();
  if (hosts && !hosts.some((x) => h === x || h.endsWith('.' + x))) return { error: `Link must be on ${hosts.join(' or ')}.` };
  return { value: u.href };
}

// Follower / sub counts on the tip page: only metrics the platform APIs actually provide.
//   Rumble Live Stream API: followers.num_followers, subscribers.num_subscribers
//   Kick public API (GET /public/v1/channels): active_subscribers_count (no follower count is documented)
const AUDIENCE_METRICS = { rumble: ['followers', 'subs'], kick: ['subs'], tiktok: ['followers', 'likes'] };
function validateAudience(f) {
  const a = { enabled: !!f.audience_enabled };
  for (const [k, ms] of Object.entries(AUDIENCE_METRICS)) { a[k] = {}; for (const m of ms) a[k][m] = !!f[`audience_${k}_${m}`]; }
  return a;
}

// Live player embed. Kick: https://player.kick.com/<channel> (help.kick.com "How to embed your KICK livestream").
// Rumble: an embed URL https://rumble.com/embed/<id>/ (from the Embed button; ids like v3gp953 or u4nvf6q.v70bqqu),
// or the pasted <iframe> code, from which only the src is taken.
const KICK_SLUG = /^[A-Za-z0-9_-]{1,25}$/;
function rumbleEmbedUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return { value: '' };
  if (s.length > 1000) return { error: 'Rumble embed: too long.' };
  const m = /src\s*=\s*["']([^"']+)["']/i.exec(s);
  if (m) s = m[1];
  let u; try { u = new URL(s); } catch { return { error: 'Rumble embed: paste the embed URL (https://rumble.com/embed/...) or the iframe code.' }; }
  const id = /^\/embed\/([0-9a-z]{3,20}(?:\.[0-9a-z]{3,20})?)\/?$/i.exec(u.pathname);
  if (u.protocol !== 'https:' || !['rumble.com', 'www.rumble.com'].includes(u.hostname.toLowerCase()) || !id || u.username || u.password) {
    return { error: 'Rumble embed: use the embed URL from the Embed button (https://rumble.com/embed/<id>/), not the video page URL.' };
  }
  const pub = u.searchParams.get('pub');
  return { value: `https://rumble.com/embed/${id[1].toLowerCase()}/${pub && /^[0-9a-z]{1,20}$/i.test(pub) ? `?pub=${pub}` : ''}` };
}
function kickSlugFromUrl(url) {
  try { const u = new URL(url); const slug = u.pathname.split('/').filter(Boolean)[0] || ''; return /(^|\.)kick\.com$/i.test(u.hostname) && KICK_SLUG.test(slug) ? slug.toLowerCase() : ''; } catch { return ''; }
}
function validateEmbed(f, links) {
  const e = { enabled: !!f.embed_enabled, platform: ['kick', 'rumble'].includes(f.embed_platform) ? f.embed_platform : 'auto', show: f.embed_show === 'always' ? 'always' : 'live', rumbleUrl: '' };
  const r = rumbleEmbedUrl(f.embed_rumble_url);
  if (r.error) return { error: r.error };
  e.rumbleUrl = r.value;
  if (e.enabled && e.platform === 'rumble' && !e.rumbleUrl) return { error: 'Live player: paste your Rumble embed URL, or pick Kick.' };
  if (e.enabled && e.platform === 'kick' && !kickSlugFromUrl(links.kick || '')) return { error: 'Live player: add your Kick channel URL (https://kick.com/<channel>) under Platforms, or pick Rumble.' };
  return { value: e };
}

function validateProfile(f) {
  const display_name = String(f.display_name || '').trim();
  if (display_name.length > 50 || CTRL_ALL.test(display_name)) return { error: 'Display name: up to 50 characters.' };
  const bio = String(f.bio || '').replace(/\r\n/g, '\n').trim();
  if (bio.length > 280 || CTRL.test(bio)) return { error: 'Bio: up to 280 characters.' };
  const hasAccent = f.accent !== undefined;   // the accent can also be set on the Page background card
  const accent = String(f.accent || '').toLowerCase();
  if (hasAccent && !COLOR_RE.test(accent)) return { error: 'Accent color must be #rrggbb.' };
  const links = {}, live_manual = {};
  for (const [k, p] of Object.entries(PLATFORMS)) {
    const v = httpsUrl(f[`link_${k}`], p.hosts);
    if (v.error) return { error: `${p.label}: ${v.error}` };
    if (v.value) links[k] = v.value;
    if (f[`live_${k}`]) live_manual[k] = true;
  }
  const socials = [];
  const lines = String(f.socials || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 6) return { error: 'Up to 6 social links.' };
  for (const line of lines) {
    const i = line.indexOf('|');
    const label = (i < 0 ? '' : line.slice(0, i)).trim(); const url = (i < 0 ? line : line.slice(i + 1)).trim();
    const v = httpsUrl(url, null);
    if (v.error || !v.value) return { error: `Social link "${line.slice(0, 40)}": ${v.error || 'missing URL'}` };
    if (label.length > 30 || CTRL_ALL.test(label)) return { error: 'Social link labels: up to 30 characters.' };
    socials.push({ label: label || new URL(v.value).hostname.replace(/^www\./, ''), url: v.value });
  }
  const embed = validateEmbed(f, links);
  if (embed.error) return { error: embed.error };
  return { value: { display_name, bio, ...(hasAccent ? { accent } : {}), links, live_manual, socials, audience: validateAudience(f), embed: embed.value } };
}

function validateTipSettings(f) {
  const currency = String(f.currency || 'USD').toUpperCase();
  if (!CURRENCIES.includes(currency)) return { error: `Currency must be one of ${CURRENCIES.join(', ')}.` };
  const min_amount = Number(f.min_amount), max_amount = Number(f.max_amount);
  if (!Number.isFinite(min_amount) || min_amount < 1 || min_amount > 1000) return { error: 'Minimum tip must be 1-1000.' };
  if (!Number.isFinite(max_amount) || max_amount < min_amount || max_amount > 10000) return { error: 'Maximum tip must be between the minimum and 10000.' };
  const presets = String(f.presets || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (presets.length > 6) return { error: 'Up to 6 amount presets.' };
  const nums = [];
  for (const p of presets) {
    const n = Number(p);
    if (!/^\d{1,5}(\.\d{1,2})?$/.test(p) || n < min_amount || n > max_amount) return { error: `Preset "${p.slice(0, 12)}" must be a number between the minimum and maximum tip.` };
    nums.push(n);
  }
  const value = {
    currency, min_amount: Math.round(min_amount * 100) / 100, max_amount: Math.round(max_amount * 100) / 100,
    presets: nums.join(','), show_recent: f.show_recent ? 1 : 0, show_messages: f.show_messages ? 1 : 0, show_top: f.show_top ? 1 : 0,
  };
  // hold-and-approve moved to Settings > Payments > Chargeback protection; older clients may still send it here
  if (f.hold_tips !== undefined) value.hold_tips = f.hold_tips ? 1 : 0;
  // Public on/off is the switch at the top of Profile (POST /settings/tip-page/visibility); older clients may still send it.
  if (f.tip_enabled !== undefined) value.tip_enabled = f.tip_enabled ? 1 : 0;
  // The GIPHY fields live on the Alerts tab now (POST /settings/giphy). Older clients may still send them here.
  if (f.giphy_key !== undefined || f.giphy_rating !== undefined || f.gifs_enabled !== undefined) {
    const g = validateGiphySettings(f);
    if (g.error) return g;
    Object.assign(value, g.value);
  }
  return { value };
}

// Alerts tab -> GIPHY: the streamer's own key (alert-rule GIFs + the donor GIF picker), rating, donor GIFs on/off.
function validateGiphySettings(f) {
  const giphy_key = String(f.giphy_key || '').trim();
  if (giphy_key && !/^[A-Za-z0-9]{10,64}$/.test(giphy_key)) return { error: 'That does not look like a GIPHY API key (letters and digits).' };
  const giphy_rating = String(f.giphy_rating || 'pg');
  if (!GIPHY_RATINGS.includes(giphy_rating)) return { error: 'Unknown GIPHY rating.' };
  return { value: { gifs_enabled: f.gifs_enabled ? 1 : 0, giphy_key, giphy_rating } };
}

// PayPal REST app credentials. secret: '' = keep the stored one.
function validatePayPal(f) {
  const clientId = String(f.client_id || '').trim(), secret = String(f.secret || '').trim(), webhookId = String(f.webhook_id || '').trim();
  const mode = String(f.mode || 'sandbox');
  if (!/^[A-Za-z0-9_-]{10,128}$/.test(clientId)) return { error: 'Enter your PayPal REST app Client ID.' };
  if (secret && !/^[A-Za-z0-9_-]{10,128}$/.test(secret)) return { error: 'That does not look like a PayPal client secret.' };
  if (webhookId && !/^[A-Za-z0-9]{1,50}$/.test(webhookId)) return { error: 'Webhook ID: letters and digits (from your app\'s Webhooks list).' };
  if (mode !== 'sandbox' && mode !== 'live') return { error: 'Mode must be sandbox or live.' };
  return { value: { clientId, secret, webhookId, mode } };
}
function validateStripeLink(raw) {
  const v = httpsUrl(raw, ['stripe.com'], 500);
  if (v.error) return { error: `Payment Link: ${v.error}` };
  return v;
}
function validateStripeKey(raw) {
  raw = String(raw || '').trim();
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,250}$/.test(raw)) return { error: 'A Stripe secret key starts with sk_test_/sk_live_ (or rk_ for a restricted key).' };
  return { value: raw };
}

// Donor's tip form. -> { value: { provider, amount, donor, message, gif_id } }
function validateTipForm(f, profile, maxMessageLen = 300, extra = {}) {
  const provider = String(f.provider || '');
  if (provider !== 'paypal' && provider !== 'stripe') return { error: 'Choose PayPal or Stripe.' };
  if (!f.agree) return { error: 'Please tick the box to accept that tips are non-refundable.' };
  const raw = String(f.amount || '').trim().replace(',', '.');
  const amount = Number(raw);
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(raw) || !(amount >= profile.min_amount && amount <= profile.max_amount)) {
    return { error: `Enter an amount from ${profile.min_amount.toFixed(2)} to ${profile.max_amount.toFixed(2)} ${profile.currency}.` };
  }
  const clean = (s) => String(s || '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  const donor = clean(f.donor).slice(0, 40) || 'Anonymous';
  const message = clean(f.message);
  const maxLen = Math.min(maxMessageLen, 300);
  if (message.length > maxLen) return { error: `Message: up to ${maxLen} characters.` };
  let gif_id = String(f.gif_id || '');
  if (!profile.gifs_enabled || !profile.giphy_key) gif_id = '';
  else if (gif_id && !/^(s:)?[A-Za-z0-9]{2,64}$/.test(gif_id)) return { error: 'Invalid GIF.' };
  const out = { provider, amount: Math.round(amount * 100) / 100, donor, message, gif_id, tip_type: 'alert' };
  const vc = require('./voices').voiceCfg(profile);
  const type = String(f.tip_type || 'alert');
  if (type === 'tts') {
    if (!vc.tts_tips) return { error: 'AI voice tips are turned off on this page.' };
    if (out.amount < vc.tts_min) return { error: `AI voice tips start at ${Number(vc.tts_min).toFixed(2)} ${profile.currency}.` };
    if (!message) return { error: 'Type the message the AI voice should read.' };
    const voice = String(f.voice || '');
    if (!(extra.voices || new Set()).has(voice)) return { error: 'Pick a voice.' };
    Object.assign(out, { tip_type: 'tts', voice });
  } else if (type === 'media') {
    if (!vc.media) return { error: 'Media share is turned off on this page.' };
    if (out.amount < vc.media_min) return { error: `Media share starts at ${Number(vc.media_min).toFixed(2)} ${profile.currency}.` };
    const m = require('./voices').parseMediaUrl(f.media_url, f.media_start);
    if (m.error) return m;
    Object.assign(out, { tip_type: 'media', media: m.value });
  }
  if (extra.verifiedName && f.verified) Object.assign(out, { donor: extra.verifiedName.slice(0, 40), verified: true });
  return { value: out };
}

// last 4 characters only; used so users can recognise which secret is stored without revealing it
const hint = (s) => (s && s.length > 8 ? '\u2022\u2022\u2022\u2022' + s.slice(-4) : '\u2022\u2022\u2022\u2022');
const maskRumbleUrl = (raw) => {
  try { const u = new URL(raw); return `${u.origin}${u.pathname}?key=${hint([...u.searchParams.values()].pop() || raw)}`; }
  catch { return '(unreadable)'; }
};

module.exports = { AUDIENCE_METRICS, rumbleEmbedUrl, kickSlugFromUrl, validateEmbed, validateAudience, validateProfile, validateTipSettings, validateGiphySettings, validatePayPal, validateStripeLink, validateStripeKey, validateTipForm, httpsUrl, PLATFORMS, CURRENCIES, GIPHY_RATINGS, COLOR_RE, validateSignup, validateOverlaySettings, validateRumbleUrl, validateStripeSecret, hint, maskRumbleUrl };

// ---- Settings > Payments > Chargeback protection ----
// card_safety JSON: { require_3ds: 0|1 (default on), hold_over: amount, 0 = off }; hold_tips = hold every card tip.
function cardSafety(p) {
  const c = (p && p.card_safety) || {};
  const holdOver = Number(c.hold_over) > 0 ? Number(c.hold_over) : 0;
  return { require3ds: c.require_3ds !== 0, holdOver, holdAll: !!(p && p.hold_tips), holdMode: p && p.hold_tips ? 'all' : holdOver ? 'over' : 'off' };
}
// should this card tip be authorised only (manual capture) until the streamer approves it?
function holdFor(p, amount) { const c = cardSafety(p); return c.holdAll || (c.holdOver > 0 && Number(amount) > c.holdOver); }
function validatePaymentSafety(f, profile) {
  const max_amount = Number(String(f.max_amount || '').trim());
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(String(f.max_amount || '').trim()) || !(max_amount >= profile.min_amount && max_amount <= 10000)) {
    return { error: `Maximum tip must be between your minimum (${Number(profile.min_amount).toFixed(2)}) and 10000.` };
  }
  const over = String(f.presets === undefined ? profile.presets : f.presets).split(',').map(Number).filter((n) => n > max_amount);
  if (over.length) return { error: `Your amount preset ${over[0]} is above that maximum. Lower the preset on Profile > Tip box first.` };
  const mode = ['off', 'over', 'all'].includes(f.hold_mode) ? f.hold_mode : 'off';
  let hold_over = 0;
  if (mode === 'over') {
    hold_over = Number(String(f.hold_over || '').trim());
    if (!Number.isFinite(hold_over) || hold_over < 1 || hold_over > 10000) return { error: 'Enter the amount above which card tips wait for your approval (1-10000).' };
    hold_over = Math.round(hold_over * 100) / 100;
  }
  return { value: { max_amount: Math.round(max_amount * 100) / 100, hold_tips: mode === 'all' ? 1 : 0, card_safety: { require_3ds: f.require_3ds ? 1 : 0, hold_over } } };
}
Object.assign(module.exports, { cardSafety, holdFor, validatePaymentSafety });
