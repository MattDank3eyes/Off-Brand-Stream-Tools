'use strict';
// "Monitor by username": read-only watching of a PUBLIC channel, no OAuth and no API key.
//
//   Kick    GET https://kick.com/api/v2/channels/<slug>  (public JSON the kick.com site uses; undocumented, may be
//           blocked by Cloudflare: answered as state "blocked" with backoff, never retried in a tight loop)
//             -> chatroom id, live flag, viewer count, title, followers
//           Kick's public chat websocket (Pusher protocol, app key compiled into kick.com, anonymous public channel
//           chatrooms.<id>.v2) -> ChatMessageEvent (chat) and MessageDeletedEvent (removals). Gift/sub events were
//           not seen reliably on that channel, so they are NOT ingested: full Kick login (webhooks) covers them.
//   Rumble  GET https://rumble.com/c/<name>/livestreams (public channel page, allowed by robots.txt). Its embedded
//           <script type="application/json"> lists the channel's videos with live / livestream_status /
//           watching_now -> live flag, viewer count, title, followers, embed id. Rumble chat lives on a host whose
//           robots.txt disallows everything, so chat and rants need the user's Live Stream API key.
//
// One shared watcher per channel (key platform:channel), however many users monitor it; a global channel cap; a
// single HTTP queue with a minimum gap between requests and at most 2 in flight; one websocket carries up to
// 100 Kick chatrooms. Everything is in memory: fine for the single-instance cloud deployment and the desktop app.
const { parseKickContent, kickPlainText } = require('./emotes');

const UA = 'Mozilla/5.0 (compatible; OffBrandStreamTools/1.0; +https://github.com/MattDank3eyes/Off-Brand-Stream-Tools)';
const MIN = 60e3;
const MAX_BODY = 4 * 1024 * 1024;
const CHANNELS_PER_SOCKET = 100;
// Kick rotated its Pusher app key in 2026 (the old 32cbd69e... key answers 4001 "App key not in this cluster"). The
// current key/cluster is handed out by POST web.kick.com/api/v1/realtime/channels/<channelId>/chat/connection; this
// default is just the last known value, refreshed from that endpoint automatically on a 4001.
const pusherUrlFor = (key, cluster) => `wss://ws-${cluster}.pusher.com/app/${key}?protocol=7&client=js&version=8.5.0&flash=false`;
const DEFAULT_PUSHER = pusherUrlFor('34bf7a0ff419a2a775b9', 'us2');

