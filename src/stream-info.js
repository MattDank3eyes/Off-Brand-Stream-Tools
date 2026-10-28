'use strict';
// Stream info editor (chat header "Stream info" panel): read and update title + category on Kick, Twitch and YouTube
// through each platform's official API and the streamer's own OAuth connection. Rumble has no API for this (its Live
// Stream API is read-only; title/category live on the stream key's template), so it gets a link + copy instead.
//   GET  /api/stream-info                       current values, per-platform capability, recent titles
//   GET  /api/stream-info/categories?platform=&q=   autocomplete (Kick v2 categories, Twitch search/categories, YouTube videoCategories)
//   POST /api/stream-info  JSON { title, platforms:[..], category:{ kick:{id,name}, twitch:{id,name}, youtube:{id,name} } }
// Permissions (team-perms): editors and the owner/admin; moderators can't.
const H = require('./http');
const PLATFORMS = ['kick', 'rumble', 'twitch', 'x', 'youtube'];   // alphabetical
// X: the official Livestream API (api.x.com/2/openapi.json) has no update for a live broadcast, only PUT /2/broadcasts/scheduled/{id};
// streams sent to X from Rumble Studio take their title from Rumble Studio, so X is a copy-and-open row like Rumble.
const X_URL = 'https://studio.rumble.com';
const LIMITS = { kick: 100, rumble: 100, twitch: 140, x: 140, youtube: 100 };
const RUMBLE_URL = 'https://rumble.com/account/livestreaming';
const HELIX = 'https://api.twitch.tv/helix', YT = 'https://www.googleapis.com/youtube/v3';
const RECENT_MAX = 8;
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// Which platforms can take a game/category through their API: Kick + Twitch map the game itself, YouTube only has broad
// video categories (a game maps to Gaming), Rumble and X have no write API.
const CAT_SUPPORT = { kick: 'game', rumble: 'none', twitch: 'game', x: 'none', youtube: 'broad' };
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Map one unified game name onto a platform's category list: exact (normalized) name, else prefix, else first search hit;
// YouTube: exact category name, else Gaming (id 20) for games.
function pickCategory(name, items, platform) {
  const n = norm(name); const list = Array.isArray(items) ? items.filter((c) => c && c.id !== undefined && /^\d{1,20}$/.test(String(c.id))) : [];
  if (!n || !list.length) return null;
  const hit = list.find((c) => norm(c.name) === n) || (platform === 'youtube' ? list.find((c) => String(c.id) === '20') : list.find((c) => norm(c.name).startsWith(n)) || list[0]);
  return hit ? { id: String(hit.id), name: String(hit.name || '') } : null;
}

