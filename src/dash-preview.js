'use strict';
// Dashboard Preview panel: 16:9 stage with the live stream player (first live platform, picker for the others,
// offline card otherwise) and the streamer's own /studio overlay on top (same-origin iframe, scaled, muted).
//   GET  /api/dash/preview       -> { on, mode, sources: [{ platform, label, live, src }], overlay }
//   POST /api/dash/preview/prefs  JSON { on?, mode? } + X-CSRF-Token (remembered per user in profiles.ui_prefs)
const H = require('./http');
const V = require('./validate');

const MODES = ['stream', 'overlay'];
const prefsOf = (p) => { const o = p && p.ui_prefs && typeof p.ui_prefs === 'object' ? p.ui_prefs : {}; return { on: o.preview_on !== false, mode: MODES.includes(o.preview_mode) ? o.preview_mode : 'stream' }; };
// iframe player hosts the dashboard CSP must allow
const PLAYER_FRAMES = ['https://player.kick.com', 'https://rumble.com', 'https://player.twitch.tv', 'https://www.youtube-nocookie.com'];

function createDashPreview(ctx) {
  const { store, cfg } = ctx;
  function sources(req, u) {
    const p = store.getProfile(u.id);
    const links = p.links || {};
    const auto = ctx.chat ? ctx.chat.liveStatus(u.id) : { rumble: !!(ctx.pollers.status(u.id) || {}).live };
    const isLive = (k) => auto[k] === true;
    const ch = ctx.tipChannels ? ctx.tipChannels(u) : {};
    const host = new URL(H.baseUrl(req, cfg)).hostname;
    const out = [];
    const kick = V.kickSlugFromUrl ? V.kickSlugFromUrl(links.kick || '') : null;
    const slug = kick || (ch.kick && ch.kick.slug);
    if (slug) out.push({ platform: 'kick', label: 'Kick', src: `https://player.kick.com/${encodeURIComponent(slug)}?autoplay=true&muted=true` });
    const r = V.rumbleEmbedUrl ? V.rumbleEmbedUrl((p.embed || {}).rumbleUrl) : {};
    const rsrc = r && r.value ? r.value : ch.rumble && ch.rumble.embedId ? `https://rumble.com/embed/${ch.rumble.embedId}/` : null;
    if (rsrc) out.push({ platform: 'rumble', label: 'Rumble', src: rsrc + (rsrc.includes('?') ? '&' : '?') + 'autoplay=2&muted=1' });
    const tw = /twitch\.tv\/([A-Za-z0-9_]{3,25})/.exec(links.twitch || '');
    if (tw) out.push({ platform: 'twitch', label: 'Twitch', src: `https://player.twitch.tv/?channel=${encodeURIComponent(tw[1])}&parent=${encodeURIComponent(host)}&muted=true&autoplay=true` });
    for (const s of out) s.live = isLive(s.platform);
    // first truly-live platform first, then alphabetical (shared order)
    const { sortPlatforms } = require('./platforms');
    const sorted = sortPlatforms(out.map((s) => s.platform)).map((k) => out.find((s) => s.platform === k));
    return sorted.filter((s) => s.live).concat(sorted.filter((s) => !s.live));
  }
  ctx.addRoutes({
    'GET /api/dash/preview'(req, res) {
      const u = ctx.auth.currentUser(req); if (!u) return H.json(res, 401, { error: 'not logged in' });
      const p = store.getProfile(u.id);
      H.json(res, 200, { ...prefsOf(p), sources: sources(req, u), overlay: `/studio/${u.overlay_token}?preview=1&volume=0` }, { 'Cache-Control': 'no-store' });
    },
    async 'POST /api/dash/preview/prefs'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let b; try { b = await H.readJson(req, 1024); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const cur = prefsOf(store.getProfile(u.id));
      if (b.mode !== undefined && !MODES.includes(b.mode)) return H.json(res, 400, { error: 'unknown mode' });
      const next = { on: b.on === undefined ? cur.on : !!b.on, mode: b.mode === undefined ? cur.mode : b.mode };
      const old = store.getProfile(u.id).ui_prefs || {};
      store.updateProfile(u.id, { ui_prefs: { ...old, preview_on: next.on, preview_mode: next.mode } });
      H.json(res, 200, { ok: true, ...next });
    },
    // sidebar rail preference (per signed-in person, not per managed channel)
    async 'POST /api/ui/prefs'(req, res) {
      const real = ctx.auth.currentRealUser ? ctx.auth.currentRealUser(req) : null;
      const u = ctx.jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let b; try { b = await H.readJson(req, 512); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const next = {};
      if (b.nav_rail !== undefined) { if (typeof b.nav_rail !== 'boolean') return H.json(res, 400, { error: 'nav_rail must be true or false' }); next.nav_rail = b.nav_rail; }
      if (b.chip_order !== undefined) {
        const P = require('./platforms').ORDER;
        if (!Array.isArray(b.chip_order) || b.chip_order.length > 20) return H.json(res, 400, { error: 'chip_order must be a list' });
        next.chip_order = [...new Set(b.chip_order.map(String).filter((p) => P.includes(p)))];
      }
      if (!Object.keys(next).length) return H.json(res, 400, { error: 'nothing to save' });
      const id = (real || u).id; const old = store.getProfile(id).ui_prefs || {};
      store.updateProfile(id, { ui_prefs: { ...old, ...next } });
      H.json(res, 200, { ok: true, ...next });
    },
  });
  return { prefsOf };
}
module.exports = { createDashPreview, prefsOf, PLAYER_FRAMES };
