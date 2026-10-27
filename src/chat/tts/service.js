'use strict';
// Per-user chat TTS: decide -> clean -> rate limit -> queue -> play one at a time on ONE overlay ("sink").
//
// Priority: tip alerts always win. When a tip is published, tipStarted(ms) holds the chat queue for the
// tip's estimated display/speech time, and a chat message that is playing right now is cancelled on the
// overlay and put back at the front of the queue (once).
//
// Delivery: the item goes to the sink as { type:'tts', id, text, audioUrl? }. The overlay answers
// { type:'tts_done', id, ok, reason }. No answer within a timeout = done (a silent overlay never blocks).
// Engines: 'browser' (overlay speechSynthesis) or 'server' (audio file from a server engine). With
// autoFallback, an overlay that reports no voices gets server audio instead.
const { prepareSpeech } = require('./filter');
const { TtsRateLimiter } = require('./limits');
const { isSubscriber, isModerator } = require('../model');

const MAX_AGE_MS = 120000;     // queued chat older than this is dropped instead of read late

class TtsService {
  constructor({ userId, getSettings, sink, synth, engines, isDonor, isKnownSub, log, now, timers, voiceCommand, voiceSynth } = {}) {
    this.voiceCommand = voiceCommand || (() => null);   // (raw text) -> { voiceId, label, text, perm } | null
    this.voiceSynth = voiceSynth;                       // async (voiceId, text) -> audioUrl
    this.userId = userId;
    this.getSettings = getSettings;        // () => tts settings object
    this.sink = sink;                      // { info() -> {connected, voices} | null, send(obj) -> bool }
    this.synth = synth;                    // async (engineId, text, opts) -> audioUrl
    this.engines = engines;                // { available(id) }
    this.isDonor = isDonor || (() => false);
    this.isKnownSub = isKnownSub || (() => false);
    this.log = log || { info() {}, warn() {}, error() {} };
    this.now = now || Date.now;
    this.timers = timers || { setTimeout, clearTimeout };
    this.queue = [];
    this.playing = null;                   // { item, timer, stage }
    this.paused = !!(getSettings && getSettings().paused);   // persisted dashboard play/pause
    this.priorityUntil = 0;
    this.nextAt = 0;                       // interval between messages (settings.intervalSec)
    this.seq = 0;
    this.limiter = new TtsRateLimiter({ now: this.now });
    this.counters = { queued: 0, spoken: 0, dropped: 0, timeouts: 0, interrupted: 0, fallbacks: 0, skipped: {} };
    this.recent = [];
    this._pumpTimer = null;
  }

  _skip(reason) { this.counters.skipped[reason] = (this.counters.skipped[reason] || 0) + 1; return { skipped: reason }; }

