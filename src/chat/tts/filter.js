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
// Words (and their suffixed forms) that are masked. Kept short and mainstream on purpose.
const WORDS = ['fuck', 'fck', 'fuk', 'shit', 'bitch', 'cunt', 'dick', 'cock', 'pussy', 'asshole', 'ass', 'bastard', 'whore', 'slut',
  'twat', 'wank', 'wanker', 'prick', 'dildo', 'jizz', 'cum', 'retard', 'fag', 'faggot', 'nigger', 'nigga', 'kike', 'spic', 'chink', 'tranny', 'rape', 'rapist', 'porn', 'damn'];
const STEMS = ['fuck', 'nigger', 'nigga', 'faggot', 'motherfuck', 'cunt'];          // substring match (f1 + f2)
const SUFFIXES = ['', 's', 'es', 'y', 'ie', 'ies', 'er', 'ers', 'ing', 'in', 'ed', 'head', 'heads', 'face', 'hole', 'holes', 'bag', 'tard', 'wad', 'stain', 'ty'];
const ALLOW = new Set(['niger', 'nigeria', 'nigerian', 'scunthorpe', 'cumin', 'cumulative', 'cummings', 'dickens', 'cocktail', 'cockpit', 'peacock', 'hancock',
  'assassin', 'class', 'pass', 'bass', 'grass', 'mass', 'glass', 'brass', 'shiitake', 'shitake', 'therapist', 'grape', 'drape', 'scrape', 'spice', 'spicy', 'document', 'cucumber', 'circumstance']);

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
    if (f.length < 2 || ALLOW.has(f) || ALLOW.has(cut1(f))) return false;
    const f2 = cut2(f), f1 = cut1(f);
    if (exact2.has(f2) || exact1.has(f1)) return true;
    return stems.some((s) => f2.includes(s)) || stems1.some((s) => f1.includes(s));
  };
}
const defaultMatcher = buildMatcher();

// Spaced-out letters: "f u c k", "f.u.c.k", "f-u-c-k" (3+ single characters) -> candidate words.
const SPACED = /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}@$!][ .\-_*]+){2,}[\p{L}\p{N}@$!](?![\p{L}\p{N}])/gu;

// Replace profane words with `replacement`. Returns { text, hits }.
function filterProfanity(text, { extra = [], replacement = 'beep' } = {}) {
  const isBad = extra.length ? buildMatcher(extra) : defaultMatcher;
  let hits = 0;
  let t = String(text).replace(SPACED, (span) => {
    if (isBad(span.replace(/[ .\-_*]/g, ''))) { hits++; return replacement; }
    return span;
  });
  t = t.replace(/[\p{L}\p{N}@$!|+*'\u20ac]+/gu, (w) => {
    if (isBad(w.replace(/[*']/g, ''))) { hits++; return replacement; }
    // partially censored by the viewer ("f*ck", "sh*t"): never read the asterisk
    if (/\p{L}\*+\p{L}?/u.test(w)) { hits++; return replacement; }
    return w;
  });
  return { text: t, hits };
}
const containsProfanity = (text, extra) => filterProfanity(text, { extra }).hits > 0;

// ---- links ----
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
const DOMAIN_RE = /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:com|net|org|io|gg|tv|co|me|ly|xyz|ru|info|app|dev|link|live|to|be|us|uk|de|fm|sh|cc|biz|online|site|store|shop|click|top)\b(?:\/[^\s]*)?/gi;
function handleLinks(text, mode) {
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
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (stripPrefix && text.toLowerCase().startsWith(stripPrefix)) text = text.slice(stripPrefix.length).trim();
  const l = handleLinks(text, links);
  if (l.skip) return { skip: 'link' };
  text = squash(l.text);
  if (profanity !== 'off') {
    const p = filterProfanity(text, { extra: blockedWords });
    if (p.hits && profanity === 'skip') return { skip: 'profanity' };
    text = p.text;
  }
  text = text.replace(/[*_~`#<>{}[\]\\^]+/g, ' ').replace(/\s+/g, ' ').trim();
  text = truncate(text, maxChars);
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return { skip: 'empty' };
  return { text };
}

module.exports = { prepareSpeech, filterProfanity, containsProfanity, handleLinks, squash, truncate, fold, buildMatcher };
