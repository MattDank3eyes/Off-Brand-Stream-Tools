'use strict';
// In-memory fixed-window rate limiter (single process; resets on restart).
class RateLimiter {
  constructor(maxKeys = 20000) { this.m = new Map(); this.maxKeys = maxKeys; }
  _get(key, windowMs, now) {
    let e = this.m.get(key);
    if (!e || e.resetAt <= now) { e = { n: 0, resetAt: now + windowMs }; this.m.set(key, e); }
    return e;
  }
  // Count one event. ok=false once more than `limit` events happened inside the window.
  hit(key, limit, windowMs, now = Date.now()) {
    const e = this._get(key, windowMs, now); e.n++;
    if (this.m.size > this.maxKeys) this.sweep(now);
    return { ok: e.n <= limit, retryAfter: Math.max(1, Math.ceil((e.resetAt - now) / 1000)) };
  }
  // Is the key already over the limit? (does not count)
  blocked(key, limit, now = Date.now()) {
    const e = this.m.get(key);
    if (!e || e.resetAt <= now || e.n < limit) return { ok: true, retryAfter: 0 };
    return { ok: false, retryAfter: Math.max(1, Math.ceil((e.resetAt - now) / 1000)) };
  }
  reset(key) { this.m.delete(key); }
  sweep(now = Date.now()) {
    for (const [k, e] of this.m) if (e.resetAt <= now) this.m.delete(k);
    while (this.m.size > this.maxKeys) this.m.delete(this.m.keys().next().value);
  }
}
module.exports = { RateLimiter };
