'use strict';
// Rumble Live Stream API poller (official v1.1 "key-in-URL" JSON endpoint; no webhooks, so we poll).
//
//   URL = https://rumble.com/-livestream-api/get-data?key=<your key>   (per user, stored encrypted; see src/pollers.js)
//   configFromSettings() builds the per-user config; loadConfig(env) is the legacy single-user env form.
//
// Emits (via callbacks supplied by server.js):
//   onRant(rant)  rant = { username, text, amountCents, createdOn }  -> tip alert
//   onChat(chat)  chat = { username, text }  (already filtered/rate limited; only if chat TTS is on)
//
// Payload shape (see README "Rumble connector" for sources + what is unconfirmed):
//   { now, livestreams: [ { id, is_live, title, watching_now, chat: {
//       latest_message, recent_messages[<=50], latest_rant, recent_rants[<=50] } } ] }
//   message = { username, badges, text, created_on }   rant = message + { expires_on, amount_cents, amount_dollars }
// There is NO item id in chats/rants, so de-duplication uses created_on + username + text (+ amount).
//
// Security: the URL contains the secret key (and the response contains your stream_key). Neither is
// ever logged or returned by the status endpoint; every string that leaves this module goes through redact().

const MIN_INTERVAL_MS = 5000;          // 5 s minimum for rumble.com (cocorum says "as defined by Rumble": unconfirmed)
const MIN_INTERVAL_LOOPBACK_MS = 200;  // only for http://127.0.0.1 mock servers
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;
const MAX_BODY_CHARS = 2 * 1024 * 1024;
const STREAM_STATE_TTL_MS = 6 * 3600 * 1000;
const MAX_SEEN_KEYS = 5000;