  // Decide whether a unified chat message is read aloud. Returns { queued, id } or { skipped: reason }.
  consider(msg) {
    const s = this.getSettings();
    if (!msg || msg.kind !== 'chat') return this._skip('not_chat');
    if (s.mode === 'off' && !String(msg.text || '').trim().startsWith('!')) return this._skip('off');
    if (s.platforms && s.platforms[msg.platform] === false) return this._skip('platform_off');
    const user = String(msg.user || '').toLowerCase();
    if ((s.ignoredUsers || []).includes(user) || (s.ignoredUsers || []).includes(String(msg.displayName || '').toLowerCase())) return this._skip('ignored_user');
    const raw = String(msg.text || '').trim();
    const lower = raw.toLowerCase();
    // !<voice> message : AI voice chat command (works even when normal chat TTS is off)
    const vc = raw.startsWith('!') ? this.voiceCommand(raw) : null;
    if (vc) {
      const mod = isModerator(msg);
      if (vc.perm === 'mods' && !mod) return this._skip('voice_not_mod');
      if (vc.perm === 'subs' && !(mod || isSubscriber(msg) || this.isKnownSub(msg) || this.isDonor(msg))) return this._skip('voice_not_sub');
      const prep = prepareSpeech([{ type: 'text', text: vc.text }], { emotes: s.emotes, links: s.links, profanity: s.profanity, maxChars: s.maxChars, blockedWords: s.blockedWords });
      if (prep.skip) return this._skip(prep.skip);
      this.limiter.configure({ perMinute: s.perMinute, userCooldownMs: s.userCooldownSec * 1000 });
      const key = `${msg.platform}:${user}`; const rl = this.limiter.check(key);
      if (!rl.ok) return this._skip(rl.reason);
      this.limiter.commit(key);
      const item = { id: `t${this.userId}-${(++this.seq).toString(36)}`, text: prep.text, voiceId: vc.voiceId, user: msg.displayName || msg.user, platform: msg.platform, msgId: msg.id, ts: this.now(), interrupted: false };
      this.queue.push(item); this.counters.queued++;
      this._pump();
      return { queued: true, id: item.id, voice: vc.voiceId };
    }
    if (s.mode === 'off') return this._skip('off');
    let stripPrefix = '';
    if (s.mode === 'command') {
      const c = s.command || '!tts';
      if (!(lower === c || (lower.startsWith(c) && /\s/.test(raw.charAt(c.length))))) return this._skip('no_command');
      stripPrefix = c;
    } else if (/^[!./][a-z0-9_]+/i.test(raw) && !lower.startsWith(s.command || '!tts')) {
      return this._skip('bot_command');            // other "!commands" are for bots, not for reading aloud
    } else if (lower.startsWith(s.command || '!tts')) stripPrefix = s.command || '!tts';
    if (s.mode === 'subs_donors' && !(isSubscriber(msg) || this.isKnownSub(msg) || this.isDonor(msg))) return this._skip('not_sub_or_donor');

    const prep = prepareSpeech(msg.fragments, { emotes: s.emotes, links: s.links, profanity: s.profanity, maxChars: s.maxChars, blockedWords: s.blockedWords, stripPrefix });
    if (prep.skip) return this._skip(prep.skip);

    this.limiter.configure({ perMinute: s.perMinute, userCooldownMs: s.userCooldownSec * 1000 });
    const key = `${msg.platform}:${user}`;
    // copy-paste spam: the same text (from anyone) within 2 minutes is read once
    const sig = prep.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); this.recentTexts = this.recentTexts || new Map(); const tnow = this.now();
    for (const [k, t] of this.recentTexts) if (tnow - t > 120e3) this.recentTexts.delete(k);
    if (sig.length >= 6 && this.recentTexts.has(sig)) return this._skip('duplicate');
    if (sig.length >= 6) { this.recentTexts.set(sig, tnow); if (this.recentTexts.size > 300) this.recentTexts.delete(this.recentTexts.keys().next().value); }
    const rl = this.limiter.check(key);
    if (!rl.ok) return this._skip(rl.reason);
    this.limiter.commit(key);

