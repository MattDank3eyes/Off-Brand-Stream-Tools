'use strict';
// Media share extras: video info (title / channel / thumbnail via YouTube oEmbed, no API key), blocked words/channels,
// "require approval" (default on), and live controls for the playing video (pause / resume / volume) sent to the
// /studio overlay over the existing websocket. Deny never refunds automatically (the streamer can refund in Stripe).
//   GET  /api/media-info?u=<tip page user>&url=<link>     public (tip page preview); rate limited
//   POST /api/overlay/media  JSON { action: 'pause'|'resume'|'volume', value? }   owner, admin, editors, mods
const H = require('./http');
const { parseMediaUrl, voiceCfg } = require('./voices');
const OEMBED = 'https://www.youtube.com/oembed';
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const blockList = (raw) => String(raw || '').split(/[\n,]+/).map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter((s) => s.length >= 2).slice(0, 100);

function createMediaShare(ctx) {
  const { store, cfg } = ctx;
  const cache = new Map();   // kind:id -> { at, info }
  async function info(m) {
    const k = m.kind + ':' + m.id; const c = cache.get(k); if (c && Date.now() - c.at < 3600e3) return c.info;
    let out = { title: '', author: '', thumb: '' };
    if (m.kind === 'youtube') {
      out.thumb = `https://i.ytimg.com/vi/${m.id}/mqdefault.jpg`;
      try {
        const u = `${cfg.youtubeOembed || OEMBED}?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + m.id)}`;
        const r = await (ctx.fetchImpl || globalThis.fetch)(u, { signal: AbortSignal.timeout(5000) });
        if (r.ok) { const j = await r.json(); out = { ...out, title: clean(j.title, 150), author: clean(j.author_name, 80), authorUrl: clean(j.author_url, 200) }; }
        else if (r.status === 401 || r.status === 403 || r.status === 404 || r.status === 400) out.unavailable = true;   // private / removed / embedding disabled
      } catch { /* offline: no title */ }
    }
    if (cache.size > 2000) cache.clear();
    cache.set(k, { at: Date.now(), info: out });
    return out;
  }
  // -> null | 'reason'
  async function blocked(profile, m) {
    const vc = voiceCfg(profile); const list = blockList(vc.media_block);
    const i = await info(m);
    if (i.unavailable) return "That video can't be played (private, removed or embedding is off).";
    if (!list.length) return null;
    const hay = [m.id, i.title, i.author, i.authorUrl].join(' ').toLowerCase();
    const hit = list.find((w) => hay.includes(w));
    return hit ? 'This video is not allowed on this channel.' : null;
  }

  ctx.addRoutes({
    async 'GET /api/media-info'(req, res) {
      const ip = H.clientIp(req, cfg.trustProxy);
      if (!ctx.limits.checkout.hit('mi:' + ip, 60, 60e3).ok) return H.json(res, 429, { error: 'slow down' });
      const user = store.getUserByUsername(String(req.query.get('u') || '').slice(0, 40));
      const p = user && store.getProfile(user.id);
      if (!p || !voiceCfg(p).media) return H.json(res, 404, { error: 'Media share is off.' });
      const m = parseMediaUrl(req.query.get('url'), req.query.get('start'));
      if (m.error) return H.json(res, 400, { error: m.error });
      const why = await blocked(p, m.value);
      const i = await info(m.value);
      H.json(res, why ? 422 : 200, { ...m.value, title: i.title, author: i.author, thumb: i.thumb, error: why || undefined }, { 'Cache-Control': 'no-store' });
    },
    async 'POST /api/overlay/media'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let b; try { b = await H.readJson(req, 512); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const action = String(b && b.action || '');
      if (!['pause', 'resume', 'volume'].includes(action)) return H.json(res, 400, { error: 'unknown action' });
      const msg = { type: 'media_ctl', action };
      if (action === 'volume') { const v = Number(b.value); if (!Number.isFinite(v) || v < 0 || v > 100) return H.json(res, 400, { error: 'volume 0-100' }); msg.value = Math.round(v); }
      const n = ctx.hub.control(u.id, msg);
      H.json(res, 200, { ok: true, overlays: typeof n === 'number' ? n : undefined });
    },
  });
  return { info, blocked, blockList };
}
module.exports = { createMediaShare, blockList };