// ---- redaction ----
function buildRedactor(rawUrl) {
  const secrets = new Set();
  try {
    const u = new URL(rawUrl);
    secrets.add(rawUrl);
    secrets.add(u.href);
    for (const v of u.searchParams.values()) if (v && v.length >= 4) { secrets.add(v); secrets.add(encodeURIComponent(v)); }
    if (u.username) secrets.add(u.username);
    if (u.password) secrets.add(u.password);
  } catch { /* invalid URL: generic patterns below still apply */ }
  const list = [...secrets].filter((s) => s && s.length >= 4).sort((a, b) => b.length - a.length);
  return function redact(input) {
    let s = typeof input === 'string' ? input : String(input);
    for (const secret of list) s = s.split(secret).join('[redacted]');
    s = s.replace(/([?&;]key=)[^&\s"'<>]+/gi, '$1[redacted]');
    s = s.replace(/("?stream_key"?\s*[:=]\s*"?)[^"\s,}&]+/gi, '$1[redacted]');
    return s;
  };
}
// Safe-to-display form of the URL: origin + path, query key masked.
function maskUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}?key=[redacted]`;
  } catch { return '(invalid URL)'; }
}
function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

// ---- text cleaning for chat TTS: mirrors public/overlay.html cleanText() (keep the two in sync) ----
const BAD_WORDS = ['fuck', 'shit', 'bitch', 'asshole', 'cunt', 'dick', 'bastard', 'damn'];
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };
function cleanChatText(text, maxLen, filterOn = true) {
  let t = String(text == null ? '' : text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/https?:\/\/\S+|www\.\S+/gi, 'link');
  if (t.length > maxLen) t = t.slice(0, maxLen - 1).trimEnd() + '\u2026';
  if (filterOn) {
    t = t.replace(/[\p{L}\p{N}@$]+/gu, (w) => {
      const norm = w.toLowerCase().replace(/[013457@$]/g, (c) => LEET[c] || c);
      return BAD_WORDS.some((b) => norm === b || norm === b + 's') ? '*'.repeat(w.length) : w;
    });
  }
  return t;
}

// ---- config from env ----
const truthy = (v) => /^(1|on|true|yes|enabled?)$/i.test(String(v || '').trim());
function loadConfig(env = process.env) {
  const cfg = { url: (env.RUMBLE_API_URL || '').trim(), errors: [] };
  cfg.enabled = !!cfg.url;
  if (cfg.enabled) {
    try {
      const u = new URL(cfg.url);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) {
        cfg.errors.push('RUMBLE_API_URL must be https:// (http:// only allowed for localhost mock servers)');
      }
      cfg.loopback = isLoopback(u.hostname);
    } catch { cfg.errors.push('RUMBLE_API_URL is not a valid URL'); }
  }
  const secs = Number(env.RUMBLE_POLL_INTERVAL_SEC);
  const wanted = Number.isFinite(secs) && secs > 0 ? secs * 1000 : 5000;
  const floor = cfg.loopback ? MIN_INTERVAL_LOOPBACK_MS : MIN_INTERVAL_MS;
  cfg.intervalMs = Math.max(floor, wanted);
  cfg.intervalClamped = wanted < floor;

  const mode = String(env.RUMBLE_CHAT_MODE || 'command').trim().toLowerCase();
  const posInt = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
  cfg.chat = {
    enabled: truthy(env.RUMBLE_CHAT_TTS),                       // default OFF
    mode: mode === 'all' ? 'all' : 'command',                   // command = only "!tts <text>"
    command: (env.RUMBLE_CHAT_COMMAND || '!tts').trim().toLowerCase() || '!tts',
    maxLen: Math.max(10, posInt(env.RUMBLE_CHAT_MAX_LEN, 200)),
    perMinute: posInt(env.RUMBLE_CHAT_RATE_PER_MIN, 6),         // global cap on spoken chat messages / 60 s
    userCooldownMs: posInt(env.RUMBLE_CHAT_USER_COOLDOWN_SEC, 30) * 1000,
    filter: String(env.RUMBLE_CHAT_FILTER || 'on').trim().toLowerCase() !== 'off',
    ignoreUsers: new Set(String(env.RUMBLE_CHAT_IGNORE_USERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  };
  if (mode !== 'all' && mode !== 'command') cfg.errors.push(`RUMBLE_CHAT_MODE "${mode}" unknown; using "command"`);
  return cfg;
}

// Per-user config (multi-user server): URL comes from the user's encrypted settings, chat mode from
// their overlay settings. Same shape as loadConfig(). allowLoopback is for the mock server in dev/tests.
function configFromSettings({ url, chatMode = 'off', maxLen = 200, intervalSec = 5, allowLoopback = false }) {
  const cfg = { url: String(url || '').trim(), errors: [] };
  cfg.enabled = !!cfg.url;
  try {
    const u = new URL(cfg.url);
    cfg.loopback = allowLoopback && isLoopback(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && cfg.loopback)) cfg.errors.push('Rumble API URL must be https://');
  } catch { cfg.errors.push('Rumble API URL is not a valid URL'); }
  const wanted = Number(intervalSec) > 0 ? Number(intervalSec) * 1000 : 5000;
  const floor = cfg.loopback ? MIN_INTERVAL_LOOPBACK_MS : MIN_INTERVAL_MS;
  cfg.intervalMs = Math.max(floor, wanted);
  cfg.intervalClamped = wanted < floor;
  cfg.chat = chatConfig(chatMode, maxLen);
  return cfg;
}
function chatConfig(chatMode, maxLen) {
  return {
    enabled: chatMode === 'command' || chatMode === 'all', mode: chatMode === 'all' ? 'all' : 'command', command: '!tts',
    maxLen: Math.max(10, Number(maxLen) || 200), perMinute: 6, userCooldownMs: 30000, filter: true, ignoreUsers: new Set(),
  };
}

// One-off check when a user saves a key. Never returns or logs the URL/key.
// result: { ok:true, streams, live } | { ok:false, reject:true, error } (key definitely wrong) | { ok:false, reject:false, error } (could not verify)
async function checkRumbleUrl(url, doFetch = globalThis.fetch, timeoutMs = 8000) {
  let res;
  try { res = await doFetch(url, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }); }
  catch { return { ok: false, reject: false, error: 'Could not reach Rumble to check the key right now.' }; }
  let text = ''; try { text = (await res.text()).slice(0, MAX_BODY_CHARS); } catch { /* ignore */ }
  let body = null; try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (res.ok && body && Array.isArray(body.livestreams)) {
    return { ok: true, streams: body.livestreams.length, live: body.livestreams.some((l) => l && l.is_live) };
  }
  const apiError = body && (Array.isArray(body.errors) || body.error);
  if (apiError && [400, 401, 403, 404].includes(res.status)) {
    return { ok: false, reject: true, error: 'Rumble rejected this key (HTTP ' + res.status + '). Copy the Live Stream API URL again from rumble.com/account/livestream-api, or regenerate it there.' };
  }
  if (res.ok) return { ok: false, reject: true, error: 'That URL answered, but not with Rumble Live Stream API data. Copy the URL from rumble.com/account/livestream-api.' };
  return { ok: false, reject: false, error: 'Rumble did not answer normally (HTTP ' + res.status + ').' };
}

// ---- poller ----
function createRumblePoller(opts = {}) {
  const cfg = opts.config || loadConfig();
  const redact = buildRedactor(cfg.url);
  const logger = opts.logger || console;
  const log = (lvl, ...a) => logger[lvl](...['[rumble]', ...a.map((x) => redact(typeof x === 'string' ? x : x instanceof Error ? x.message : JSON.stringify(x)))]);
  const doFetch = opts.fetch || globalThis.fetch;
  const now = opts.now || Date.now;
  const onRant = opts.onRant || (() => {});
  const onChat = opts.onChat || (() => {});
  const onMessage = opts.onMessage || (() => {});   // every new chat message, unfiltered (unified chat feed)
  const onViewers = opts.onViewers || (() => {});   // (sum of watching_now, live) after each successful poll

  const streams = new Map();        // stream id -> { seenRants:Map, seenChat:Map, lastSeen }
  const spokenTimes = [];           // timestamps of chat events emitted (global rate limit)
  const userLast = new Map();       // lowercase username -> last spoken ts
  let baselined = false;
  let timer = null;
  let stopped = true;
  let consecutiveErrors = 0;
  let lastErrorLogged = '';

  const status = {
    enabled: cfg.enabled && cfg.errors.every((e) => !/must be https|not a valid URL/.test(e)),
    state: cfg.enabled ? 'idle' : 'disabled',    // disabled | idle | live | not_live | error
    url: cfg.enabled ? maskUrl(cfg.url) : null,
    intervalMs: cfg.intervalMs,
    lastPollAt: null, lastSuccessAt: null, lastError: null, lastHttpStatus: null,
    consecutiveErrors: 0, nextPollAt: null, polls: 0, baselined: false,
    live: false, streams: [],
    counters: { rantsEmitted: 0, chatEmitted: 0, chatSkipped: { notEnabled: 0, noCommand: 0, empty: 0, ignoredUser: 0, userCooldown: 0, rateLimit: 0, rantDuplicate: 0 }, errors: 0 },
  };

  const keyOf = (it, rant) => `${it.created_on || ''}\u0000${it.username || ''}\u0000${it.text || ''}${rant ? '\u0000' + (it.amount_cents ?? it.amount_dollars ?? '') : ''}`;
  const ts = (it) => { const t = Date.parse(it && it.created_on); return Number.isFinite(t) ? t : 0; };

  // Union of recent_* and latest_* (latest_* is normally already inside recent_*).
  function collect(recent, latest, rant) {
    const out = [];
    if (Array.isArray(recent)) for (const it of recent) if (it && typeof it === 'object') out.push(it);
    if (latest && typeof latest === 'object' && !Array.isArray(latest) && (latest.username || latest.text)) {
      const k = keyOf(latest, rant);
      if (!out.some((x) => keyOf(x, rant) === k)) out.push(latest);
    }
    return out;
  }
  // Returns the items not seen before. Multiset-aware: two identical items in one window count twice.
  // `seen` maps key -> highest count ever observed, so an item that flickers out of a response is not replayed.
  function diff(items, seen, rant) {
    const cur = new Map(); const fresh = [];
    for (const it of items) {
      const k = keyOf(it, rant);
      const n = (cur.get(k) || 0) + 1; cur.set(k, n);
      if (n > (seen.get(k) || 0)) fresh.push(it);
    }
    for (const [k, n] of cur) { if (n > (seen.get(k) || 0)) { seen.delete(k); seen.set(k, n); } }
    while (seen.size > MAX_SEEN_KEYS) seen.delete(seen.keys().next().value);
    return fresh.sort((a, b) => ts(a) - ts(b));
  }

  function chatDecision(msg, rantKeys) {
    const c = cfg.chat; const sk = status.counters.chatSkipped; const t = now();
    if (!c.enabled) { sk.notEnabled++; return null; }
    const user = String(msg.username || '').trim();
    if (!user) { sk.empty++; return null; }
    if (c.ignoreUsers.has(user.toLowerCase())) { sk.ignoredUser++; return null; }
    if (rantKeys.has(keyOf(msg, false))) { sk.rantDuplicate++; return null; }
    let text = String(msg.text == null ? '' : msg.text).trim();
    if (c.mode === 'command') {
      const lower = text.toLowerCase();
      if (!(lower === c.command || lower.startsWith(c.command) && /\s/.test(text.charAt(c.command.length)))) { sk.noCommand++; return null; }
      text = text.slice(c.command.length).trim();
    }
    text = cleanChatText(text, c.maxLen, c.filter);
    if (!text || /^[*\s\u2026]*$/.test(text)) { sk.empty++; return null; }
    const last = userLast.get(user.toLowerCase());
    if (last !== undefined && t - last < c.userCooldownMs) { sk.userCooldown++; return null; }
    while (spokenTimes.length && t - spokenTimes[0] > 60000) spokenTimes.shift();
    if (spokenTimes.length >= c.perMinute) { sk.rateLimit++; return null; }
    spokenTimes.push(t); userLast.set(user.toLowerCase(), t);
    if (userLast.size > 2000) for (const [u, v] of userLast) if (t - v > 3600e3) userLast.delete(u);
    return { username: user.slice(0, 40), text };
  }

  function processResponse(json) {
    if (!json || typeof json !== 'object' || !Array.isArray(json.livestreams)) {
      throw new Error('unexpected response shape (no "livestreams" array) - is this the Live Stream API URL?');
    }
    // channel/profile audience (tip page counters): followers.num_followers, subscribers.num_subscribers
    const cnt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
    status.audience = { followers: cnt(json.followers && json.followers.num_followers), subs: cnt(json.subscribers && json.subscribers.num_subscribers), at: now() };
    const t = now();
    const liveInfo = [];
    const emitRants = []; const emitChat = [];
    for (const ls of json.livestreams) {
      if (!ls || typeof ls !== 'object' || ls.is_live !== true) continue;   // only a positive is_live counts as live
      const id = String(ls.id == null ? 'unknown' : ls.id);
      let st = streams.get(id);
      const isNew = !st;
      if (!st) { st = { seenRants: new Map(), seenChat: new Map(), lastSeen: t }; streams.set(id, st); }
      st.lastSeen = t;
      liveInfo.push({ id, title: typeof ls.title === 'string' ? ls.title.slice(0, 120) : null, watchingNow: Number.isFinite(ls.watching_now) ? ls.watching_now : null });
      const chat = ls.chat && typeof ls.chat === 'object' ? ls.chat : {};
      const rants = diff(collect(chat.recent_rants, chat.latest_rant, true), st.seenRants, true);
      const msgs = diff(collect(chat.recent_messages, chat.latest_message, false), st.seenChat, false);
      if (!baselined) continue;                       // first successful poll: remember history, emit nothing
      if (isNew) log('info', `stream ${id} went live; processing its items`);
      for (const r of rants) emitRants.push(r);
      const rantKeys = new Set(collect(chat.recent_rants, chat.latest_rant, true).map((r) => keyOf(r, false)));
      for (const m of msgs) emitChat.push({ m, rantKeys });
    }
    for (const [id, st] of streams) if (t - st.lastSeen > STREAM_STATE_TTL_MS) streams.delete(id);

    if (!baselined) {
      baselined = true; status.baselined = true;
      log('info', `first poll: skipped existing history (${[...streams.values()].reduce((n, s) => n + s.seenRants.size + s.seenChat.size, 0)} item keys); only new items will be emitted`);
    }
    status.live = liveInfo.length > 0; status.streams = liveInfo;
    status.state = status.live ? 'live' : 'not_live';

    for (const r of emitRants) {
      const cents = Number.isFinite(Number(r.amount_cents)) ? Number(r.amount_cents)
        : Number.isFinite(Number(r.amount_dollars)) ? Math.round(Number(r.amount_dollars) * 100) : NaN;
      if (!Number.isFinite(cents) || cents < 0) { log('warn', 'rant without a usable amount ignored'); continue; }
      try { onRant({ username: String(r.username || 'Anonymous'), text: String(r.text == null ? '' : r.text), amountCents: cents, createdOn: r.created_on || null }); status.counters.rantsEmitted++; }
      catch (e) { log('error', 'onRant handler failed:', e); }
    }
    const watching = liveInfo.reduce((n, l) => n + (l.watchingNow || 0), 0);
    try { onViewers(watching, status.live); } catch (e) { log('error', 'onViewers handler failed:', e); }
    for (const { m, rantKeys } of emitChat) {
      try { onMessage({ username: String(m.username || ''), badges: m.badges, text: String(m.text == null ? '' : m.text), created_on: m.created_on || null }); } catch (e) { log('error', 'onMessage handler failed:', e); }
      const c = chatDecision(m, rantKeys);
      if (!c) continue;
      try { onChat(c); status.counters.chatEmitted++; } catch (e) { log('error', 'onChat handler failed:', e); }
    }
  }

  async function fetchJson() {
    const res = await doFetch(cfg.url, {
      headers: { Accept: 'application/json', 'User-Agent': 'off-brand-stream-tools/0.1' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',      // user-supplied URL: never follow redirects to other hosts (SSRF)
    });
    status.lastHttpStatus = res.status;
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}${res.status === 401 || res.status === 403 || res.status === 404 ? ' (key rejected/reset? regenerate at rumble.com/account/livestream-api)' : ''}`);
      err.httpStatus = res.status;
      err.retryAfter = Number(res.headers.get('retry-after'));
      throw err;
    }
    const body = await res.text();
    if (body.length > MAX_BODY_CHARS) throw new Error('response too large');
    try { return JSON.parse(body); } catch { throw new Error('response is not valid JSON'); }
  }

  async function pollOnce() {
    status.lastPollAt = now(); status.polls++;
    try {
      processResponse(await fetchJson());
      if (consecutiveErrors > 0) log('info', `recovered after ${consecutiveErrors} failed poll(s)`);
      consecutiveErrors = 0; lastErrorLogged = '';
      status.consecutiveErrors = 0; status.lastError = null; status.lastSuccessAt = now();
      return cfg.intervalMs;
    } catch (e) {
      consecutiveErrors++; status.consecutiveErrors = consecutiveErrors; status.counters.errors++;
      status.state = 'error';
      // unknown is not live: never keep showing LIVE from an old successful poll
      if (status.live) { status.live = false; status.streams = []; try { onViewers(0, false); } catch { /* ignore */ } }
      const name = e && e.name === 'TimeoutError' ? 'request timed out' : (e && e.message) || 'error';
      const cause = e && e.cause && (e.cause.code || e.cause.message) ? ` (${e.cause.code || e.cause.message})` : '';
      const msg = redact(`${name}${cause}`);
      status.lastError = msg;
      if (msg !== lastErrorLogged || consecutiveErrors % 20 === 0) { log('warn', `poll failed: ${msg} (attempt ${consecutiveErrors})`); lastErrorLogged = msg; }
      let delay = Math.min(MAX_BACKOFF_MS, cfg.intervalMs * 2 ** Math.min(consecutiveErrors, 8));
      if (e && e.httpStatus === 429 && Number.isFinite(e.retryAfter) && e.retryAfter > 0) delay = Math.max(delay, Math.min(600, e.retryAfter) * 1000);
      return delay + Math.floor(Math.random() * delay * 0.1);
    }
  }

  function schedule(delay) {
    if (stopped) return;
    status.nextPollAt = now() + delay;
    timer = setTimeout(async () => { const d = await pollOnce(); schedule(d); }, delay);
  }

  return {
    start() {
      if (!cfg.enabled) { log('info', 'disabled (RUMBLE_API_URL not set)'); return false; }
      for (const e of cfg.errors) log('warn', e);
      if (!status.enabled) { status.state = 'disabled'; status.lastError = cfg.errors.join('; '); return false; }
      if (cfg.intervalClamped) log('warn', `poll interval raised to minimum ${cfg.intervalMs / 1000}s`);
      log('info', `polling ${maskUrl(cfg.url)} every ${cfg.intervalMs / 1000}s; chat TTS ${cfg.chat.enabled ? `ON (${cfg.chat.mode === 'command' ? `command ${cfg.chat.command}` : 'all messages'}, max ${cfg.chat.perMinute}/min)` : 'off'}`);
      stopped = false; schedule(Math.max(0, Number(opts.initialDelayMs) || 0)); return true;
    },
    // live update of chat-TTS settings (no restart, so no re-baselining)
    setChat(chatMode, maxLen) { const c = chatConfig(chatMode, maxLen); Object.assign(cfg.chat, c); },
    stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; },
    pollOnce,                                   // exposed for tests
    getStatus() {
      return {
        ...status, counters: { ...status.counters, chatSkipped: { ...status.counters.chatSkipped } },
        chat: { enabled: cfg.chat.enabled, mode: cfg.chat.mode, command: cfg.chat.command, maxLen: cfg.chat.maxLen, perMinute: cfg.chat.perMinute, userCooldownSec: cfg.chat.userCooldownMs / 1000, filter: cfg.chat.filter },
      };
    },
  };
}

module.exports = { checkRumbleUrl, createRumblePoller, loadConfig, configFromSettings, buildRedactor, maskUrl, cleanChatText };