    const name = String(msg.displayName || msg.user || '').replace(/[_\d]+$/g, '').replace(/_/g, ' ').trim() || 'someone';
    const text = s.readUsername ? `${name} says: ${prep.text}` : prep.text;
    const item = { id: `t${this.userId}-${(++this.seq).toString(36)}`, text, user: msg.displayName || msg.user, platform: msg.platform, msgId: msg.id, ts: this.now(), interrupted: false };
    this.queue.push(item); this.counters.queued++;
    const max = Math.max(1, s.maxQueue || 10);
    while (this.queue.length > max) { this.queue.shift(); this.counters.dropped++; }      // drop OLDEST
    this._pump();
    return { queued: true, id: item.id };
  }

  // Tip alert published: hold chat TTS for `ms`, interrupting what is playing.
  tipStarted(ms) {
    this.priorityUntil = Math.max(this.priorityUntil, this.now() + Math.max(0, ms));
    if (this.playing) {
      const { item } = this.playing;
      this._cancelPlaying('tip');
      this.counters.interrupted++;
      if (!item.interrupted) { item.interrupted = true; item.ts = this.now(); this.queue.unshift(item); }
    }
    this._schedulePump(this.priorityUntil - this.now());
  }

  skip() { this.nextAt = 0; if (this.playing) { this._cancelPlaying('skip'); this.counters.skipped.manual = (this.counters.skipped.manual || 0) + 1; } this._pump(); return this.status(); }
  // Kill switch: stop the current message, drop the queue and stay paused until someone presses Play
  kill() { this.paused = true; this.counters.dropped += this.queue.length; this.queue = []; if (this.playing) this._cancelPlaying('kill'); this.counters.killed = (this.counters.killed || 0) + 1; return this.status(); }
  clear() { this.counters.dropped += this.queue.length; this.queue = []; return this.skip(); }
  pause() { this.paused = true; if (this.playing) { const { item } = this.playing; this._cancelPlaying('pause'); this.queue.unshift(item); } return this.status(); }
  resume() { this.paused = false; this._pump(); return this.status(); }
  // settings changed (interval shortened etc.): re-evaluate the wait
  settingsChanged() {
    const iv = this._intervalMs();
    if (this.nextAt && this.lastDoneAt) this.nextAt = this.lastDoneAt + iv;
    this._pump();
  }
  _intervalMs() { const s = this.getSettings(); return Math.max(0, Math.min(30, Number(s.intervalSec) || 0)) * 1000; }
  // the player disconnected mid-message: re-queue that message at the front (only once) and wait for a sink
  sinkLost() {
    const p = this.playing; if (!p) return;
    this.playing = null;
    if (p.timer) this.timers.clearTimeout(p.timer);
    if (!p.item.requeued) { p.item.requeued = true; this.queue.unshift(p.item); }
  }
  // a sink connected (or reported its voices): try to play
  sinkChanged() { this._pump(); }

  _cancelPlaying(reason) {
    const p = this.playing; if (!p) return;
    this.playing = null;
    if (p.timer) this.timers.clearTimeout(p.timer);
    try { this.sink.send({ type: 'tts_cancel', id: p.item.id, reason }); } catch { /* ignore */ }
  }
  _schedulePump(delay) {
    if (this._pumpTimer) this.timers.clearTimeout(this._pumpTimer);
    this._pumpTimer = this.timers.setTimeout(() => { this._pumpTimer = null; this._pump(); }, Math.max(0, delay) + 20);
    if (this._pumpTimer && this._pumpTimer.unref) this._pumpTimer.unref();
  }

  _pump() {
    if (this.playing || this.paused) return;
    const t = this.now();
    if (t < this.priorityUntil) return this._schedulePump(this.priorityUntil - t);
    if (t < this.nextAt) { if (this.queue.length) this._schedulePump(this.nextAt - t); return; }
    const info = this.sink.info();
    if (!info || !info.connected) return;                  // keep the queue until an overlay connects
    let item;
    while ((item = this.queue.shift())) { if (t - item.ts <= MAX_AGE_MS) break; this.counters.dropped++; }
    if (!item) return;
    this._play(item, info);
  }

  async _play(item, info, forceServer = false) {
    const s = this.getSettings();
    const serverId = s.serverEngine;
    const serverOk = this.engines && this.engines.available(serverId);
    if (item.voiceId && this.voiceSynth && !item.voiceFailed) {
      const entry = { item, timer: null, stage: 'synth' }; this.playing = entry;
      let audioUrl = null;
      try { audioUrl = await this.voiceSynth(item.voiceId, item.text); } catch (e) { item.voiceFailed = true; this.log.warn(`[tts] voice ${item.voiceId} failed: ${e.message}`); }
      if (this.playing !== entry) return;
      entry.stage = 'speak';
      const vmsg = { type: 'tts', id: item.id, text: item.text, voice: s.voice, rate: 1, volume: s.volume, ...(audioUrl ? { audioUrl } : {}) };
      if (!this.sink.send(vmsg)) { this.playing = null; this.queue.unshift(item); return; }
      entry.timer = this.timers.setTimeout(() => { if (this.playing === entry) { this.counters.timeouts++; this._finish(entry, false); } }, Math.min(45000, 8000 + item.text.length * 110));
      if (entry.timer && entry.timer.unref) entry.timer.unref();
      return;
    }
    const wantServer = forceServer || (s.engine === 'server' && serverOk) || (s.engine === 'browser' && s.autoFallback && serverOk && info.voices === 0);
    const entry = { item, timer: null, stage: wantServer ? 'synth' : 'speak' };
    this.playing = entry;
    const msg = { type: 'tts', id: item.id, text: item.text, voice: s.voice, rate: s.rate, volume: s.volume };
    if (wantServer) {
      if (forceServer || (s.engine === 'browser')) this.counters.fallbacks++;
      try { msg.audioUrl = await this.synth(serverId, item.text, { voice: s.voice, rate: s.rate, volume: s.volume }); }
      catch (e) { this.log.warn(`[tts] server engine ${serverId} failed: ${e.message}; using browser speech`); }
      if (this.playing !== entry) return;                 // cancelled while synthesising
    }
    entry.stage = 'speak';
    if (!this.sink.send(msg)) { this.playing = null; this.queue.unshift(item); return; }
    const ms = Math.min(45000, 8000 + item.text.length * 110);
    entry.timer = this.timers.setTimeout(() => { if (this.playing === entry) { this.counters.timeouts++; this._finish(entry, false); } }, ms);
    if (entry.timer && entry.timer.unref) entry.timer.unref();
  }

  // overlay finished (or failed) an item
  done(id, ok, reason) {
    const p = this.playing;
    if (!p || p.item.id !== id) return false;
    if (!ok && reason === 'no_voices' && !p.item.fellBack) {
      const s = this.getSettings();
      if (s.autoFallback && this.engines && this.engines.available(s.serverEngine)) {
        if (p.timer) this.timers.clearTimeout(p.timer);
        p.item.fellBack = true; this.playing = null;
        this._play(p.item, this.sink.info() || {}, true);
        return true;
      }
    }
    this._finish(p, ok);
    return true;
  }
  _finish(entry, ok) {
    if (entry.timer) this.timers.clearTimeout(entry.timer);
    if (this.playing === entry) this.playing = null;
    this.lastDoneAt = this.now();
    const iv = this._intervalMs();
    this.nextAt = iv ? this.lastDoneAt + iv : 0;
    if (ok) { this.counters.spoken++; this.recent.unshift({ user: entry.item.user, platform: entry.item.platform, text: entry.item.text, ts: this.now() }); this.recent.length = Math.min(this.recent.length, 10); }
    this._pump();
  }

  status() {
    return {
      queueLength: this.queue.length, paused: this.paused, nextInMs: Math.max(0, this.nextAt - this.now()),
      rate: Number(this.getSettings().rate) || 1, intervalSec: Number(this.getSettings().intervalSec) || 0, playing: this.playing ? { id: this.playing.item.id, user: this.playing.item.user, text: this.playing.item.text, stage: this.playing.stage } : null,
      priorityHoldMs: Math.max(0, this.priorityUntil - this.now()), queue: this.queue.slice(0, 10).map((i) => ({ id: i.id, user: i.user, text: i.text })),
      counters: { ...this.counters, skipped: { ...this.counters.skipped } }, recent: this.recent.slice(),
    };
  }
  close() {
    if (this._pumpTimer) this.timers.clearTimeout(this._pumpTimer);
    if (this.playing && this.playing.timer) this.timers.clearTimeout(this.playing.timer);
    this.playing = null; this.queue = [];
  }
}

module.exports = { TtsService, MAX_AGE_MS };
