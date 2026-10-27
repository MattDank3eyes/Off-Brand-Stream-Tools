'use strict';
// Text preparation for chat TTS: profanity filter, link handling, emote handling, spam squashing, length cap.
//
// Profanity matching works on a "folded" form of each word:
//   lowercase -> strip accents -> leetspeak map (0->o 1/!/|->i 3->e 4/@->a 5/$->s 7/+->t 8->b 9->g)
//   -> drop non-letters.
// Then two comparisons per word:
//   f2 = runs of 3+ identical letters cut to 2   ("asssss" -> "ass")      vs the word list as written
//   f1 = every run cut to 1                      ("fuuuuck" -> "fuck")    vs the collapsed word list (only
//        for list words whose collapsed form has >= 4 letters, so "ass" -> "as" can never match "as")
// A word matches when it equals a list word or a list word + a common suffix ("shitty", "bitches").
// A few unambiguous stems also match as substrings ("motherfucker"). Letters spaced out with blanks/dots
// ("f u c k", "f.u.c.k") are joined before matching. An allow-list keeps known false positives.
// It is still a word list: it will miss creative spellings and other languages. Use blocked words in
// settings to extend it, the ignore list for bots, and the dashboard Skip button as the backstop.

const LEET = { '0': 'o', '1': 'i', '!': 'i', '|': 'i', '3': 'e', '4': 'a', '@': 'a', '5': 's', '$': 's', '7': 't', '+': 't', '8': 'b', '9': 'g', '(': 'c', '\u20ac': 'e' };
// Slurs never get read in any form: chat TTS skips the whole message, alert filters always mask them.
const SLURS = ['nigger', 'nigga', 'faggot', 'fag', 'kike', 'spic', 'chink', 'tranny', 'retard', 'coon', 'wetback', 'gook', 'beaner', 'raghead', 'towelhead', 'dyke'];
// Words (and their suffixed forms) that are masked. Kept short and mainstream on purpose.
const WORDS = ['fuck', 'fck', 'fuk', 'shit', 'bitch', 'cunt', 'dick', 'cock', 'pussy', 'asshole', 'ass', 'bastard', 'whore', 'slut',
  'twat', 'wank', 'wanker', 'prick', 'dildo', 'jizz', 'cum', 'rape', 'rapist', 'porn', 'damn', ...SLURS];
const STEMS = ['fuck', 'nigger', 'nigga', 'faggot', 'motherfuck', 'cunt', 'wetback', 'raghead', 'towelhead'];          // substring match (f1 + f2)
const SUFFIXES = ['', 's', 'es', 'y', 'ie', 'ies', 'er', 'ers', 'ing', 'in', 'ed', 'head', 'heads', 'face', 'hole', 'holes', 'bag', 'tard', 'wad', 'stain', 'ty'];
const ALLOW = new Set(['niger', 'nigeria', 'nigerian', 'scunthorpe', 'cumin', 'cumulative', 'cummings', 'dickens', 'cocktail', 'cockpit', 'peacock', 'hancock',
  'assassin', 'class', 'pass', 'bass', 'grass', 'mass', 'glass', 'brass', 'shiitake', 'shitake', 'therapist', 'grape', 'drape', 'scrape', 'spice', 'spicy', 'document', 'cucumber', 'circumstance']);

// Look-alike letters (Cyrillic / Greek / symbols) and invisible characters used to dodge filters.
const CONFUSABLE = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ї': 'i', 'ј': 'j', 'к': 'k', 'м': 'm', 'н': 'h', 'т': 't', 'в': 'b', 'г': 'r', 'ԁ': 'd', 'ɡ': 'g', 'ս': 'u',
  'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'γ': 'y', 'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ß': 'ss', 'ƒ': 'f', '¢': 'c', '£': 'l', '¥': 'y', '§': 's', '∪': 'u', 'ⅰ': 'i' };
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff]/g;
// Clean text before any matching: drop invisible characters, fold full-width / styled letters (NFKC: "ｆｕｃｋ", "𝐟𝐮𝐜𝐤"),
// map look-alike letters to Latin. Keeps spaces and punctuation, so it is safe to show or speak afterwards.
function normalizeText(text) {
  return String(text == null ? '' : text).replace(INVISIBLE, '').normalize('NFKC').replace(/[\u0370-\u03ff\u0400-\u04ff\u0500-\u058f\u0250-\u02af\u00a2-\u00df\u0131\u0142\u0111\u0192\u222a\u2170]/g, (c) => {
    const l = c.toLowerCase(); const m = CONFUSABLE[l] || CONFUSABLE[c]; return m ? (c === l ? m : m.toUpperCase()) : c; });
}
const fold = (w) => String(w).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/[0-9!|@$+(\u20ac]/g, (c) => LEET[c] || c).replace(/[^a-z]/g, '');
const cut2 = (s) => s.replace(/([a-z])\1{2,}/g, '$1$1');
const cut1 = (s) => s.replace(/([a-z])\1+/g, '$1');

