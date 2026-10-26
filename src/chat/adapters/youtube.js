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

class YouTubeAdapter extends ChatAdapter {
  constructor(opts) {
    super({ ...opts, platform: 'youtube' });
    this.getLink = opts.getLink; this.apiKey = opts.apiKey || ''; this.getCreds = opts.getCreds || (async () => (this.apiKey ? { key: this.apiKey } : null)); this.getMode = opts.getMode || (() => (this.apiKey ? 'server_key' : null)); this.fetch = opts.fetchImpl || globalThis.fetch;
    this.offlinePollMs = opts.offlinePollMs || 120e3; this.minChatPollMs = opts.minChatPollMs || 10e3; this.apiBase = opts.apiBase || API;
    this.timer = null; this.videoId = null; this.chatId = null; this.pageToken = null; this.first = true; this.live = false;
  }
  async connect() {
    this.livePage = youtubeLivePage(this.getLink());
    this.mode = this.getMode();
    if (!this.mode) throw fatal('Connect YouTube or paste your YouTube API key in Settings to read YouTube chat.', 'not_configured');
    if (this.mode !== 'oauth' && !this.livePage) throw fatal('Add your YouTube channel link (https://youtube.com/@yourname) under Profile.', 'not_configured');
    this.stopped = false; this.schedule(0);
  }
  async disconnect() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; this.chatId = null; this.videoId = null; this.pageToken = null; }
  schedule(ms) { if (this.stopped) return; this.timer = setTimeout(() => this.tick().catch((e) => { this.lastError = String(e.message).slice(0, 200); this.schedule(this.offlinePollMs); }), ms); if (this.timer.unref) this.timer.unref(); }
  async api(path, params) {
    const c = await this.getCreds(); if (!c) throw new Error('YouTube credentials missing');
    const u = new URL(this.apiBase + path); for (const [k, v] of Object.entries({ ...params, ...(c.key ? { key: c.key } : {}) })) u.searchParams.set(k, v);
    const r = await this.fetch(u, { headers: c.bearer ? { Authorization: `Bearer ${c.bearer}` } : {}, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const reason = j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason; throw Object.assign(new Error(`YouTube API ${r.status}${reason ? ' ' + reason : ''}`), { reason }); }
    return j;
  }
  async findLiveVideo() {
    if (this.mode === 'oauth') {   // the streamer's own active broadcast (1 quota unit, no scraping)
      const j = await this.api('/liveBroadcasts', { part: 'id,snippet', broadcastStatus: 'active', broadcastType: 'all', maxResults: '1' });
      const b = j.items && j.items[0]; return b && /^[A-Za-z0-9_-]{11}$/.test(b.id) ? b.id : null;
    }
    const r = await this.fetch(this.livePage, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15000) });
    const html = await r.text();
    const m = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/.exec(html);
    return m ? m[1] : null;
  }
  async tick() {
    if (!this.chatId) {
      const vid = await this.findLiveVideo();
      if (!vid) { this.setLive(false, 0); return this.schedule(this.offlinePollMs); }
      const v = await this.api('/videos', { part: 'liveStreamingDetails', id: vid });
      const d = v.items && v.items[0] && v.items[0].liveStreamingDetails;
      if (!d || !d.activeLiveChatId || !d.actualStartTime || d.actualEndTime) { this.setLive(false, 0); return this.schedule(this.offlinePollMs); }
      this.videoId = vid; this.chatId = d.activeLiveChatId; this.pageToken = null; this.first = true;
      this.setLive(true, Number(d.concurrentViewers) || 0);
    }
    let j;
    try { j = await this.api('/liveChat/messages', { liveChatId: this.chatId, part: 'snippet,authorDetails', maxResults: '200', ...(this.pageToken ? { pageToken: this.pageToken } : {}) }); }
    catch (e) {
      if (e.reason === 'liveChatEnded' || e.reason === 'liveChatNotFound' || e.reason === 'forbidden') { this.chatId = null; this.setLive(false, 0); return this.schedule(this.offlinePollMs); }
      if (e.reason === 'quotaExceeded') { this.lastError = 'YouTube API quota used up for today'; return this.schedule(30 * 60e3); }
      throw e;
    }
    this.pageToken = j.nextPageToken || this.pageToken;
    if (!this.first) for (const it of j.items || []) this.ingest(it);   // first page = history: skip
    this.first = false;
    if (Math.random() < 0.1) this.api('/videos', { part: 'liveStreamingDetails', id: this.videoId }).then((v) => { const d = v.items && v.items[0] && v.items[0].liveStreamingDetails; if (d) this.setLive(!!d.actualStartTime && !d.actualEndTime, Number(d.concurrentViewers) || 0); }).catch(() => {});
    this.schedule(Math.max(this.minChatPollMs, Number(j.pollingIntervalMillis) || 0));
  }
  setLive(live, n) { this.live = live; this.setViewers(n, live); }
  ingest(it) {
    const s = it.snippet || {}; const a = it.authorDetails || {};
    const badges = [a.isChatOwner && 'broadcaster', a.isChatModerator && 'moderator', a.isChatSponsor && 'member', a.isVerified && 'verified'].filter(Boolean);
    const sc = s.superChatDetails || s.superStickerDetails;
    const text = (s.displayMessage || (s.textMessageDetails && s.textMessageDetails.messageText) || '') || (sc ? `${sc.amountDisplayString}` : '');
    if (!text) return;
    this.emitMessage({ platform: 'youtube', id: 'yt-' + it.id, user: String(a.displayName || 'viewer').replace(/^@/, ''), displayName: a.displayName, badges, text, userId: a.channelId,
      ...(sc ? { kind: 'event', event: `super chat ${sc.amountDisplayString}` } : s.type === 'newSponsorEvent' ? { kind: 'event', event: 'new member' } : {}) });
  }
  extraStatus() { const m = this.getMode(); return { channelPage: this.livePage || null, live: this.live, keyConfigured: !!m, authMode: m }; }
}
module.exports = { YouTubeAdapter, youtubeLivePage };
