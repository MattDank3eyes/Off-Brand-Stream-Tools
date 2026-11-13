'use strict';
// Chat subsystem entry point. installChat(ctx, env) wires everything into the existing app with a handful of
// hooks instead of edits to shared code:
//   - routes via ctx.addRoutes / ctx.addDynamic; WebSocket paths by wrapping ctx.onUpgrade
//   - Rumble chat + viewer counts via ctx.pollers.setChatSink()
//   - tip priority for chat TTS by wrapping ctx.hub.publish (every tip/alert holds the chat TTS queue)
//   - overlay-token regeneration also drops chat overlay sockets (wraps ctx.hub.disconnectUser)
const crypto = require('crypto');
const { loadChatConfig } = require('./config');
const { openChatStore } = require('./store');
const { createChatHub } = require('./hub');
const { makeMessage } = require('./model');
const { settingsFor, overlaySettings, validateTtsControls } = require('./settings');
const { extractLinks, domainOf } = require('./links');
const { createKickApi } = require('./kick-api');
const { createKeyCache } = require('./kick-webhook');
const { handleKickEvent, broadcasterId } = require('./kick-events');
const { createEngines } = require('./tts/engines');
const { TtsService } = require('./tts/service');
const { RumbleAdapter } = require('./adapters/rumble');
const { KickAdapter } = require('./adapters/kick');
const { KickRelayAdapter } = require('./adapters/kick-relay');
const { XAdapter, AntiSlaveAdapter, TikTokAdapter } = require('./adapters/stubs');
const { TwitchAdapter } = require('./adapters/twitch');
const { YouTubeAdapter } = require('./adapters/youtube');
const { TwitchEvents } = require('./adapters/twitch-events');
const { normalize } = require('../events');
const { createMonitorHub } = require('./monitor');

const AUDIO_TTL_MS = 10 * 60e3;
const AUDIO_PER_USER = 30;
const DEDUPE_MAX = 20000;

