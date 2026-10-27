'use strict';
// Follower / subscriber counts for the public tip page, per linked platform, only where the platform API provides them:
//   Rumble  followers + subs   from the Live Stream API response the poller already fetches (followers.num_followers,
//                              subscribers.num_subscribers); no extra request, the API URL never leaves the server
//   Kick    subs               GET /public/v1/channels with the streamer's own OAuth token (active_subscribers_count);
//                              Kick documents no follower count, so Kick followers are simply not shown
//   TikTok  followers + likes  Display API user.info.stats (cached by tiktok-auth.js)
//   X, AntiSlave               nothing
// Counts are cached per user and refreshed at most every 10 minutes. Only numbers are ever returned.
const TTL_MS = 10 * 60e3;

function createAudience(ctx, { ttlMs = TTL_MS, now = Date.now } = {}) {
  const cache = new Map();      // uid -> { at, data }
  const inflight = new Map();   // uid -> Promise

  async function fetchCounts(uid) {
    const data = {};
    const r = ctx.pollers.status(uid);
    if (r && r.audience) {
      const x = {};
      if (r.audience.followers !== null && r.audience.followers !== undefined) x.followers = r.audience.followers;
      if (r.audience.subs !== null && r.audience.subs !== undefined) x.subs = r.audience.subs;
      if (Object.keys(x).length) data.rumble = x;
    }
    const st = ctx.chat && ctx.chat.chatStore.getKick(uid) ? ctx.chat.ensureUser(uid) : null;
    const kick = st && st.adapters.kick;
    if (kick && typeof kick.channelInfo === 'function') {
      try {
        const c = await kick.channelInfo();
        if (c && c.subs !== null && c.subs !== undefined) data.kick = { subs: c.subs };
      } catch (e) { ctx.log.info(`[audience] user ${uid}: Kick channel counts unavailable (${e.message})`); }
    }
    const tt = ctx.tiktokAuth && ctx.tiktokAuth.counts(uid);
    if (tt) data.tiktok = { followers: tt.followers, likes: tt.likes };
    return data;
  }

  function refresh(uid) {
    if (inflight.has(uid)) return inflight.get(uid);
    const p = fetchCounts(uid).then((data) => { cache.set(uid, { at: now(), data }); return data; })
      .catch(() => (cache.get(uid) || {}).data || {})
      .finally(() => inflight.delete(uid));
    inflight.set(uid, p);
    return p;
  }

  // Counts for the tip page, filtered by the streamer's switches (profile.audience). Waits at most `waitMs` for a
  // first fetch; afterwards serves the cache and refreshes in the background when it is older than the TTL.
  async function forProfile(uid, prefs, { waitMs = 1500 } = {}) {
    if (!prefs || !prefs.enabled) return null;
    const c = cache.get(uid);
    let data = c ? c.data : null;
    if (!c || now() - c.at >= ttlMs) {
      const p = refresh(uid);
      if (!c) data = await Promise.race([p, new Promise((r) => { const t = setTimeout(() => r(null), waitMs); if (t.unref) t.unref(); })]);
    }
    return filter(data, prefs);
  }
  function filter(data, prefs) {
    if (!data || !prefs || !prefs.enabled) return null;
    const out = {};
    for (const [platform, metrics] of Object.entries(data)) {
      const want = prefs[platform] || {};
      const shown = {};
      for (const [m, v] of Object.entries(metrics)) if (want[m] && Number.isSafeInteger(v)) shown[m] = v;
      if (Object.keys(shown).length) out[platform] = shown;
    }
    return Object.keys(out).length ? out : null;
  }
  // synchronous: whatever is cached (used when re-rendering the page after a form error)
  const cached = (uid, prefs) => filter((cache.get(uid) || {}).data, prefs);

  return { forProfile, cached, refresh, peek: (uid) => (cache.get(uid) || {}).data || null, clear: (uid) => cache.delete(uid), TTL_MS: ttlMs };
}

module.exports = { createAudience, TTL_MS };