function buildMatcher(extra = []) {
  const words = [...new Set([...WORDS, ...extra.map(fold).filter((w) => w.length >= 2)])];
  const exact2 = new Set(); const exact1 = new Set();
  for (const w of words) for (const suf of SUFFIXES) {
    exact2.add(cut2(w + suf));
    const c = cut1(w + suf);
    if (cut1(w).length >= 4) exact1.add(c);
  }
  const stems = [...new Set([...STEMS, ...extra.map(fold).filter((w) => w.length >= 5)])];
  const stems1 = stems.map(cut1);
  return function isBad(word) {
    const f = fold(word);
    if (f.length < 2 || ALLOW.has(f) || ALLOW.has(cut2(f))) return false;
    const f2 = cut2(f), f1 = cut1(f);
    if (exact2.has(f2) || exact1.has(f1)) return true;
    return stems.some((s) => f2.includes(s)) || stems1.some((s) => f1.includes(s));
  };
}
const defaultMatcher = buildMatcher();

// Spaced-out letters: "f u c k", "f.u.c.k", "f-u-c-k" (3+ single characters) -> candidate words.
const SPACED = /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}@$!][ .\-_*]+){2,}[\p{L}\p{N}@$!](?![\p{L}\p{N}])/gu;

// Replace profane words with `replacement`. Returns { text, hits }.
const slurSet = new Set(); for (const w of SLURS) for (const suf of SUFFIXES) { slurSet.add(cut2(w + suf)); if (w.length >= 5) slurSet.add(cut1(w + suf)); }
const SLUR_STEMS = SLURS.filter((w) => w.length >= 5);
function isSlur(word) { const f = fold(word); if (f.length < 3 || ALLOW.has(f) || ALLOW.has(cut2(f))) return false; return slurSet.has(cut2(f)) || slurSet.has(cut1(f)) || SLUR_STEMS.some((s) => cut2(f).includes(s) || cut1(f).includes(s)); }
// Split-up words: "f u ck", "ni gg er", "mother fucker". Runs of 2-4 neighbouring tokens are tried joined, but only
// against the strong list (stems + slurs, 5+ letters) or when every part is 1-2 letters, so "as s" or "an al" are safe.
function joinSplits(t, isBad, replacement, count) {
  const toks = t.split(/(\s+)/); const words = [];
  for (let i = 0; i < toks.length; i += 2) words.push({ i, w: toks[i] });
  const strong = (j, short) => { const f = cut2(fold(j)); return f.length >= 4 && !ALLOW.has(f) && (slurSet.has(f) || (short && (STEMS.some((s) => f === s || f.startsWith(s)) || SLUR_STEMS.some((s) => f.includes(s))))); };
  for (let a = 0; a < words.length; a++) {
    for (let n = 2; n <= 4; n++) {
      if (a + n > words.length) continue;
      const part = words.slice(a, a + n); if (part.some((p) => !p.w || /\s/.test(p.w))) continue;
      const joined = part.map((p) => p.w).join(''); if (isBad(part[0].w) && n === 1) continue;
      const tiny = part.every((p) => fold(p.w).length <= 2);
      if (part.some((p) => isBad(p.w))) continue;
      if ((tiny && isBad(joined)) || strong(joined, part.every((p) => fold(p.w).length <= 3))) { toks[part[0].i] = replacement; for (const p of part.slice(1)) { toks[p.i] = ''; toks[p.i - 1] = ''; } count(isSlur(joined) || SLUR_STEMS.some((x) => cut2(fold(joined)).includes(x))); a += n - 1; break; }
    }
  }
  return toks.join('').replace(/\s{2,}/g, ' ');
}
function filterProfanity(text, { extra = [], replacement = 'beep' } = {}) {
  const isBad = extra.length ? buildMatcher(extra) : defaultMatcher;
  let hits = 0; let slurs = 0;
  let t = normalizeText(text).replace(SPACED, (span) => {
    const j = span.replace(/[ .\-_*]/g, '');
    if (isBad(j)) { hits++; if (isSlur(j)) slurs++; return replacement; }
    return span;
  });
  t = joinSplits(t, isBad, replacement, (sl) => { hits++; if (sl) slurs++; });
  t = t.replace(/[\p{L}\p{N}@$!|+*'\u20ac]+/gu, (w) => {
    if (isBad(w.replace(/[*']/g, ''))) { hits++; if (isSlur(w.replace(/[*']/g, ''))) slurs++; return replacement; }
    // partially censored by the viewer ("f*ck", "sh*t"): never read the asterisk
    if (/\p{L}\*+\p{L}?/u.test(w)) { hits++; return replacement; }
    return w;
  });
  return { text: t, hits, slurs };
}
const containsProfanity = (text, extra) => filterProfanity(text, { extra }).hits > 0;