function installChat(ctx, env = {}) {
  const { cfg, store, cr, log } = ctx;
  const chatCfg = loadChatConfig(cfg, env);
  const chatStore = openChatStore(store.db);
  const fetchImpl = cfg.fetchImpl || globalThis.fetch;
  const hub = createChatHub({ cfg, log, maxPerUser: chatCfg.maxChatSocketsPerUser });
  const engines = cfg.ttsEngines || createEngines(chatCfg.tts, { fetchImpl });
  const kickApi = createKickApi({ ...chatCfg.kick, fetchImpl });
  const keyCache = createKeyCache({ fetchKey: () => kickApi.publicKey() });
  const relayClients = new Map();     // userId -> Set<ws>   (cloud side of the Kick relay)
  const users = new Map();            // userId -> per-user state
  const seen = new Map();             // Kick-Event-Message-Id -> ts (fast in-memory dedupe; DB is the durable one)
  let running = false;
  const mc = chatCfg.monitor;
  const monitorHub = !mc.enabled ? null : (cfg.monitorHub || createMonitorHub({
    log, fetchImpl, WebSocketImpl: cfg.WebSocketImpl || undefined, kickWebBase: mc.kickWebBase, rumbleBase: mc.rumbleBase,
    ...(mc.pusherUrl ? { pusherUrl: mc.pusherUrl } : {}), kickPollMs: mc.kickPollMs, rumblePollMs: mc.rumblePollMs, maxChannels: mc.maxChannels, minGapMs: mc.minGapMs,
  }));

  const userLog = (uid) => ({
    info: (...a) => log.info(`[user ${uid}]`, ...a), warn: (...a) => log.warn(`[user ${uid}]`, ...a), error: (...a) => log.error(`[user ${uid}]`, ...a),
  });
  const getSettings = (uid) => settingsFor(chatStore, uid);

  // ---------------------------------------------------------------- per-user state
  function ensureUser(uid) {
    let st = users.get(uid);
    if (st) return st;
    if (!store.getUser(uid)) return null;
    st = { uid, adapters: {}, viewers: {}, donors: new Set(), subs: new Set(), audio: new Map(), monitors: {}, seenIds: new Set() };
    users.set(uid, st);
    try { for (const a of store.recentAlerts(uid, 200)) if (a.donor && a.event_type !== 'follow') st.donors.add(String(a.donor).toLowerCase()); } catch { /* ignore */ }
    const base = { userId: uid, log: userLog(uid), onMessage: (m) => ingest(uid, m), onStatus: () => pushStatus(uid) };
    st.adapters.rumble = new RumbleAdapter({ ...base, pollers: ctx.pollers, store, onViewers: (v) => setViewers(uid, 'rumble', v) });
    if (cfg.local && chatCfg.kick.relayUrl && uid === ctx.localUserId) {
      st.adapters.kick = new KickRelayAdapter({
        ...base, relayUrl: chatCfg.kick.relayUrl, relayToken: chatCfg.kick.relayToken, onViewers: (v) => setViewers(uid, 'kick', v),
        verify: (parts) => keyCache.verify(parts), onKickEvent: (type, payload, id) => { if (!dedupe(uid, id)) handleKick(uid, type, payload, id); },
      });
    } else {
      st.adapters.kick = new KickAdapter({ ...base, chatStore, cr, api: kickApi, kickCfg: chatCfg.kick, onViewers: (v) => { setViewers(uid, 'kick', v); relaySend(uid, { type: 'viewers', count: v.count, live: v.live }); } });
    }
    st.adapters.x = new XAdapter({ ...base, xCfg: chatCfg.x });
    st.adapters.antislave = new AntiSlaveAdapter({ ...base });
    const linkOf = (k) => () => { try { return (store.getProfile(uid).links || {})[k] || ''; } catch { return ''; } };
    const twAcct = () => (ctx.twitchAuth && ctx.twitchAuth.account(uid)) || null;
    st.adapters.twitch = new TwitchAdapter({ ...base, getLink: () => linkOf('twitch')() || (twAcct() ? `https://twitch.tv/${twAcct().login}` : ''), connected: () => !!twAcct(), WebSocketImpl: cfg.WebSocketImpl || undefined, ircUrl: chatCfg.twitch.ircUrl });
    st.adapters.youtube = new YouTubeAdapter({ ...base, getLink: linkOf('youtube'), getCreds: () => ctx.youtubeAuth.creds(uid), getMode: () => ctx.youtubeAuth.mode(uid), fetchImpl, apiBase: chatCfg.youtube.apiBase, onViewers: (v) => setViewers(uid, 'youtube', v), onVideo: (vid, startedAt) => { try { if (ctx.clips) ctx.clips.noteVod(uid, 'youtube', vid, startedAt); } catch { /* ignore */ } },
      onAlert: (a, id) => {
        // Super Chats / Super Stickers are donations (always alert, like Bits); memberships follow the sub / gift_sub switches
        if (dedupe(uid, 'yt-' + id)) return;
        if (a.event_type === 'sub' || a.event_type === 'gift_sub') st.subs.add(String(a.donor).toLowerCase()); else if (a.event_type !== 'follow') st.donors.add(String(a.donor).toLowerCase());
        const { event } = normalize({ platform: 'youtube', source: a.source, donor: a.donor, amount: a.amount || 0, currency: a.currency || 'USD', message: a.message, event_type: a.event_type }, {}, cfg.maxMessageLen);
        if (!event) return;
        if (a.event_type !== 'tip') event.count = a.event_type === 'follow' ? 0 : a.count || 1;
        const kinds = getSettings(uid).kickAlerts || {};
        if (a.event_type === 'tip' || kinds[a.event_type]) ctx.hub.publish(uid, event);
        else { const ev = { type: 'tip', ts: Date.now(), ...event }; const aid = store.addAlert(uid, ev); hub.sseSend(uid, 'alert', { id: aid, ts: ev.ts, event_type: ev.event_type, platform: ev.platform, source: ev.source, donor: ev.donor, amount: 0, currency: ev.currency, message: ev.message, count: ev.count || 0, silent: true }); }
      } });
    st.adapters.tiktok = new TikTokAdapter({ ...base });
    st.syncTwitchEvents = () => {
      const on = running && ctx.twitchAuth && ctx.twitchAuth.account(uid);
      if (!on && st.twitchEvents) { st.twitchEvents.stop(); st.twitchEvents = null; if (st.viewers.twitch) { delete st.viewers.twitch; } }
      if (on && !st.twitchEvents) {
        st.twitchEvents = new TwitchEvents({ uid, auth: ctx.twitchAuth, log: userLog(uid), WebSocketImpl: cfg.WebSocketImpl || undefined, fetchImpl, wsUrl: chatCfg.twitch.eventsubUrl, helix: chatCfg.twitch.helixBase,
          onState: () => pushStatus(uid), onViewers: (v) => setViewers(uid, 'twitch', v),
          onAlert: (a, id) => {
            st.adapters.twitch.emitMessage({ platform: 'twitch', id: 'twitch-ev-' + id, user: 'twitch', displayName: 'Twitch', text: a.line, kind: 'event', event: a.event_type, color: '#9146ff' });
            if (a.event_type === 'sub' || a.event_type === 'gift_sub') st.subs.add(String(a.donor).toLowerCase());
            const { event } = normalize({ platform: 'twitch', source: a.bits ? 'bits' : a.event_type === 'follow' ? 'follow' : a.event_type === 'raid' ? 'raid' : 'subscription', donor: a.donor, amount: a.amount || 0, currency: 'USD', message: a.message, event_type: a.event_type }, {}, cfg.maxMessageLen);
            if (!event) return;
            if (!a.bits) event.count = a.count || (a.event_type === 'follow' ? 0 : 1); else event.bits = a.bits;
            const kinds = getSettings(uid).kickAlerts || {};
            if (a.bits || kinds[a.event_type]) ctx.hub.publish(uid, event);
            else { const ev = { type: 'tip', ts: Date.now(), ...event }; store.addAlert(uid, ev); }
          } });
        st.twitchEvents.start();
      }
    };
    if (running) st.syncTwitchEvents();
    st.tts = new TtsService({
      userId: uid, log: userLog(uid), engines,
      getSettings: () => getSettings(uid).tts,
      sink: {
        info() { const ws = hub.ttsSink(uid); return ws ? { connected: true, voices: ws.voices } : { connected: false }; },
        send(obj) {
          if (obj.type === 'tts_cancel') { hub.broadcast(uid, obj, ['chat', 'tts']); return true; }
          const ws = hub.ttsSink(uid); if (!ws) return false;
          st.sinkWs = ws; hub.sendTo(ws, obj); return true;
        },
      },
      synth: (engineId, text, opts) => synthToUrl(uid, engineId, text, opts),
      voiceCommand: (raw) => (ctx.voices ? ctx.voices.commandFor(uid, raw) : null),
      voiceSynth: async (voiceId, text) => storeAudio(uid, await ctx.voices.synthesize(uid, voiceId, text)),
      isDonor: (m) => st.donors.has(String(m.user).toLowerCase()) || st.donors.has(String(m.displayName).toLowerCase()),
      isKnownSub: (m) => st.subs.has(String(m.user).toLowerCase()) || st.subs.has(String(m.displayName).toLowerCase()),
    });
    if (running) { for (const a of Object.values(st.adapters)) a.start().catch(() => {}); syncMonitors(uid); }
    return st;
  }

  // ---------------------------------------------------------------- username monitors (read-only public channels)
  // Same platform entry as full linking: chat goes into the same combined chat/TTS/links/stats, viewers into the same
  // viewer total. Full login wins where both exist (no double chat, no double viewer counts).
  function kickOfficialChat(uid) {
    const st = users.get(uid); if (!st) return false;
    const k = st.adapters.kick;
    if (k instanceof KickRelayAdapter) return k.state === 'connected';
    if (k.state !== 'connected' || !k.subs || !k.subs.ok.includes('chat.message.sent')) return false;
    const acct = k.account && k.account(); if (!acct) return false;
    const mon = st.monitors.kick; const info = mon && mon.handle.info();
    if (info && info.broadcasterUserId) return Number(info.broadcasterUserId) === Number(acct.broadcaster_user_id);
    return !!mon && String(acct.username || '').toLowerCase() === mon.channel;
  }
  function officialViewers(uid, platform) {
    const st = users.get(uid); if (!st) return false;
    if (platform === 'kick') return st.adapters.kick.state === 'connected';
    if (platform === 'rumble') { const p = ctx.pollers.status(uid) || {}; return !!store.getIntegration(uid, 'rumble') && !['error', 'not_configured', 'stopped'].includes(p.state); }
    return false;
  }
  function monitorSub(uid, platform) {
    return {
      onMessage(msg) { if (platform === 'kick' && !kickOfficialChat(uid)) ingest(uid, msg); },
      onDelete(id) { if (platform === 'kick' && !kickOfficialChat(uid)) removeMessage(uid, id); },
      onInfo(info) {
        const st = users.get(uid); if (!st) return;
        const mon = st.monitors[platform];
        if (platform === 'kick' && mon && info.chatroomId && mon.meta.chatroomId !== info.chatroomId) {
          mon.meta = { chatroomId: info.chatroomId, broadcasterUserId: info.broadcasterUserId };
          try { chatStore.setMonitorMeta(uid, platform, mon.channel, mon.meta); } catch { /* ignore */ }
        }
        if (!officialViewers(uid, platform)) setViewers(uid, platform, { count: info.viewers, live: info.live });
      },
      onStatus() { pushStatus(uid); },
    };
  }
  function syncMonitors(uid) {
    const st = users.get(uid); if (!st || !monitorHub || !running) return;
    const rows = chatStore.listMonitors(uid);
    for (const platform of ['kick', 'rumble']) {
      const row = rows[platform]; const cur = st.monitors[platform];
      // Rumble: a working Live Stream API key already gives live status, viewers and chat. The public channel page is
      // often 403'd by Cloudflare for servers, so it is not polled at all while the key is active.
      const viaKey = platform === 'rumble' && officialViewers(uid, 'rumble');
      if (cur && (!row || row.channel !== cur.channel || viaKey)) {
        cur.handle.stop(); delete st.monitors[platform];
        if (!officialViewers(uid, platform) && st.viewers[platform]) { delete st.viewers[platform]; publishViewers(uid); }
      }
      if (row && !st.monitors[platform] && !viaKey) {
        const mon = { channel: row.channel, meta: row.meta || {} };
        try { mon.handle = monitorHub.watch(platform, row.channel, monitorSub(uid, platform), mon.meta); }
        catch (e) { log.warn(`[user ${uid}] [monitor] ${platform}: ${e.message}`); continue; }
        st.monitors[platform] = mon;
      }
    }
    pushStatus(uid);
  }
  function monitorStatus(uid) {
    const st = users.get(uid); const rows = chatStore.listMonitors(uid); const out = {};
    for (const platform of ['kick', 'rumble', 'x']) {
      const row = rows[platform]; if (!row) continue;
      const mon = st && st.monitors[platform];
      if (platform === 'x') out.x = { channel: row.channel, state: 'pending', url: `https://x.com/${row.channel}` };
      else if (platform === 'rumble' && !mon && officialViewers(uid, 'rumble')) {
        const p = ctx.pollers.status(uid) || {}; const v = (st && st.viewers.rumble) || {};
        out.rumble = { channel: row.channel, state: 'api', live: !!p.live, viewers: p.live ? Number(v.count) || 0 : 0, chat: 'off', lastError: null, url: `https://rumble.com/${row.channel}` };
      }
      else if (mon) out[platform] = { ...mon.handle.status(), channel: row.channel, officialChat: platform === 'kick' ? kickOfficialChat(uid) : false };
      else out[platform] = { channel: row.channel, state: monitorHub ? 'connecting' : 'disabled', chat: 'off', live: false, viewers: 0, lastError: monitorHub ? null : 'Username monitoring is turned off on this server (MONITOR_ENABLED=0).' };
    }
    return out;
  }
  // monitor info for other features (tip page player): { live, viewers, slug, embedId, ... } or null
  function monitorInfo(uid, platform) { const st = users.get(uid); const m = st && st.monitors[platform]; return m ? m.handle.info() : null; }
  function setMonitor(uid, platform, channel) {
    if (channel) chatStore.putMonitor(uid, platform, channel); else chatStore.deleteMonitor(uid, platform);
    if (ensureUser(uid)) syncMonitors(uid);
  }

  // ---------------------------------------------------------------- chat flow
  function ingest(uid, input) {
    const msg = makeMessage(input);
    if (!msg) return null;
    const st = ensureUser(uid); if (!st) return null;
    if ((msg.platform === 'kick' || msg.platform === 'x') && msg.kind === 'chat') {        // the same Kick message can arrive by webhook and by the public chat socket; X: webhook + history backfill
      if (st.seenIds.has(msg.id)) return null;
      st.seenIds.add(msg.id);
      if (st.seenIds.size > 2000) st.seenIds.delete(st.seenIds.values().next().value);
    }
    hub.remember(uid, msg);
    if (msg.kind === 'chat' && msg.platform !== 'test') { try { chatStore.countChatMessage(uid, msg.platform); } catch (e) { log.warn('[chat] stats failed:', e.message); } }
    hub.broadcast(uid, { type: 'msg', msg }, ['chat']);
    const emotes = msg.fragments.filter((f) => f.type === 'emote').slice(0, 12);
    if (emotes.length) hub.broadcast(uid, { type: 'emotes', items: emotes.map((e) => ({ name: e.name, url: e.url })) }, ['emotes']);
    const tts = st.tts.consider(msg);
    hub.sseSend(uid, 'msg', { msg, tts: tts.queued ? 'queued' : tts.skipped });
    captureLinks(uid, msg.text, { sender: msg.displayName || msg.user, platform: msg.platform, source: 'chat' });
    if (ctx.hype && msg.kind === 'chat' && msg.platform !== 'test' && /^!clip\b/i.test(String(msg.text || '').trim()) && require('./model').isModerator(msg)) { try { ctx.hype.manual(uid, msg.displayName || msg.user); } catch (e) { log.warn('[clips] !clip failed:', e.message); } }
    if (ctx.hype) { try { ctx.hype.onChat(uid, msg); } catch (e) { log.warn('[hype] failed:', e.message); } }
    if (ctx.viewers) { try { ctx.viewers.onMessage(uid, msg); } catch (e) { log.warn('[viewers] failed:', e.message); } }
    if (ctx.bot) { try { const b = ctx.bot.onMessage(uid, msg); if (b && b.catch) b.catch(() => {}); } catch (e) { log.warn('[bot] failed:', e.message); } }
    return { msg, tts };
  }

  // history backfill (e.g. X chat from before we connected): shown in chat, but no TTS / bot / stats / alerts
  function rememberMessage(uid, input) {
    const msg = makeMessage(input); if (!msg) return null;
    const st = ensureUser(uid); if (!st) return null;
    if (st.seenIds.has(msg.id)) return null; st.seenIds.add(msg.id);
    hub.remember(uid, msg); hub.broadcast(uid, { type: 'msg', msg }, ['chat']); hub.sseSend(uid, 'msg', { msg, tts: 'history' });
    return msg;
  }

  // ---------------------------------------------------------------- link catcher (dashboard "Links")
  const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
  function captureLinks(uid, text, { sender, platform, source }) {
    let urls;
    try { urls = extractLinks(text); } catch { return []; }
    const out = [];
    for (const url of urls) {
      try {
        const row = chatStore.addLink(uid, { url, domain: domainOf(url), sender: clean(sender, 64) || 'unknown', platform: clean(platform, 20).toLowerCase(), source: clean(source, 20).toLowerCase() || 'chat' });
        if (row) { out.push(row); hub.sseSend(uid, 'link', row); }
      } catch (e) { log.warn('[links] store failed:', e.message); }
    }
    return out;
  }

  // ---------------------------------------------------------------- dashboard TTS controls (persisted, pushed live)
  function setTtsControls(uid, body) {
    const v = validateTtsControls(body || {});
    if (v.error) return v;
    const st = ensureUser(uid); if (!st) return { error: 'no user' };
    const s = getSettings(uid);
    Object.assign(s.tts, v.value);
    chatStore.putSettingsRaw(uid, s);
    if (v.value.paused === true) st.tts.pause();
    else if (v.value.paused === false) st.tts.resume();
    st.tts.settingsChanged();
    api.pushConfig(uid);              // overlays get the new rate immediately
    pushStatus(uid);
    return { value: st.tts.status() };
  }
  function removeMessage(uid, msgId) {
    hub.forget(uid, msgId);
    hub.broadcast(uid, { type: 'delete', id: msgId }, ['chat']);
    hub.sseSend(uid, 'delete', { id: msgId });
  }
  const VIEWERS_STALE_MS = 10 * 60e3;
  function viewersPayload(uid) {
    const st = users.get(uid); const platforms = {};
    let total = 0;
    const now = Date.now();
    // a live flag is only trusted while it is fresh: no update from the platform API for VIEWERS_STALE_MS -> offline
    if (st) for (const [p, v] of Object.entries(st.viewers)) { const live = !!v.live && now - (v.updatedAt || 0) < VIEWERS_STALE_MS; platforms[p] = { ...v, live, count: live ? v.count : 0 }; if (!live) delete platforms[p].since; if (live) total += v.count; }
    // X: viewer counts need X Livestream API access, which most accounts don't have yet, so X often never reports.
    // A connected X account still belongs on the viewer widget (shown with no count) instead of silently vanishing.
    if (!platforms.x || !platforms.x.live) {
      let xa = null; try { xa = ctx.xLive && ctx.xLive.access ? ctx.xLive.access(uid) : null; } catch { /* ignore */ }
      if (xa && xa !== 'not_connected' && xa !== 'keys_missing') platforms.x = { ...(platforms.x || {}), count: 0, live: false, connected: true, nocount: true };
    }
    const starts = Object.values(platforms).filter((x) => x.live && x.since).map((x) => x.since);
    return { type: 'viewers', total, platforms, ...(starts.length ? { since: Math.min(...starts) } : {}) };
  }
  // What the widgets actually draw. updatedAt changes on every poll and must not force a redraw.
  function viewerSig(p) {
    const keys = Object.keys(p.platforms).sort();
    return JSON.stringify({
      total: p.total, since: p.since || 0,
      platforms: keys.map((k) => {
        const x = p.platforms[k];
        return [k, x.count, !!x.live, !!x.connected, !!x.nocount, x.since || 0, x.title || '', x.url || ''];
      }),
    });
  }
  function publishViewers(uid) {
    const st = users.get(uid); if (!st) return;
    const p = viewersPayload(uid);
    const sig = viewerSig(p);
    if (st.viewerSig === sig) return;
    st.viewerSig = sig;
    hub.broadcast(uid, p, ['viewers', 'chat']); hub.sseSend(uid, 'viewers', p);
  }
  function setViewers(uid, platform, v) {
    const st = ensureUser(uid); if (!st) return;
    const prev = st.viewers[platform]; const at = v.updatedAt || Date.now();
    // since = when this platform went live (kept while it stays live; studio dashboard uptime)
    const since = v.live ? (v.since || (prev && prev.live && prev.since && at - (prev.updatedAt || 0) < VIEWERS_STALE_MS ? prev.since : at)) : undefined;
    st.viewers[platform] = { count: v.count, live: v.live, updatedAt: at, ...(since ? { since } : {}), ...(v.title ? { title: String(v.title).slice(0, 200) } : {}), ...(v.url ? { url: v.url } : {}) };
    if (v.live) { try { chatStore.notePeakViewers(uid, platform, v.count); } catch (e) { log.warn('[chat] stats failed:', e.message); } }
    publishViewers(uid);
  }
  const pushStatus = (uid) => { if (hub.sseCount(uid)) hub.sseSend(uid, 'status', statusFor(uid)); };

  // ---------------------------------------------------------------- server TTS audio
  async function synthToUrl(uid, engineId, text, opts) {
    const st = ensureUser(uid); const user = store.getUser(uid);
    if (!st || !user) throw new Error('no user');
    return storeAudio(uid, await engines.synthesize(engineId, text, opts));
  }
  // keep synthesized audio in memory for 10 minutes, served at /chat-audio/<overlay token>/<id>
  function storeAudio(uid, { mime, data }) {
    const st = ensureUser(uid); const user = store.getUser(uid);
    if (!st || !user) throw new Error('no user');
    const id = crypto.randomBytes(12).toString('base64url');
    const now = Date.now();
    for (const [k, v] of st.audio) if (v.exp < now) st.audio.delete(k);
    while (st.audio.size >= AUDIO_PER_USER) st.audio.delete(st.audio.keys().next().value);
    st.audio.set(id, { mime, data, exp: now + AUDIO_TTL_MS });
    return `/chat-audio/${user.overlay_token}/${id}`;
  }
  // Tip-alert TTS fallback: the alert overlay asks for server audio when its browser (e.g. some OBS builds) has no voices.
  // Uses the channel's chosen server engine (Chat & TTS settings), else the first one installed (eSpeak NG ships in the image).
  async function alertSpeech(uid, text) {
    const t = (getSettings(uid) || {}).tts || {};
    const id = t.serverEngine && engines.available(t.serverEngine) ? t.serverEngine : engines.firstAvailable();
    if (!id) { const e = new Error('No server TTS engine is installed.'); e.status = 503; throw e; }
    return synthToUrl(uid, id, String(text).slice(0, 300), { rate: t.rate || 1, volume: t.volume || 1 });
  }
  const getAudio = (uid, id) => { const st = users.get(uid); const a = st && st.audio.get(id); return a && a.exp > Date.now() ? a : null; };

  // ---------------------------------------------------------------- Kick events
  function dedupe(uid, messageId) {
    if (!messageId) return false;
    if (seen.has(messageId)) return true;
    seen.set(messageId, Date.now());
    while (seen.size > DEDUPE_MAX) seen.delete(seen.keys().next().value);
    try { return store.markProcessed(uid, ['kick:' + messageId]); } catch { return false; }
  }
  function handleKick(uid, type, payload, messageId) {
    const st = ensureUser(uid); if (!st) return;
    const r = handleKickEvent(type, payload, messageId);
    const kick = st.adapters.kick;
    if (kick.noteEvent) kick.noteEvent(); else kick.lastEventAt = Date.now();
    if (r.subscriber) st.subs.add(r.subscriber.toLowerCase());
    if (r.donor) st.donors.add(r.donor.toLowerCase());
    if (r.live && kick.setLive) kick.setLive(r.live.live);
    // stream ended (official webhook): drop the polled live flag right away instead of waiting for the next viewer poll
    if (r.live && !r.live.live && st.viewers.kick && st.viewers.kick.live) { setViewers(uid, 'kick', { count: 0, live: false }); relaySend(uid, { type: 'viewers', count: 0, live: false }); }
    if (r.message) kick.emitMessage(r.message);
    if (r.alert) {
      // amount stays 0 (KICKs have no documented money value); `count` drives the custom alert rule tiers + {amount}
      const a = r.alert;
      const { event } = normalize({ platform: 'kick', source: a.source, donor: a.donor, amount: 0, currency: 'USD', message: a.message, event_type: a.event_type }, {}, cfg.maxMessageLen);
      if (event) {
        const n = Math.floor(Number(a.event_type === 'kicks' ? a.kicks : a.count));
        event.count = Number.isFinite(n) && n > 0 ? Math.min(n, 1e7) : (a.event_type === 'follow' ? 0 : 1);
        if (a.event_type === 'kicks') event.kicks = event.count;
        if (getSettings(uid).kickAlerts[a.event_type]) ctx.hub.publish(uid, event);
        else {
          // overlay alert switched off for this type (follows are off by default): still recorded for the dashboard
          // events feed and statistics, never sent to the overlay
          const ev = { type: 'tip', ts: Date.now(), ...event };
          const id = store.addAlert(uid, ev);
          hub.sseSend(uid, 'alert', { id, ts: ev.ts, event_type: ev.event_type, platform: ev.platform, source: ev.source, donor: ev.donor, amount: 0, currency: ev.currency, message: ev.message, count: ev.count || 0, silent: true });
        }
      }
    }
  }

  // ---------------------------------------------------------------- relay (cloud side)
  function relaySend(uid, obj) {
    const set = relayClients.get(uid); if (!set) return;
    const data = JSON.stringify(obj);
    for (const ws of set) if (ws.readyState === 1) { try { ws.send(data); } catch { /* ignore */ } }
  }

  // ---------------------------------------------------------------- hooks into the core app
  const origPublish = ctx.hub.publish;
  ctx.hub.publish = function publishWithChatPriority(uid, event) {
    const res = origPublish.call(this, uid, event);
    if (event && event.type !== 'chat' && res && res.id) {   // live events feed on the dashboard (same fields as /api/status recent)
      hub.sseSend(uid, 'alert', { id: res.id, ts: Date.now(), event_type: event.event_type || 'tip', platform: event.platform, source: event.source, donor: event.donor,
        amount: event.amount, currency: event.currency, message: event.message, count: event.count || 0 });
    }
    if (event && event.type !== 'chat') {
      const st = ensureUser(uid);
      if (st) {
        if (event.donor && event.donor !== 'Anonymous') st.donors.add(String(event.donor).toLowerCase());
        if (event.message) captureLinks(uid, event.message, { sender: event.donor || 'Anonymous', platform: event.platform || event.source, source: event.event_type && event.event_type !== 'tip' ? event.event_type : 'tip' });
        if (res && res.delivered) {
          const s = store.getSettings(uid);
          const speech = s.tts_enabled ? 1500 + (String(event.donor || '').length + String(event.message || '').slice(0, s.max_length).length + 20) * 75 : 0;
          st.tts.tipStarted(Math.min(90000, s.hold_ms + speech));
        }
      }
    }
    return res;
  };
  const origDisconnect = ctx.hub.disconnectUser;
  ctx.hub.disconnectUser = function (uid, ...rest) { hub.disconnectUser(uid, ...rest); return origDisconnect.call(this, uid, ...rest); };
  if (ctx.pollers.setChatSink) {
    ctx.pollers.setChatSink({
      message: (uid, raw) => { const st = ensureUser(uid); if (st) st.adapters.rumble.ingest(raw); },
      viewers: (uid, count, live) => { const st = ensureUser(uid); if (st) st.adapters.rumble.viewersUpdate(count, live); },
    });
  }
  // Rumble URL saved/removed in Settings: refresh the adapter state too
  for (const fn of ['syncUser', 'stopUser']) {
    const orig = ctx.pollers[fn];
    ctx.pollers[fn] = function (uid, ...rest) {
      const r = orig.call(this, uid, ...rest);
      const st = users.get(uid);
      if (st && running) { const a = st.adapters.rumble; if (fn === 'stopUser') a.stop().then(() => a.start()).catch(() => {}); else if (a.state !== 'connected') a.refresh().catch(() => {}); }
      if (st && running) setImmediate(() => { try { syncMonitors(uid); } catch { /* ignore */ } });
      return r;
    };
  }

  // ---------------------------------------------------------------- status
  // OAuth scopes this build asks for that the stored Twitch grant lacks (connected before a feature was added -> reconnect)
  function twitchMissingScopes(uid) {
    try { if (ctx.twitchAuth.mode(uid) !== 'oauth') return []; const have = ctx.twitchAuth.scopes(uid); if (!have.length) return []; return require('../twitch-auth').SCOPES.filter((x) => !have.includes(x)); } catch { return []; }
  }
  function statusFor(uid) {
    const st = ensureUser(uid); if (!st) return null;
    const adapters = {};
    for (const [k, a] of Object.entries(st.adapters)) adapters[k] = a.status();
    const tw = st.twitchEvents ? st.twitchEvents.status() : null;
    return { twitchOAuth: !!(ctx.twitchAuth && ctx.twitchAuth.enabled()), twitchAccount: ctx.twitchAuth && ctx.twitchAuth.account(uid) ? { login: ctx.twitchAuth.account(uid).login, mode: ctx.twitchAuth.mode(uid), events: tw, missingScopes: twitchMissingScopes(uid) } : null, ytOAuth: !!(ctx.youtubeAuth && ctx.youtubeAuth.enabled()), ytCanWrite: !!(ctx.youtubeAuth && ctx.youtubeAuth.mode && ctx.youtubeAuth.mode(uid) === 'oauth' && ctx.youtubeAuth.canWrite(uid)), adapters, monitors: monitorStatus(uid), monitorEnabled: !!monitorHub, viewers: viewersPayload(uid), tts: st.tts.status(), overlays: { chat: hub.count(uid, 'chat'), tts: hub.count(uid, 'tts'), viewers: hub.count(uid, 'viewers'), emotes: hub.count(uid, 'emotes'), ttsSink: !!hub.ttsSink(uid) }, engines: engines.list(), kickApp: { enabled: chatCfg.kick.enabled, webhookUrl: chatCfg.kick.webhookUrl, relayClient: !!(cfg.local && chatCfg.kick.relayUrl) }, relayClients: (relayClients.get(uid) || new Set()).size };
  }
  // platforms the multichat filter chips offer: connected adapters + username monitors (X monitor is pending, so not listed)
  // X chat chip: shown once X is connected; state lets the UI badge 'waiting on X' until Livestream access is approved
  function xState(uid) {
    try { const s = ctx.xAuth && ctx.xAuth.state(uid); return s && !['keys_missing', 'not_connected'].includes(s.state) ? s.state : ''; } catch { return ''; }
  }
  function chatPlatforms(uid) {
    const s = statusFor(uid); if (!s) return [];
    const on = new Set();
    for (const [k, a] of Object.entries(s.adapters)) if (['connecting', 'connected', 'reconnecting', 'error'].includes(a.state)) on.add(k);
    for (const [k, m] of Object.entries(s.monitors || {})) if (k !== 'x' && m) on.add(k);
    if (ctx.store.getIntegration && ctx.store.getIntegration(uid, 'rumble')) on.add('rumble');
    if (xState(uid)) on.add('x');
    return require('../platforms').ORDER.filter((k) => on.has(k));
  }
  // Automatic "LIVE" for the public tip page: Rumble poller + Kick (livestream.status.updated webhook / viewer poll).
  function liveStatus(uid) {
    // LIVE only when a platform API positively reported a live stream recently (see viewersPayload staleness)
    const out = { rumble: !!(ctx.pollers.status(uid) || {}).live, kick: false, twitch: false, youtube: false, ...(ctx.xLive && ctx.xLive.access(uid) === 'ok' ? { x: false } : {}) };
    const ps = viewersPayload(uid).platforms;
    for (const p of ['kick', 'rumble', 'twitch', 'x', 'youtube']) if (ps[p] && ps[p].live === true) out[p] = true;
    return out;
  }
  // Read-only public chat for the tip page: real platform chat only, display fields only (no ids of users, badges, mod data)
  function publicChat(uid, after = 0, n = 50) {
    return hub.history(uid).filter((m) => m.kind === 'chat' && m.platform !== 'test' && m.ts > after).slice(-n)
      .map((m) => ({ id: String(m.id), platform: m.platform, name: m.displayName || m.user, color: m.color, text: String(m.text || '').slice(0, 500), ts: m.ts }));
  }
  // compact status for the main dashboard cards (src/routes/pages.js)
  function integrationStatus(uid) {
    const st = ensureUser(uid);
    const k = st ? st.adapters.kick.status() : { state: 'unavailable' };
    const m = monitorStatus(uid);
    return { kick: { state: k.state, lastError: k.lastError, username: k.account ? k.account.username : null }, x: (() => { const x = ctx.xAuth ? ctx.xAuth.state(uid) : null; if (!x || x.state === 'keys_missing' || x.state === 'not_connected' || x.state === 'waiting_approval') return { state: 'awaiting_approval', detail: x ? x.state : null, label: x ? x.label : null }; return { state: x.state === 'subscribed' ? 'connected' : x.state, label: x.label, username: x.username }; })(), monitors: m };
  }

  // ---------------------------------------------------------------- hub events
  hub.on({
    connect(uid, ws) {
      const st = ensureUser(uid); if (!st) return ws.close(4004, 'gone');
      hub.sendTo(ws, { type: 'config', settings: overlaySettings(getSettings(uid)), role: ws.role, tts: ws.wantsTts });
      if (ws.role === 'chat') hub.sendTo(ws, { type: 'history', msgs: hub.history(uid).slice(-50) });
      if (ws.role === 'viewers' || ws.role === 'chat') hub.sendTo(ws, viewersPayload(uid));
      if (ws.wantsTts) st.tts.sinkChanged();
    },
    message(uid, ws, m) {
      const st = users.get(uid); if (!st) return;
      if (m.type === 'hello') { ws.voices = Number.isFinite(Number(m.voices)) ? Math.max(0, Math.floor(Number(m.voices))) : null; if (ws.wantsTts) st.tts.sinkChanged(); }
      else if (m.type === 'tts_done' && typeof m.id === 'string' && ws === hub.ttsSink(uid)) st.tts.done(m.id, !!m.ok, typeof m.reason === 'string' ? m.reason.slice(0, 32) : '');
    },
    disconnect(uid, ws) {
      const st = users.get(uid); if (!st || !ws.wantsTts) return;
      // the overlay that was reading a message went away: put that message back (once) for the next sink
      if (ws === st.sinkWs) { st.sinkWs = null; st.tts.sinkLost(); }
      st.tts.sinkChanged();
    },
  });

  // Profile links changed: re-read the Twitch / YouTube channel
  function refreshLinks(uid) {
    if (!running) return; const st = ensureUser(uid); if (!st || !st.adapters) return;
    for (const k of ['twitch', 'youtube']) if (st.adapters[k]) st.adapters[k].reconnect().catch(() => {});
    if (st.syncTwitchEvents) { if (st.twitchEvents) { st.twitchEvents.stop(); st.twitchEvents = null; } st.syncTwitchEvents(); }
  }
  const api = {
    refreshLinks, storeAudio, engines,
    cfg: chatCfg, chatStore, hub, engines, kickApi, keyCache, relayClients,
    monitorHub, setMonitor, syncMonitors, monitorStatus, monitorInfo, kickOfficialChat,
    ensureUser, ingest, rememberMessage, setViewers, removeMessage, captureLinks, setTtsControls, handleKick, dedupe, statusFor, chatPlatforms, xState, alertSpeech, integrationStatus, liveStatus, publicChat, getSettings, getAudio, relaySend, viewersPayload,
    async refreshKick(uid) {
      const st = ensureUser(uid); const k = st && st.adapters && st.adapters.kick;
      if (!k || !k.refreshNow) return { state: 'not_connected' };
      try { return await k.refreshNow(); }
      catch (e) { return { state: e.code === 'needs_reauth' || e.needs_reauth ? 'needs_reconnect' : 'error', error: e.message }; }
    },
    pushConfig(uid) { hub.broadcast(uid, { type: 'config', settings: overlaySettings(getSettings(uid)) }); },
    start() {
      running = true;
      const ids = new Set([...store.usersWithIntegration('rumble'), ...chatStore.kickUsers(), ...chatStore.monitorUsers(),
        ...store.usersWithIntegration('twitch_oauth'), ...store.usersWithIntegration('youtube_oauth'), ...store.usersWithIntegration('youtube_key')]);
      try { for (const r of store.db.prepare("SELECT user_id FROM profiles WHERE links LIKE '%twitch.tv%' OR links LIKE '%youtube.com%'").all()) ids.add(r.user_id); } catch { /* ignore */ }
      if (cfg.local && ctx.localUserId) ids.add(ctx.localUserId);
      for (const uid of ids) { const st = ensureUser(uid); if (st) { for (const a of Object.values(st.adapters)) a.start().catch(() => {}); syncMonitors(uid); if (st.syncTwitchEvents) st.syncTwitchEvents(); } }
    },
    stop() {
      running = false;
      for (const st of users.values()) {
        for (const a of Object.values(st.adapters)) a.stop().catch(() => {});
        for (const m of Object.values(st.monitors)) m.handle.stop();
        st.monitors = {}; st.tts.close(); if (st.twitchEvents) { st.twitchEvents.stop(); st.twitchEvents = null; }
      }
      if (monitorHub) monitorHub.close();
      for (const set of relayClients.values()) for (const ws of set) { try { ws.close(1001); } catch { /* ignore */ } }
      hub.close();
    },
  };
  ctx.chat = api;
  require('./routes')(ctx, api);
  return api;
}

module.exports = { installChat, broadcasterId };
