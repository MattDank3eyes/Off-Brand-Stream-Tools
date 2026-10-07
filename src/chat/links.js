'use strict';
// Link catcher: URLs posted in chat (any platform) or in tip messages are collected per user for the dashboard
// "Links" menu. Links are NEVER opened automatically; the dashboard shows them as escaped text with copy /
// open-in-new-tab (rel="noopener noreferrer"). Only http(s) URLs without credentials are kept.
// Detection matches what chat TTS reads as "link" (src/chat/tts/filter.js): http(s)://..., www...., and bare
// domains with a common TLD (kick.com/abc).
const MAX_URL = 2048;
const MAX_PER_MESSAGE = 10;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const DOMAIN_RE = /(^|[^@\w.:/-])((?:[a-z0-9][a-z0-9-]{0,62}\.)+(?:com|net|org|io|gg|tv|co|me|ly|xyz|ru|info|app|dev|link|live|to|be|us|uk|de|fm|sh|cc|biz|online|site|store|shop|click|top)\b(?:\/[^\s<>"'`]*)?)/gi;

function trimTail(s) {
  // trailing punctuation is almost never part of the URL ("see https://x.com/a." / "(https://x.com/a)")
  let out = s.replace(/[.,;:!?'"`*]+$/, '');
  while (/[)\]}]$/.test(out)) {
    const close = out.slice(-1), open = { ')': '(', ']': '[', '}': '{' }[close];
    if (out.split(open).length >= out.split(close).length) break;    // balanced: keep (wikipedia_(x))
    out = out.slice(0, -1).replace(/[.,;:!?'"`*]+$/, '');
  }
  return out;
}

// -> normalized href or null
function normalizeUrl(raw) {
  let s = trimTail(String(raw || '').trim());
  if (!s || s.length > MAX_URL) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;                 // "https://paypal.com@evil.example" tricks
  if (!u.hostname || !u.hostname.includes('.') || u.hostname.length > 253) return null;
  const href = u.href;
  return href.length <= MAX_URL ? href : null;
}

function extractLinks(text) {
  const str = String(text || '').slice(0, 5000);
  const found = [];
  const seen = new Set();
  const add = (raw) => { const h = normalizeUrl(raw); if (h && !seen.has(h) && found.length < MAX_PER_MESSAGE) { seen.add(h); found.push(h); } };
  let m;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(str))) add(m[0]);
  const rest = str.replace(URL_RE, ' ');
  DOMAIN_RE.lastIndex = 0;
  while ((m = DOMAIN_RE.exec(rest))) add(m[2]);
  return found;
}

const domainOf = (href) => { try { return new URL(href).hostname.replace(/^www\./, ''); } catch { return ''; } };

module.exports = { extractLinks, normalizeUrl, domainOf, MAX_URL };
