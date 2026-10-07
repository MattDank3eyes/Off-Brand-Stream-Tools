'use strict';
// Chat TTS rate limits: a global sliding window (N spoken messages per 60 s) plus a per-viewer cooldown.
class TtsRateLimiter {
  constructor({ perMinute = 6, userCooldownMs = 30000, now = Date.now } = {}) {
    this.perMinute = perMinute; this.userCooldownMs = userCooldownMs; this.now = now;
    this.window = []; this.last = new Map();
  }
  configure({ perMinute, userCooldownMs }) { if (perMinute) this.perMinute = perMinute; if (userCooldownMs !== undefined) this.userCooldownMs = userCooldownMs; }
  // { ok } or { ok:false, reason:'user_cooldown'|'rate_limit', retryInMs }
  check(userKey) {
    const t = this.now();
    while (this.window.length && t - this.window[0] >= 60000) this.window.shift();
    const last = this.last.get(userKey);
    if (last !== undefined && t - last < this.userCooldownMs) return { ok: false, reason: 'user_cooldown', retryInMs: this.userCooldownMs - (t - last) };
    if (this.window.length >= this.perMinute) return { ok: false, reason: 'rate_limit', retryInMs: 60000 - (t - this.window[0]) };
    return { ok: true };
  }
  commit(userKey) {
    const t = this.now();
    this.window.push(t); this.last.set(userKey, t);
    if (this.last.size > 5000) for (const [k, v] of this.last) if (t - v > Math.max(this.userCooldownMs, 60000)) this.last.delete(k);
  }
}
module.exports = { TtsRateLimiter };