function createStreamInfo(ctx) {
  const { store, cfg } = ctx;
  const fetchImpl = (...a) => (ctx.fetchImpl || globalThis.fetch)(...a);
  const helix = () => cfg.twitchHelixBase || HELIX;
  const yt = () => cfg.youtubeApiBase || YT;
  const kickAdapter = (uid) => { try { const st = ctx.chat && ctx.chat.ensureUser(uid); const k = st && st.adapters.kick; return k && k.capabilities && k.account && k.account() ? k : null; } catch { return null; } };

  async function jfetch(url, opts, who) {
    const r = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(12000) });
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; }
    if (!r.ok) { const m = (j && ((j.error && j.error.message) || j.message || (typeof j.error === 'string' && j.error))) || r.statusText; throw Object.assign(new Error(`${who} HTTP ${r.status}: ${String(m).slice(0, 140)}`), { status: r.status }); }
    return j;
  }
  // ---- Twitch ----
  const tw = {
    state(uid) {
      const a = ctx.twitchAuth && ctx.twitchAuth.account(uid);
      if (!a) return { connected: false };
      return { connected: true, canEdit: ctx.twitchAuth.scopes(uid).includes('channel:manage:broadcast'), reconnect: ctx.twitchAuth.mode(uid) === 'oauth' || ctx.twitchAuth.enabled() ? '/settings/twitch/connect' : null };
    },
    async call(uid, method, path, body) {
      const tok = await ctx.twitchAuth.bearer(uid);
      return jfetch(helix() + path, { method, headers: { 'Client-Id': ctx.twitchAuth.clientId(uid), Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }, 'Twitch');
    },
    async read(uid) { const a = ctx.twitchAuth.account(uid); const j = await tw.call(uid, 'GET', `/channels?broadcaster_id=${encodeURIComponent(a.user_id)}`); const c = j && j.data && j.data[0]; return c ? { title: c.title || '', category: c.game_id ? { id: String(c.game_id), name: c.game_name || '' } : null } : {}; },
    async write(uid, title, cat) { const a = ctx.twitchAuth.account(uid); const body = {}; if (title) body.title = title; if (cat && cat.id) body.game_id = String(cat.id); await tw.call(uid, 'PATCH', `/channels?broadcaster_id=${encodeURIComponent(a.user_id)}`, body); },
    async search(uid, q) { const j = await tw.call(uid, 'GET', `/search/categories?first=10&query=${encodeURIComponent(q)}`); return ((j && j.data) || []).slice(0, 10).map((c) => ({ id: String(c.id), name: String(c.name || '') })); },
  };
  // ---- YouTube ----
  const ytApi = {
    state(uid) {
      const m = ctx.youtubeAuth && ctx.youtubeAuth.mode(uid);
      if (m !== 'oauth') return { connected: false, note: m ? 'Connect YouTube with Google sign-in to edit (an API key can only read).' : null, reconnect: ctx.youtubeAuth && ctx.youtubeAuth.enabled() ? '/settings/youtube/connect' : null };
      return { connected: true, canEdit: ctx.youtubeAuth.canWrite(uid), reconnect: '/settings/youtube/connect' };
    },
    async call(uid, method, path, body) {
      const tok = await ctx.youtubeAuth.bearer(uid);
      return jfetch(yt() + path, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }, 'YouTube');
    },
    async broadcast(uid) {   // the active broadcast, else the next upcoming one
      for (const status of ['active', 'upcoming']) {
        const j = await ytApi.call(uid, 'GET', `/liveBroadcasts?part=id,snippet&broadcastStatus=${status}&broadcastType=all&maxResults=5`);
        const b = j && j.items && j.items[0]; if (b) return { id: b.id, status };
      }
      return null;
    },
    async video(uid, id) { const j = await ytApi.call(uid, 'GET', `/videos?part=snippet&id=${encodeURIComponent(id)}`); return j && j.items && j.items[0]; },
    async read(uid) {
      const b = await ytApi.broadcast(uid); if (!b) return { title: '', category: null, note: 'No live or scheduled YouTube broadcast to edit.' };
      const v = await ytApi.video(uid, b.id); const s = (v && v.snippet) || {};
      return { title: s.title || '', category: s.categoryId ? { id: String(s.categoryId), name: (await ytApi.catName(uid, s.categoryId)) || '' } : null, broadcast: b.status };
    },
    async write(uid, title, cat) {
      const b = await ytApi.broadcast(uid); if (!b) throw new Error('No live or scheduled YouTube broadcast to update.');
      const v = await ytApi.video(uid, b.id); if (!v) throw new Error('YouTube did not return the broadcast video.');
      const s = v.snippet || {};
      // videos.update replaces the whole snippet: resend description/tags/language so nothing else is lost
      const snippet = { title: title || s.title, categoryId: (cat && cat.id) || s.categoryId, description: s.description || '' };
      if (Array.isArray(s.tags)) snippet.tags = s.tags; if (s.defaultLanguage) snippet.defaultLanguage = s.defaultLanguage;
      await ytApi.call(uid, 'PUT', '/videos?part=snippet', { id: b.id, snippet });
    },
    cats: null,
    async categories(uid) {
      if (ytApi.cats && ytApi.cats.exp > Date.now()) return ytApi.cats.list;
      const j = await ytApi.call(uid, 'GET', '/videoCategories?part=snippet&regionCode=US');
      const list = ((j && j.items) || []).filter((c) => c.snippet && c.snippet.assignable).map((c) => ({ id: String(c.id), name: String(c.snippet.title || '') }));
      ytApi.cats = { list, exp: Date.now() + 86400e3 }; return list;
    },
    async catName(uid, id) { try { const c = (await ytApi.categories(uid)).find((x) => x.id === String(id)); return c ? c.name : ''; } catch { return ''; } },
    async search(uid, q) { const l = q.toLowerCase(); return (await ytApi.categories(uid)).filter((c) => !l || c.name.toLowerCase().includes(l)).slice(0, 15); },
  };
  // ---- Kick ----
  const kk = {
    state(uid) {
      const k = kickAdapter(uid);
      if (!k) return { connected: false, reconnect: ctx.chat && ctx.chat.cfg.kick.enabled ? '/settings/kick/connect' : null };
      return { connected: true, canEdit: !!k.capabilities().channelWrite, reconnect: '/settings/kick/connect' };
    },
    read: async (uid) => { const k = kickAdapter(uid); return (await k.call((t) => k.api.channelInfo(t))) || {}; },
    write: async (uid, title, cat) => { const k = kickAdapter(uid); await k.call((t) => k.api.patchChannel(t, { title, categoryId: cat && cat.id })); },
    search: async (uid, q) => { const k = kickAdapter(uid); return k.call((t) => k.api.searchCategories(t, q)); },
  };
  const API = { kick: kk, twitch: tw, youtube: ytApi };

  const recentOf = (uid) => { const p = store.getProfile(uid) || {}; const r = (p.ui_prefs || {}).recent_titles; return Array.isArray(r) ? r.filter((x) => typeof x === 'string').slice(0, RECENT_MAX) : []; };
  function pushRecent(uid, title) {
    const old = { ...((store.getProfile(uid) || {}).ui_prefs || {}) };
    old.recent_titles = [title, ...recentOf(uid).filter((t) => t !== title)].slice(0, RECENT_MAX);
    store.updateProfile(uid, { ui_prefs: old });
  }

  const lastCat = (uid) => { const c = ((store.getProfile(uid) || {}).ui_prefs || {}).last_cat; return c && typeof c === 'object' ? c : {}; };
  function saveCats(uid, cats) {
    const old = { ...((store.getProfile(uid) || {}).ui_prefs || {}) };
    old.last_cat = { ...lastCat(uid), ...cats }; store.updateProfile(uid, { ui_prefs: old });
  }
  async function current(uid) {
    const out = {};
    await Promise.all(PLATFORMS.map(async (p) => {
      if (p === 'rumble') {
        out.rumble = { connected: true, canEdit: false, limit: LIMITS.rumble, manual: RUMBLE_URL, note: "Rumble doesn't allow apps to edit \u2014 we'll copy your title and open Rumble." };
        return;
      }
      if (p === 'x') {
        let xs = null; try { xs = ctx.xAuth && ctx.xAuth.state(uid); } catch { /* ignore */ }
        out.x = { connected: !!xs && !['keys_missing', 'not_connected'].includes(xs.state), canEdit: false, limit: LIMITS.x, manual: X_URL, note: 'Set your X title in Rumble Studio (it streams to X) \u2014 we\'ll copy it for you.' };
        return;
      }
      const st = { ...API[p].state(uid), limit: LIMITS[p] };
      if (st.connected) { try { Object.assign(st, await API[p].read(uid)); } catch (e) { st.error = e.message; if (e.status === 401 || e.status === 403) st.canEdit = false; } }
      if (st.connected && !st.error && !st.category) { const lc = lastCat(uid)[p]; if (lc) st.category = { ...lc, remembered: true }; }   // e.g. Kick returns no category while offline
      out[p] = st;
    }));
    return { platforms: out, order: PLATFORMS, recent: recentOf(uid), catSupport: CAT_SUPPORT };
  }

  function validate(b) {
    if (!b || typeof b !== 'object') return { error: 'bad request' };
    const title = clean(b.title, 200);
    const plats = Array.isArray(b.platforms) ? [...new Set(b.platforms.filter((p) => PLATFORMS.includes(p)))] : [];
    if (!plats.length) return { error: 'Pick at least one platform.' };
    const cat = {};
    for (const p of ['kick', 'twitch', 'youtube']) {
      const c = b.category && b.category[p];
      if (c && c.id !== undefined && c.id !== '') { if (!/^\d{1,20}$/.test(String(c.id))) return { error: `Bad ${p} category.` }; cat[p] = { id: String(c.id), name: clean(c.name, 100) }; }
    }
    // one title for every platform, optional per-platform override; one game/category mapped to each platform
    const titles = {};
    if (b.titles && typeof b.titles === 'object') for (const p of plats) { const t = clean(b.titles[p], 200); if (t) titles[p] = t; }
    const game = b.game && typeof b.game === 'object' ? clean(b.game.name, 100) : '';
    if (!title && !Object.keys(titles).length && !Object.keys(cat).length && !game) return { error: 'Enter a title or pick a category.' };
    for (const p of plats) { const t = titles[p] || title; if (t.length > LIMITS[p]) return { error: `Title is too long for ${p === 'youtube' ? 'YouTube' : p[0].toUpperCase() + p.slice(1)} (max ${LIMITS[p]} characters).` }; }
    return { value: { title, titles, platforms: plats, category: cat, game } };
  }

  async function update(uid, v) {
    const results = {};
    await Promise.all(v.platforms.map(async (p) => {
      if (p === 'rumble' || p === 'x') { results[p] = { ok: false, manual: p === 'x' ? X_URL : RUMBLE_URL, note: 'Title copied \u2014 paste it on ' + (p === 'x' ? 'Rumble Studio' : 'Rumble') + '.' }; return; }
      const st = API[p].state(uid);
      if (!st.connected) { results[p] = { ok: false, error: 'Not connected.', reconnect: st.reconnect || null }; return; }
      if (!st.canEdit) { results[p] = { ok: false, error: `Reconnect ${p === 'youtube' ? 'YouTube' : p === 'twitch' ? 'Twitch' : 'Kick'} to allow editing.`, reconnect: st.reconnect || null }; return; }
      let c = v.category[p];
      if (!c && v.game) { try { c = pickCategory(v.game, await API[p].search(uid, p === 'youtube' ? '' : v.game), p); } catch { c = null; } if (c) v.category[p] = c; }
      try { await API[p].write(uid, (v.titles && v.titles[p]) || v.title, c); results[p] = { ok: true, ...(c ? { category: c } : {}) }; }
      catch (e) { results[p] = { ok: false, error: e.message.slice(0, 200) }; }
    }));
    const okCats = {}; for (const [p, r] of Object.entries(results)) if (r.ok && v.category[p]) okCats[p] = v.category[p];
    if (Object.keys(okCats).length) saveCats(uid, okCats);
    if (v.title && Object.values(results).some((r) => r.ok)) pushRecent(uid, v.title);
    return results;
  }

  ctx.addRoutes({
    async 'GET /api/stream-info'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      H.json(res, 200, await current(u.id), { 'Cache-Control': 'no-store' });
    },
    async 'GET /api/stream-info/categories'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const p = String(req.query.get('platform') || ''); const q = clean(req.query.get('q'), 60);
      if (!API[p]) return H.json(res, 400, { error: 'unknown platform' });
      if (!ctx.limits.settings.hit('cat' + u.id, 60, 60e3).ok) return H.json(res, 429, { error: 'slow down' });
      if (!API[p].state(u.id).connected) return H.json(res, 200, { items: [] });
      if (p !== 'youtube' && q.length < 2) return H.json(res, 200, { items: [] });
      try { H.json(res, 200, { items: await API[p].search(u.id, q) }); } catch (e) { H.json(res, 502, { error: e.message.slice(0, 160), items: [] }); }
    },
    async 'POST /api/stream-info'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let b; try { b = await H.readJson(req, 8192); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      if (!ctx.limits.settings.hit('si' + u.id, 20, 60e3).ok) return H.json(res, 429, { error: 'Too many updates. Try again in a minute.' });
      const v = validate(b); if (v.error) return H.json(res, 400, { error: v.error });
      H.json(res, 200, { results: await update(u.id, v.value), recent: recentOf(u.id) });
    },
  });
  return { current, validate, update, LIMITS, PLATFORMS, RUMBLE_URL };
}
module.exports = { createStreamInfo, LIMITS, PLATFORMS, CAT_SUPPORT, pickCategory };