// ------------------------------------------------------------------ input validation (strict)
function parseKickChannel(input) {
  let s = String(input == null ? '' : input).trim();
  const m = /^(?:https?:\/\/)?(?:www\.)?kick\.com\/([^/?#\s]+)\/?(?:[?#]\S*)?$/i.exec(s);
  if (m) s = m[1];
  s = s.replace(/^@/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,24}$/.test(s)) return { error: 'Kick username: 3-25 letters, digits, "_" or "-" (or paste your kick.com/name link).' };
  return { value: s.toLowerCase() };
}
function parseRumbleChannel(input) {
  const s = String(input == null ? '' : input).trim();
  let kind = 'c', name = s.replace(/^@/, '');
  const m = /^(?:https?:\/\/)?(?:www\.)?rumble\.com\/(c|user)\/([^/?#\s]+)(?:[/?#]\S*)?$/i.exec(s) || /^(c|user)\/([^/?#\s]+)$/i.exec(s);
  if (m) { kind = m[1].toLowerCase(); name = m[2]; }
  else if (/^(?:https?:\/\/)?(?:www\.)?rumble\.com\//i.test(s)) return { error: 'Rumble channel: use your channel link (rumble.com/c/YourName or rumble.com/user/YourName) or just the name.' };
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(name)) return { error: 'Rumble channel name: up to 60 letters, digits, "_" or "-" (or paste rumble.com/c/YourName).' };
  return { value: `${kind}/${name}` };
}
function parseXHandle(input) {
  let s = String(input == null ? '' : input).trim();
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/([^/?#\s]+)\/?(?:[?#]\S*)?$/i.exec(s);
  if (m) s = m[1];
  s = s.replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(s)) return { error: 'X username: 1-15 letters, digits or "_" (with or without @).' };
  return { value: s };
}
const PARSERS = { kick: parseKickChannel, rumble: parseRumbleChannel, x: parseXHandle };
const parseChannel = (platform, input) => (PARSERS[platform] ? PARSERS[platform](input) : { error: 'Unknown platform.' });
const channelUrl = (platform, ch) => (platform === 'kick' ? `https://kick.com/${ch}` : platform === 'rumble' ? `https://rumble.com/${ch}` : platform === 'x' ? `https://x.com/${ch}` : '');

// ------------------------------------------------------------------ payload parsing
function kickPusherMessage(d) {
  if (!d || typeof d !== 'object' || typeof d.content !== 'string' || !d.id) return null;
  const s = d.sender && typeof d.sender === 'object' ? d.sender : {}; const idn = s.identity && typeof s.identity === 'object' ? s.identity : {};
  return {
    platform: 'kick', id: String(d.id).slice(0, 128), user: String(s.slug || s.username || '').toLowerCase(), displayName: s.username,
    userId: s.id, color: idn.color, badges: Array.isArray(idn.badges) ? idn.badges : [],
    text: kickPlainText(d.content), fragments: parseKickContent(d.content), ts: Date.parse(d.created_at) || Date.now(), kind: 'chat',
  };
}
const safeImg = (u, hosts) => { try { const x = new URL(String(u)); return x.protocol === 'https:' && hosts.some((h) => x.hostname === h || x.hostname.endsWith('.' + h)) ? x.href : null; } catch { return null; } };
const nonNeg = (v) => { const n = Math.floor(Number(v)); return Number.isSafeInteger(n) && n >= 0 ? n : null; };

function parseKickChannelJson(d) {
  if (!d || typeof d !== 'object' || !d.chatroom || !Number.isSafeInteger(Number(d.chatroom.id))) return null;
  const ls = d.livestream && typeof d.livestream === 'object' ? d.livestream : null;
  const live = !!(ls && ls.is_live === true);
  return {
    chatroomId: Number(d.chatroom.id), channelId: nonNeg(d.id), broadcasterUserId: nonNeg(d.user_id), slug: String(d.slug || '').slice(0, 25),
    username: String((d.user && d.user.username) || d.slug || '').slice(0, 64), followers: nonNeg(d.followers_count),
    live, viewers: live ? nonNeg(ls.viewer_count) || 0 : 0, title: live ? String(ls.session_title || '').slice(0, 140) : '',
    thumbnail: ls && ls.thumbnail ? safeImg(ls.thumbnail.url || ls.thumbnail.src, ['kick.com', 'live-video.net']) : null,
    avatar: d.user ? safeImg(d.user.profile_pic, ['kick.com']) : null,
  };
}

// Rumble channel page -> { found, name, followers, live, viewers, title, embedId, thumbnail }
function parseRumbleChannelPage(html, path) {
  const out = { found: false, name: '', followers: null, live: false, viewers: 0, title: '', embedId: null, thumbnail: null, url: '' };
  const want = '/' + String(path).toLowerCase();
  const re = /<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
  let m; const videos = [];
  const walk = (x, depth) => {
    if (!x || typeof x !== 'object' || depth > 8 || videos.length > 500) return;
    if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return; }
    if (x.object_type === 'video' && x.by && typeof x.by === 'object') videos.push(x);
    for (const k of ['items', 'videos', 'data', 'results', 'sections', 'content']) if (x[k] && typeof x[k] === 'object') walk(x[k], depth + 1);
  };
  while ((m = re.exec(String(html))) && videos.length <= 500) { try { walk(JSON.parse(m[1].trim()), 0); } catch { /* not JSON */ } }
  for (const v of videos) {
    const rel = String(v.by.relative_url || '').toLowerCase();
    if (rel !== want) continue;
    out.found = true;
    if (!out.name) out.name = String(v.by.name || v.by.title || '').slice(0, 80);
    if (out.followers === null) out.followers = nonNeg(v.by.followers);
    if (v.live === true && Number(v.livestream_status) === 2) {
      const n = nonNeg(v.watching_now) || 0;
      if (!out.live || n > out.viewers) {
        out.live = true; out.viewers = n; out.title = String(v.title || '').slice(0, 140);
        out.embedId = Number.isSafeInteger(Number(v.id)) && Number(v.id) > 0 ? 'v' + Number(v.id).toString(36) : null;
        out.thumbnail = safeImg(v.thumb, ['rumble.cloud', 'rumble.com']);
        out.url = /^https:\/\/rumble\.com\/[A-Za-z0-9._~\/-]+\.html$/.test(String(v.url || '')) ? v.url : '';
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ Pusher (Kick public chat)
function createPusherConn({ url, WebSocketImpl, log, onEvent, onState, onKeyRejected = () => {}, timers = { setTimeout, clearTimeout } }) {
  const chans = new Set(); const subscribed = new Set();
  let soon = false, ws = null, state = 'idle', attempts = 0, retry = null, idle = null, pongWait = null, closed = false, activityMs = 120e3, lastError = null;
  const unref = (t) => { if (t && t.unref) t.unref(); return t; };
  const send = (o) => { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(o)); } catch { /* ignore */ } } };
  const setState = (s) => { if (state !== s) { state = s; try { onState(); } catch { /* ignore */ } } };
  function armIdle() {
    if (idle) timers.clearTimeout(idle); if (pongWait) { timers.clearTimeout(pongWait); pongWait = null; }
    idle = unref(timers.setTimeout(() => {
      send({ event: 'pusher:ping', data: {} });
      pongWait = unref(timers.setTimeout(() => { lastError = 'no answer to ping'; try { ws && ws.terminate(); } catch { /* ignore */ } }, 30e3));
    }, activityMs));
  }
  function clearAll() { for (const t of [retry, idle, pongWait]) if (t) timers.clearTimeout(t); retry = idle = pongWait = null; }
  function schedule(delay) {
    if (closed || !chans.size || retry) return;
    setState('reconnecting');
    retry = unref(timers.setTimeout(() => { retry = null; open(); }, delay));
  }
  function open() {
    if (closed || ws || !chans.size) return;
    setState(attempts ? 'reconnecting' : 'connecting');
    let sock;
    try { sock = new WebSocketImpl(typeof url === 'function' ? url() : url, { headers: { Origin: 'https://kick.com', 'User-Agent': UA }, handshakeTimeout: 15000, maxPayload: 512 * 1024 }); }
    catch (e) { lastError = e.message; attempts++; return schedule(Math.min(60e3, 1000 * 2 ** attempts)); }
    ws = sock; subscribed.clear();
    let fatalPause = 0;
    sock.on('message', (d) => {
      armIdle();
      let j; try { j = JSON.parse(d.toString()); } catch { return; }
      if (!j || typeof j.event !== 'string') return;
      if (j.event === 'pusher:connection_established') {
        try { const a = Number(JSON.parse(j.data).activity_timeout); if (a >= 10 && a <= 600) activityMs = a * 1000; } catch { /* keep */ }
        attempts = 0; lastError = null; setState('connected');
        for (const c of chans) send({ event: 'pusher:subscribe', data: { auth: '', channel: c } });
      } else if (j.event === 'pusher:ping') send({ event: 'pusher:pong', data: {} });
      else if (j.event === 'pusher:error') {
        let e = {}; try { e = typeof j.data === 'string' ? JSON.parse(j.data) : (j.data || {}); } catch { /* ignore */ }
        lastError = `Kick chat socket error ${e.code || ''} ${String(e.message || '').slice(0, 120)}`.trim();
        if (e.code >= 4000 && e.code < 4100) fatalPause = 10 * MIN;   // Pusher protocol: do not reconnect right away
        if (Number(e.code) === 4001) { try { onKeyRejected(); } catch { /* ignore */ } }   // app key rotated: fetch the current one
      } else if (j.event === 'pusher_internal:subscription_succeeded' && j.channel) { subscribed.add(j.channel); onEvent(j.channel, 'subscribed'); }
      else if (j.channel && chans.has(j.channel)) {
        let data = j.data; if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
        onEvent(j.channel, j.event, data);
      }
    });
    sock.on('error', (e) => { lastError = String(e.message || e).slice(0, 200); });
    sock.on('unexpected-response', (req, res) => { lastError = `Kick chat socket refused (HTTP ${res.statusCode})`; if (res.statusCode === 403 || res.statusCode === 429) fatalPause = Math.max(fatalPause, 5 * MIN); try { sock.terminate(); } catch { /* ignore */ } });
    sock.on('close', (code) => {
      if (ws === sock) ws = null;
      subscribed.clear(); clearAll();
      if (closed || !chans.size) return setState('idle');
      if (code >= 4000 && code < 4100) fatalPause = Math.max(fatalPause, 10 * MIN);
      if (!lastError) lastError = `Kick chat socket closed (${code})`;
      attempts++;
      const backoff = Math.min(60e3, 1000 * 2 ** Math.min(attempts, 6)) * (0.8 + Math.random() * 0.4);
      if (attempts === 1 || attempts % 10 === 0) log.warn(`[monitor] ${lastError}; reconnect #${attempts}`);
      const delay = soon ? 1000 : Math.max(fatalPause, backoff); soon = false;
      schedule(delay);
    });
  }
  return {
    get size() { return chans.size; },
    has: (c) => chans.has(c),
    isSubscribed: (c) => subscribed.has(c),
    state: () => state, lastError: () => lastError,
    reconnectNow() { if (closed || !chans.size) return; if (ws) { soon = true; return; } if (retry) { timers.clearTimeout(retry); retry = null; } attempts = 0; open(); },
    subscribe(c) { if (chans.has(c)) return; chans.add(c); if (state === 'connected') send({ event: 'pusher:subscribe', data: { auth: '', channel: c } }); else open(); },
    unsubscribe(c) {
      if (!chans.delete(c)) return;
      subscribed.delete(c);
      if (state === 'connected') send({ event: 'pusher:unsubscribe', data: { channel: c } });
      if (!chans.size) { clearAll(); const s = ws; ws = null; if (s) { try { s.close(1000); } catch { /* ignore */ } } setState('idle'); }
    },
    close() { closed = true; chans.clear(); clearAll(); if (ws) { try { ws.terminate(); } catch { /* ignore */ } ws = null; } },
  };
}

// ------------------------------------------------------------------ the shared watcher
function createMonitorHub({
  log = { info() {}, warn() {}, error() {} }, fetchImpl = globalThis.fetch, WebSocketImpl = require('ws'),
  kickWebBase = 'https://kick.com', kickRealtimeBase = 'https://web.kick.com', pusherUrl = DEFAULT_PUSHER, rumbleBase = 'https://rumble.com',
  kickPollMs = 60e3, rumblePollMs = 120e3, minGapMs = 1000, maxConcurrent = 2, maxChannels = 300, timeoutMs = 15000,
  timers = { setTimeout, clearTimeout },
} = {}) {
  const entries = new Map();          // key -> entry
  const byChannelName = new Map();    // pusher channel name -> entry
  const conns = [];
  let closed = false;
  const unref = (t) => { if (t && t.unref) t.unref(); return t; };

  // ---- one HTTP queue for every outbound request (rate limit + concurrency cap)
  const queue = []; let busy = 0, lastAt = 0, pumpTimer = null;
  const counters = { requests: 0, blocked: 0, errors: 0 };
  function http(url, headers) { return new Promise((resolve, reject) => { queue.push({ url, headers, resolve, reject }); pump(); }); }
  function pump() {
    if (closed || busy >= maxConcurrent || !queue.length) return;
    const wait = lastAt + minGapMs - Date.now();
    if (wait > 0) { if (!pumpTimer) pumpTimer = unref(timers.setTimeout(() => { pumpTimer = null; pump(); }, wait)); return; }
    const job = queue.shift(); busy++; lastAt = Date.now(); counters.requests++;
    (async () => {
      const res = await fetchImpl(job.url, { headers: { 'User-Agent': UA, ...job.headers }, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      return { status: res.status, ok: res.ok, type: String(res.headers.get('content-type') || ''), retryAfter: Number(res.headers.get('retry-after')) || 0, cf: !!res.headers.get('cf-ray') || /cloudflare/i.test(String(res.headers.get('server') || '')), text: text.length > MAX_BODY ? '' : text, tooLarge: text.length > MAX_BODY };
    })().then(job.resolve, job.reject).finally(() => { busy--; pump(); });
    pump();
  }

  // ---- Kick chat sockets
  let curPusherUrl = pusherUrl, keyRefresh = null, lastKeyRefreshAt = 0;
  function refreshPusherKey() {
    if (keyRefresh || closed || Date.now() - lastKeyRefreshAt < 5 * MIN) return keyRefresh;
    lastKeyRefreshAt = Date.now();
    const e = [...entries.values()].find((x) => x.platform === 'kick' && x.info.channelId);
    if (!e) return null;
    keyRefresh = (async () => {
      const id = `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
      const res = await fetchImpl(`${kickRealtimeBase}/api/v1/realtime/channels/${e.info.channelId}/chat/connection`, {
        method: 'POST', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json', Origin: 'https://kick.com' },
        body: JSON.stringify({ client: { id, type: 'web' }, capabilities: { accepted_providers: [{ provider: 'pusher' }] } }),
      });
      const j = await res.json().catch(() => null);
      const conn = j && j.data && Array.isArray(j.data.connections) ? j.data.connections.find((c) => c && c.provider === 'pusher') : null;
      const c = conn && conn.credentials;
      if (!c || !/^[a-f0-9]{16,40}$/i.test(String(c.app_key)) || !/^[a-z0-9-]{2,20}$/i.test(String(c.cluster))) throw new Error(`no pusher credentials (HTTP ${res.status})`);
      const next = pusherUrlFor(String(c.app_key), String(c.cluster));
      if (next !== curPusherUrl) { curPusherUrl = next; log.info(`[monitor] Kick chat key refreshed (cluster ${c.cluster})`); }
      for (const k of conns) k.reconnectNow();
      return true;
    })().catch((err) => { log.warn('[monitor] Kick chat key refresh failed: ' + err.message); return false; }).finally(() => { keyRefresh = null; });
    return keyRefresh;
  }
  function connFor(name) {
    for (const c of conns) if (c.has(name)) return c;
    let c = conns.find((x) => x.size < CHANNELS_PER_SOCKET);
    if (!c) {
      c = createPusherConn({ url: () => curPusherUrl, onKeyRejected: refreshPusherKey, WebSocketImpl, log, timers, onEvent: dispatch, onState: () => { for (const e of entries.values()) if (e.chatName && c.has(e.chatName)) notify(e); } });
      conns.push(c);
    }
    return c;
  }
  function dispatch(channel, event, data) {
    const e = byChannelName.get(channel); if (!e) return;
    if (event === 'subscribed') { e.chatError = null; return notify(e); }
    if (event === 'App\\Events\\ChatMessageEvent') {
      const msg = kickPusherMessage(data); if (!msg) return;
      e.lastMessageAt = Date.now(); e.messages++;
      for (const s of e.subs) { try { s.onMessage && s.onMessage(msg); } catch (err) { log.warn('[monitor] subscriber failed: ' + err.message); } }
    } else if (event === 'App\\Events\\MessageDeletedEvent') {
      const id = data && data.message && data.message.id;
      if (id) for (const s of e.subs) { try { s.onDelete && s.onDelete(String(id).slice(0, 128)); } catch { /* ignore */ } }
    }
  }
  function ensureChat(e) {
    if (e.platform !== 'kick' || !e.info.chatroomId || closed) return;
    const name = `chatrooms.${e.info.chatroomId}.v2`;
    if (e.chatName === name) return;
    dropChat(e);
    e.chatName = name; byChannelName.set(name, e);
    connFor(name).subscribe(name);
  }
  function dropChat(e) {
    if (!e.chatName) return;
    for (const c of conns) c.unsubscribe(e.chatName);
    byChannelName.delete(e.chatName); e.chatName = null;
  }
  function chatState(e) {
    if (e.platform !== 'kick') return 'unavailable';
    if (!e.chatName) return e.state === 'connecting' ? 'connecting' : 'off';
    const c = conns.find((x) => x.has(e.chatName));
    if (!c) return 'off';
    if (c.state() === 'connected') return c.isSubscribed(e.chatName) ? 'connected' : 'connecting';
    return c.state() === 'idle' ? 'connecting' : c.state();
  }

  // ---- polling
  function notify(e) {
    const st = statusOf(e);
    for (const s of e.subs) { try { s.onStatus && s.onStatus(st); } catch { /* ignore */ } }
  }
  function schedule(e, ms) {
    if (e.timer) timers.clearTimeout(e.timer);
    if (closed || !entries.has(e.key)) return;
    e.nextCheckAt = Date.now() + ms;
    e.timer = unref(timers.setTimeout(() => { e.timer = null; poll(e).catch((err) => log.warn('[monitor] poll failed: ' + err.message)); }, ms));
  }
  const jitter = (ms) => Math.round(ms * (0.9 + Math.random() * 0.2));
  function failed(e, state, message, retryMs) {
    e.fails++; e.state = state; e.lastError = message;
    if (state === 'blocked') counters.blocked++; else if (state === 'error') counters.errors++;
    if (e.fails === 1 || e.fails % 10 === 0) log.warn(`[monitor] ${e.key}: ${message}`);
    notify(e);
    schedule(e, retryMs);
  }
  const backoff = (e, base) => Math.min(30 * MIN, base * 2 ** Math.min(e.fails, 5));
  function setInfo(e, info) {
    const before = JSON.stringify([e.info.live, e.info.viewers]);
    e.info = { ...e.info, ...info, checkedAt: Date.now() };
    e.fails = 0; e.lastError = null; e.state = e.info.live ? 'live' : 'offline';
    const pub = publicInfo(e);
    for (const s of e.subs) { try { s.onInfo && s.onInfo(pub); } catch (err) { log.warn('[monitor] subscriber failed: ' + err.message); } }
    if (before !== JSON.stringify([e.info.live, e.info.viewers]) || e.subs.size) notify(e);
  }

  async function poll(e) {
    if (closed || !entries.has(e.key)) return;
    let r;
    if (e.platform === 'kick') {
      try { r = await http(`${kickWebBase}/api/v2/channels/${encodeURIComponent(e.slug)}`, { Accept: 'application/json' }); }
      catch (err) { return failed(e, 'error', `Kick did not answer (${err.name === 'TimeoutError' ? 'timed out' : (err.cause && err.cause.code) || err.message})`, backoff(e, MIN)); }
      if (!entries.has(e.key)) return;
      if (r.status === 404) {
        if (e.slug.includes('_') && !e.triedDash) { e.triedDash = true; e.slug = e.slug.replace(/_/g, '-'); return schedule(e, 0); }
        return failed(e, 'not_found', `No Kick channel called "${e.channel}". Check the spelling (it is the part after kick.com/).`, 30 * MIN);
      }
      let data = null;
      if (r.ok && /json/i.test(r.type)) { try { data = JSON.parse(r.text); } catch { data = null; } }
      const info = data && parseKickChannelJson(data);
      if (!info) {
        const blocked = r.status === 403 || r.status === 429 || r.status === 503 || (r.ok && !/json/i.test(r.type));
        const wait = Math.max(backoff(e, 2 * MIN), Math.min(30 * MIN, r.retryAfter * 1000));
        if (blocked) return failed(e, 'blocked', `Kick blocked this server's request (HTTP ${r.status}${r.cf ? ', Cloudflare' : ''}). Retrying in ${Math.round(wait / MIN)} min.${e.info.chatroomId ? ' Chat keeps running.' : ''}`, wait);
        return failed(e, 'error', `Kick answered HTTP ${r.status}.`, backoff(e, MIN));
      }
      setInfo(e, info);
      ensureChat(e);
      return schedule(e, jitter(kickPollMs));
    }
    // rumble
    try { r = await http(`${rumbleBase}/${e.path.split('/').map(encodeURIComponent).join('/')}/livestreams`, { Accept: 'text/html' }); }
    catch (err) { return failed(e, 'error', `Rumble did not answer (${err.name === 'TimeoutError' ? 'timed out' : (err.cause && err.cause.code) || err.message})`, backoff(e, 2 * MIN)); }
    if (!entries.has(e.key)) return;
    if (r.status === 404) {
      if (e.path.startsWith('c/') && !e.triedUser) { e.triedUser = true; e.path = 'user/' + e.path.slice(2); return schedule(e, 0); }
      return failed(e, 'not_found', `No Rumble channel called "${e.channel.replace(/^(c|user)\//, '')}". Paste your channel link (rumble.com/c/... or rumble.com/user/...).`, 30 * MIN);
    }
    if (!r.ok || r.tooLarge) {
      const blocked = r.status === 403 || r.status === 429 || r.status === 503;
      // Cloudflare 403s do not clear up in minutes: back off hard (15 min doubling to 6 h) instead of polling into it.
      const wait = blocked ? Math.max(Math.min(6 * 60 * MIN, 15 * MIN * 2 ** Math.min(e.fails, 5)), Math.min(6 * 60 * MIN, r.retryAfter * 1000)) : Math.max(backoff(e, 4 * MIN), Math.min(30 * MIN, r.retryAfter * 1000));
      const nice = wait >= 60 * MIN ? `${Math.round(wait / (60 * MIN))} h` : `${Math.round(wait / MIN)} min`;
      return failed(e, blocked ? 'blocked' : 'error', blocked ? `Rumble's website blocks this server (HTTP ${r.status}${r.cf ? ', Cloudflare' : ''}), so the channel page can't be read. Add your Live Stream API key below for live status, viewers and chat. Retrying the page in ${nice}.` : `Rumble answered HTTP ${r.status}.`, wait);
    }
    const p = parseRumbleChannelPage(r.text, e.path);
    setInfo(e, { username: p.name || e.path.split('/')[1], followers: p.followers, live: p.live, viewers: p.viewers, title: p.title, embedId: p.embedId, thumbnail: p.thumbnail, videoUrl: p.url, path: e.path });
    return schedule(e, jitter(rumblePollMs));
  }

  function publicInfo(e) {
    const i = e.info;
    return { platform: e.platform, channel: e.channel, username: i.username || null, live: !!i.live, viewers: i.viewers || 0, title: i.title || '', followers: i.followers ?? null,
      chatroomId: i.chatroomId || null, broadcasterUserId: i.broadcasterUserId || null, slug: e.platform === 'kick' ? (i.slug || e.slug) : null,
      embedId: i.embedId || null, thumbnail: i.thumbnail || null, checkedAt: i.checkedAt || null, path: e.platform === 'rumble' ? e.path : null };
  }
  function statusOf(e) {
    return { ...publicInfo(e), state: e.state, chat: chatState(e), chatError: e.platform === 'kick' && e.chatName ? (conns.find((c) => c.has(e.chatName)) || { lastError: () => null }).lastError() : null,
      lastError: e.lastError, nextCheckAt: e.nextCheckAt || null, lastMessageAt: e.lastMessageAt || null, watchers: e.subs.size, url: channelUrl(e.platform, e.platform === 'rumble' ? e.path : e.channel) };
  }
  function drop(e) {
    if (e.timer) timers.clearTimeout(e.timer);
    dropChat(e); entries.delete(e.key);
  }

  return {
    // sub: { onMessage(msg), onDelete(id), onInfo(info), onStatus(status) }; cached: { chatroomId } from an earlier lookup
    watch(platform, channel, sub = {}, cached = {}) {
      if (platform !== 'kick' && platform !== 'rumble') throw new Error('unsupported platform');
      const v = parseChannel(platform, channel);
      if (v.error) throw new Error(v.error);
      const key = `${platform}:${v.value.toLowerCase()}`;
      let e = entries.get(key);
      if (!e) {
        if (closed || entries.size >= maxChannels) {
          const st = { platform, channel: v.value, state: 'limit', chat: 'off', live: false, viewers: 0, lastError: closed ? 'stopped' : `This server already watches its maximum of ${maxChannels} channels. Try again later or ask the admin to raise MONITOR_MAX_CHANNELS.`, url: channelUrl(platform, v.value) };
          return { stop() {}, status: () => st, info: () => null };
        }
        e = { key, platform, channel: v.value, slug: v.value, path: v.value, subs: new Set(), state: 'connecting', info: {}, fails: 0, timer: null, chatName: null, messages: 0, lastError: null };
        entries.set(key, e);
        if (platform === 'kick' && Number.isSafeInteger(Number(cached.chatroomId)) && Number(cached.chatroomId) > 0) { e.info.chatroomId = Number(cached.chatroomId); ensureChat(e); }
        schedule(e, 0);
      }
      e.subs.add(sub);
      if (e.info.checkedAt && sub.onInfo) { try { sub.onInfo(publicInfo(e)); } catch { /* ignore */ } }
      let stopped = false;
      return {
        stop() { if (stopped) return; stopped = true; e.subs.delete(sub); if (!e.subs.size) drop(e); },
        status: () => statusOf(e),
        info: () => (e.info.checkedAt ? publicInfo(e) : null),
      };
    },
    pusherUrl: () => curPusherUrl, refreshPusherKey,
    stats() { return { channels: entries.size, sockets: conns.filter((c) => c.size).length, queue: queue.length, ...counters, maxChannels }; },
    close() {
      closed = true;
      for (const e of [...entries.values()]) drop(e);
      for (const c of conns) c.close();
      if (pumpTimer) timers.clearTimeout(pumpTimer);
      for (const j of queue.splice(0)) j.reject(new Error('stopped'));
    },
  };
}

module.exports = { createMonitorHub, parseChannel, parseKickChannel, parseRumbleChannel, parseXHandle, kickPusherMessage, parseKickChannelJson, parseRumbleChannelPage, channelUrl, DEFAULT_PUSHER, pusherUrlFor };
