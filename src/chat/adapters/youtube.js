'use strict';
// YouTube live chat. Needs a YouTube Data API v3 key (YOUTUBE_API_KEY, server-wide): there is no key-free official way to
// read live chat. Live detection is quota-free: the public /live page of the channel has a canonical watch URL only while
// live. Then videos.list (1 unit) -> activeLiveChatId + concurrent viewers, and liveChatMessages.list (~5 units) at the
// interval YouTube asks for (at least 10 s here to save quota; default quota is 10,000 units/day per key).
const { ChatAdapter, fatal } = require('../adapter');

const API = 'https://www.googleapis.com/youtube/v3';
function youtubeLivePage(url) {
  try {
    const u = new URL(String(url || ''));
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return '';
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] && /^@[A-Za-z0-9._-]{3,30}$/.test(seg[0])) return `https://www.youtube.com/${seg[0]}/live`;
    if ((seg[0] === 'channel') && /^UC[A-Za-z0-9_-]{22}$/.test(seg[1] || '')) return `https://www.youtube.com/channel/${seg[1]}/live`;
    if ((seg[0] === 'c' || seg[0] === 'user') && /^[A-Za-z0-9._-]{1,100}$/.test(seg[1] || '')) return `https://www.youtube.com/${seg[0]}/${seg[1]}/live`;
    return '';
  } catch { return ''; }
}