// ---- links ----
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
const DOMAIN_RE = /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:com|net|org|io|gg|tv|co|me|ly|xyz|ru|info|app|dev|link|live|to|be|us|uk|de|fm|sh|cc|biz|online|site|store|shop|click|top)\b(?:\/[^\s]*)?/gi;
const TLDS = 'com|net|org|io|gg|tv|co|me|ly|xyz|ru|info|app|dev|link|live|to|be|us|uk|de|fm|sh|cc|biz|online|site|store|shop|click|top';
// "site dot com", "site[.]com", "site (dot) com", "site . com", "w w w . site . com", "h t t p s : / /"
const DOT_TRICK = new RegExp(`([a-z0-9])\\s*(?:\\[\\s*(?:\\.|dot)\\s*\\]|\\(\\s*(?:\\.|dot)\\s*\\)|\\{\\s*(?:\\.|dot)\\s*\\}|\\s+dot\\s+|\\s+\\.\\s*|\\s*\\.\\s+)\\s*(?=(?:${TLDS})\\b)`, 'gi');
function deobfuscateLinks(text) {
  return String(text).replace(/\bh\s*t\s*t\s*p\s*(s?)\s*:\s*\/\s*\//gi, 'http$1://').replace(/\bw\s+w\s+w\s*\./gi, 'www.').replace(DOT_TRICK, '$1.');
}
function handleLinks(text, mode) {
  const de = deobfuscateLinks(text); if (de !== text && (URL_RE.test(de) || DOMAIN_RE.test(de))) { URL_RE.lastIndex = 0; DOMAIN_RE.lastIndex = 0; text = de; }
  URL_RE.lastIndex = 0; DOMAIN_RE.lastIndex = 0;
  const has = URL_RE.test(text) || DOMAIN_RE.test(text);
  URL_RE.lastIndex = 0; DOMAIN_RE.lastIndex = 0;
  if (!has) return { text, had: false };
  if (mode === 'skip') return { text: '', had: true, skip: true };
  const rep = mode === 'remove' ? ' ' : ' link ';
  return { text: text.replace(URL_RE, rep).replace(DOMAIN_RE, rep), had: true };
}

// ---- spam squashing ----
function squash(text) {
  return String(text)
    .replace(/\p{Extended_Pictographic}(\uFE0F|\u200D\p{Extended_Pictographic})*/gu, ' ')   // emoji would be read as long names
    .replace(/(.)\1{3,}/gu, '$1$1$1')                    // "!!!!!!!" -> "!!!", "nooooo" -> "nooo"
    .replace(/(\S{2,6}?)\1{3,}/gu, '$1$1$1')             // "hahahahaha" -> "hahaha"
    .replace(/\b(\S+)(?:\s+\1\b){2,}/giu, '$1 $1')       // "KEKW KEKW KEKW KEKW" -> "KEKW KEKW"
    .replace(/\s+/g, ' ').trim();
}

// Obvious spam: a wall of one giant "word", mostly symbols, or the same few characters over and over.
function spamReason(text) {
  const t = String(text);
  if (/\S{45,}/.test(t.replace(/https?:\/\/\S+/g, ''))) return 'spam';
  const letters = (t.match(/[\p{L}\p{N}]/gu) || []).length;
  if (t.length >= 20 && letters / t.replace(/\s/g, '').length < 0.4) return 'spam';
  if (t.length >= 30 && new Set(t.toLowerCase().replace(/\s/g, '')).size <= 3) return 'spam';
  return null;
}
function truncate(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trim();
}

// Full pipeline for one message. `fragments` from the unified model; options from tts settings.
// Returns { text } or { skip: reason }.
function prepareSpeech(fragments, opts = {}) {
  const { emotes = 'strip', links = 'replace', profanity = 'mask', maxChars = 200, blockedWords = [], stripPrefix = '' } = opts;
  let text = (fragments || []).map((f) => (f.type === 'emote' ? (emotes === 'read' ? ` ${f.name} ` : ' ') : f.text)).join('');
  text = normalizeText(text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const sp = spamReason(text); if (sp) return { skip: sp };
  if (text.length > 12 && text === text.toUpperCase() && /[A-Z]{4}/.test(text)) text = text.toLowerCase();   // ALL CAPS: don't shout
  if (stripPrefix && text.toLowerCase().startsWith(stripPrefix)) text = text.slice(stripPrefix.length).trim();
  const l = handleLinks(text, links);
  if (l.skip) return { skip: 'link' };
  text = squash(l.text);
  if (profanity !== 'off') {
    const p = filterProfanity(text, { extra: blockedWords });
    if (p.slurs) return { skip: 'slur' };
    if (p.hits && profanity === 'skip') return { skip: 'profanity' };
    text = p.text;
  }
  text = text.replace(/[*_~`#<>{}[\]\\^]+/g, ' ').replace(/\s+/g, ' ').trim();
  text = truncate(text, maxChars);
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return { skip: 'empty' };
  return { text };
}

module.exports = { normalizeText, isSlur, deobfuscateLinks, spamReason, SLURS, prepareSpeech, filterProfanity, containsProfanity, handleLinks, squash, truncate, fold, buildMatcher };