// Quota-aware polling. liveChatMessages.list costs ~5 units; search.list (100 units) is never used: live detection is the
// free /live page (key mode) or liveBroadcasts.list (1 unit, OAuth mode).
const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);
const GONE_REASONS = new Set(['liveChatEnded', 'liveChatNotFound', 'liveChatDisabled', 'forbidden']);
// YouTube daily quota resets at midnight Pacific time
function nextPacificMidnight(now = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const sinceMidnight = ((Number(parts.hour) % 24) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000;
  return now - sinceMidnight + 86400e3;
}

class YouTubeAdapter extends ChatAdapter {
  constructor(opts) {
    super({ ...opts, platform: 'youtube' });
    this.getLink = opts.getLink; this.apiKey = opts.apiKey || ''; this.getCreds = opts.getCreds || (async () => (this.apiKey ? { key: this.apiKey } : null)); this.getMode = opts.getMode || (() => (this.apiKey ? 'server_key' : null)); this.fetch = opts.fetchImpl || globalThis.fetch;
    this.offlinePollMs = opts.offlinePollMs || 120e3; this.minChatPollMs = opts.minChatPollMs || 10e3; this.maxIdlePollMs = opts.maxIdlePollMs || 30e3;
    this.recheckMs = opts.recheckMs || 60e3; this.apiBase = opts.apiBase || API; this.now = opts.now || Date.now;
    this.onAlert = opts.onAlert || (() => {}); this.onVideo = opts.onVideo || (() => {});
    this.timer = null; this.videoId = null; this.chatId = null; this.pageToken = null; this.first = true; this.live = false;
    this.idle = 0; this.rateFails = 0; this.quota = null; this.nextPollMs = null; this.lastRecheck = 0; this.seen = new Set();
  }
  async connect() {
    this.livePage = youtubeLivePage(this.getLink());
    this.mode = this.getMode();
    if (!this.mode) throw fatal('Connect YouTube or paste your YouTube API key in Settings to read YouTube chat.', 'not_configured');
    if (this.mode !== 'oauth' && !this.livePage) throw fatal('Add your YouTube channel link (https://youtube.com/@yourname) under Profile.', 'not_configured');
    this.stopped = false; this.schedule(0);
  }
  async disconnect() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; this.resetChat(); }
  resetChat() { this.chatId = null; this.videoId = null; this.pageToken = null; this.first = true; this.idle = 0; }
  schedule(ms) {
    if (this.stopped) return; this.nextPollMs = ms;
    this.timer = setTimeout(() => this.tick().catch((e) => this.onError(e)), ms); if (this.timer.unref) this.timer.unref();
  }
  onError(e) {
    if (e && QUOTA_REASONS.has(e.reason)) {
      const until = nextPacificMidnight(this.now());
      this.quota = { hit: true, resetAt: new Date(until).toISOString() };
      this.lastError = 'YouTube API daily quota used up. Chat resumes after the reset (midnight Pacific).';
      try { this.onStatus(this.status()); } catch { /* ignore */ }
      return this.schedule(Math.min(Math.max(until - this.now(), 60e3), 60 * 60e3));   // re-check at most hourly
    }
    if (e && (RATE_REASONS.has(e.reason) || e.status === 429 || (e.status >= 500 && e.status < 600))) {
      this.rateFails++; const ms = Math.min(15e3 * 2 ** (this.rateFails - 1), 5 * 60e3);
      this.lastError = `YouTube is rate limiting us, retrying in ${Math.round(ms / 1000)} s`;
      return this.schedule(ms);
    }
    if (e && GONE_REASONS.has(e.reason)) { this.resetChat(); this.setLive(false, 0); return this.schedule(this.offlinePollMs); }
    if (e && e.status === 401) { this.lastError = 'YouTube sign-in expired. Reconnect YouTube in Settings.'; return this.schedule(this.offlinePollMs); }
    this.lastError = String((e && e.message) || e).slice(0, 200); this.schedule(this.offlinePollMs);
  }
  async api(path, params) {
    const c = await this.getCreds(); if (!c) throw new Error('YouTube credentials missing');
    const u = new URL(this.apiBase + path); for (const [k, v] of Object.entries({ ...params, ...(c.key ? { key: c.key } : {}) })) u.searchParams.set(k, v);
    const r = await this.fetch(u, { headers: c.bearer ? { Authorization: `Bearer ${c.bearer}` } : {}, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const reason = j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason; throw Object.assign(new Error(`YouTube API ${r.status}${reason ? ' ' + reason : ''}`), { reason, status: r.status }); }
    return j;
  }
  async findLiveVideo() {
    if (this.mode === 'oauth') {   // the streamer's own active broadcast (1 quota unit, no scraping, no search.list)
      const j = await this.api('/liveBroadcasts', { part: 'id,snippet', broadcastStatus: 'active', broadcastType: 'all', maxResults: '1' });
      const b = j.items && j.items[0]; return b && /^[A-Za-z0-9_-]{11}$/.test(b.id) ? b.id : null;
    }
    const r = await this.fetch(this.livePage, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15000) });
    const html = await r.text();
    const m = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/.exec(html);
    return m ? m[1] : null;
  }
  async attach(vid) {
    const v = await this.api('/videos', { part: 'liveStreamingDetails', id: vid });
    const d = v.items && v.items[0] && v.items[0].liveStreamingDetails;
    if (!d || !d.activeLiveChatId || !d.actualStartTime || d.actualEndTime) return false;
    if (this.chatId !== d.activeLiveChatId) { try { this.onVideo(vid, Date.parse(d.actualStartTime)); } catch { /* ignore */ } }
    if (this.chatId !== d.activeLiveChatId) { this.videoId = vid; this.chatId = d.activeLiveChatId; this.pageToken = null; this.first = true; this.idle = 0; }
    this.setLive(true, Number(d.concurrentViewers) || 0); return true;
  }
  // Every recheckMs: the broadcast may have ended or been replaced by a new one (new video id / chat id)
  async recheck() {
    this.lastRecheck = this.now();
    const vid = await this.findLiveVideo();
    if (!vid) { this.resetChat(); this.setLive(false, 0); return false; }
    if (!(await this.attach(vid))) { this.resetChat(); this.setLive(false, 0); return false; }
    return true;
  }
  async tick() {
    if (!this.chatId || this.now() - this.lastRecheck >= this.recheckMs) {
      if (!(await this.recheck())) { this.quotaOk(); return this.schedule(this.offlinePollMs); }
    }
    const j = await this.api('/liveChat/messages', { liveChatId: this.chatId, part: 'snippet,authorDetails', maxResults: '200', ...(this.pageToken ? { pageToken: this.pageToken } : {}) });
    this.quotaOk(); this.rateFails = 0;
    if (j.offlineAt) { this.resetChat(); this.setLive(false, 0); return this.schedule(this.offlinePollMs); }
    this.pageToken = j.nextPageToken || this.pageToken;
    const items = j.items || [];
    if (!this.first) for (const it of items) this.ingest(it);   // first page = history: skip
    else for (const it of items) this.remember(it.id);
    this.first = false;
    // adaptive: follow YouTube's pollingIntervalMillis (never under the floor); stretch towards maxIdlePollMs while chat is quiet
    this.idle = items.length ? 0 : this.idle + 1;
    const base = Math.max(this.minChatPollMs, Number(j.pollingIntervalMillis) || 0);
    const ms = this.idle >= 3 ? Math.min(this.maxIdlePollMs, base * 2 ** (this.idle - 2)) : base;
    this.schedule(Math.max(base, ms));
  }
  quotaOk() { if (this.quota) { this.quota = null; this.lastError = null; try { this.onStatus(this.status()); } catch { /* ignore */ } } }
  remember(id) { if (!id) return false; if (this.seen.has(id)) return false; this.seen.add(id); if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value); return true; }
  setLive(live, n) { this.live = live; this.setViewers(n, live); }
  ingest(it) {
    if (!this.remember(it.id)) return;
    const s = it.snippet || {}; const a = it.authorDetails || {};
    const user = String(a.displayName || 'viewer').replace(/^@/, '');
    const badges = [a.isChatOwner && 'broadcaster', a.isChatModerator && 'moderator', a.isChatSponsor && 'member', a.isVerified && 'verified'].filter(Boolean);
    const sc = s.superChatDetails || s.superStickerDetails;
    let alert = null, event = null;
    if (sc) {
      const amount = Math.round(Number(sc.amountMicros || 0) / 1e4) / 100;
      const sticker = !!s.superStickerDetails;
      event = `${sticker ? 'super sticker' : 'super chat'} ${sc.amountDisplayString || ''}`.trim();
      alert = { event_type: 'tip', source: sticker ? 'supersticker' : 'superchat', donor: user, amount, currency: sc.currency || 'USD', message: sc.userComment || '' };
    } else if (s.type === 'newSponsorEvent') {
      event = 'new member'; alert = { event_type: 'sub', source: 'membership', donor: user, count: 1, message: (s.newSponsorDetails && s.newSponsorDetails.memberLevelName) || '' };
    } else if (s.type === 'memberMilestoneChatEvent') {
      const d = s.memberMilestoneChatDetails || {}; event = `member for ${d.memberMonth || '?'} months`;
      alert = { event_type: 'sub', source: 'membership', donor: user, count: 1, months: Number(d.memberMonth) || 0, message: d.userComment || '' };
    } else if (s.type === 'membershipGiftingEvent') {
      const n = Number(s.membershipGiftingDetails && s.membershipGiftingDetails.giftMembershipsCount) || 1;
      event = `gifted ${n} membership${n === 1 ? '' : 's'}`; alert = { event_type: 'gift_sub', source: 'membership', donor: user, count: n, message: '' };
    } else if (s.type === 'giftMembershipReceivedEvent') event = 'received a gift membership';
    const text = s.displayMessage || (s.textMessageDetails && s.textMessageDetails.messageText) || (sc && sc.userComment) || event || '';
    if (!text) return;
    this.emitMessage({ platform: 'youtube', id: 'yt-' + it.id, user, displayName: a.displayName, badges, text, userId: a.channelId, ...(event ? { kind: 'event', event } : {}) });
    if (alert) { try { this.onAlert(alert, it.id); } catch { /* ignore */ } }
  }
  extraStatus() {
    const m = this.getMode();
    return { channelPage: this.livePage || null, live: this.live, keyConfigured: !!m, authMode: m, videoId: this.videoId, nextPollMs: this.nextPollMs,
      quotaExceeded: !!(this.quota && this.quota.hit), quotaResetAt: this.quota ? this.quota.resetAt : null,
      ...(this.quota ? { note: 'YouTube API daily quota used up. Chat resumes after midnight Pacific.' } : {}) };
  }
}
module.exports = { YouTubeAdapter, youtubeLivePage, nextPacificMidnight };
