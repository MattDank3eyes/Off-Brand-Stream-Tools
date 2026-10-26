'use strict';
// All-in-one OBS overlay: /studio/<overlay token> (1920x1080 browser source, transparent) = alerts + combined chat +
// tip goal bar + recent events. Layout (which widgets, where) and the tip goal live in profiles.overlay_cfg / profiles.goal.
// The page polls /studio/<token>/state.json (goal progress, recent events, layout); alerts and chat use their own sockets.
const fs = require('fs');
const path = require('path');
const H = require('./http');

const TOKEN = '([A-Za-z0-9_-]{20,100})';
// Layout = boxes in 1920x1080 pixels (the browser source size), edited on Alerts > Overlay layout.
const W = 1920, HGT = 1080;
const WIDGETS = { alerts: 'Alerts', chat: 'Chat box', media: 'Media share', goal: 'Tip goal', viewers: 'Viewer count', emotes: 'Emote wall', top: 'Top tippers', recent: 'Recent events' };
const DEFAULT_BOXES = {
  alerts: { on: true, x: 560, y: 40, w: 800, h: 320 }, chat: { on: true, x: 1440, y: 360, w: 440, h: 680 },
  media: { on: false, x: 40, y: 40, w: 640, h: 360 }, goal: { on: true, x: 560, y: 960, w: 800, h: 90 },
  viewers: { on: false, x: 40, y: 980, w: 280, h: 60 }, emotes: { on: false, x: 0, y: 0, w: 1920, h: 1080 },
  top: { on: false, x: 40, y: 420, w: 380, h: 300 }, recent: { on: true, x: 40, y: 40, w: 380, h: 300 },
};
const MIN = { w: 80, h: 40 };
const HTML = path.join(__dirname, '..', 'public', 'studio.html');
const CTRL = /[\u0000-\u001f\u007f]/;
const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

function boxOf(raw, d) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const w = int(b.w, MIN.w, W, d.w), h = int(b.h, MIN.h, HGT, d.h);
  return { on: b.on === undefined ? d.on : !!b.on, x: int(b.x, 0, W - w, d.x), y: int(b.y, 0, HGT - h, d.y), w, h };
}
function layoutOf(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const src = c.boxes && typeof c.boxes === 'object' ? c.boxes : {};
  const boxes = {};
  for (const k of Object.keys(WIDGETS)) boxes[k] = boxOf(src[k], DEFAULT_BOXES[k]);
  return { chat_tts: !!c.chat_tts, boxes };
}
function goalOf(g) {
  const o = g && typeof g === 'object' ? g : {};
  return { title: typeof o.title === 'string' ? o.title.slice(0, 60) : '', target: Number(o.target) > 0 ? Number(o.target) : 0, since: Number(o.since) || 0 };
}
// JSON from the layout editor -> boxes (strict: unknown widget or non-numeric values refused)
function validateBoxes(body) {
  const src = body && typeof body.boxes === 'object' && body.boxes ? body.boxes : null;
  if (!src) return { error: 'boxes missing' };
  const boxes = {};
  for (const [k, b] of Object.entries(src)) {
    if (!Object.prototype.hasOwnProperty.call(WIDGETS, k)) return { error: 'unknown widget' };
    if (!b || typeof b !== 'object' || ['x', 'y', 'w', 'h'].some((f) => !Number.isFinite(Number(b[f])))) return { error: 'bad box' };
    boxes[k] = boxOf(b, DEFAULT_BOXES[k]);
  }
  for (const k of Object.keys(WIDGETS)) if (!boxes[k]) boxes[k] = { ...DEFAULT_BOXES[k] };
  return { value: boxes };
}
function validateStudio(f) {
  const title = String(f.goal_title || '').trim();
  if (title.length > 60 || CTRL.test(title)) return { error: 'Goal title: up to 60 characters.' };
  const raw = String(f.goal_target || '').trim();
  const target = raw === '' ? 0 : Number(raw);
  if (!Number.isFinite(target) || target < 0 || target > 1000000) return { error: 'Goal amount must be 0-1000000.' };
  return { value: { chat_tts: !!f.chat_tts, title, target: Math.round(target * 100) / 100 } };
}

function createStudio(ctx) {
  const { store, cfg, limits } = ctx;
  const db = store.db;
  const q = {
    sum: db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM tips WHERE user_id = ? AND is_test = 0 AND ts >= ? AND currency = ? AND event_type IN ('tip', 'rant')"),
    recent: db.prepare('SELECT ts, event_type, platform, donor, amount, currency, qty FROM tips WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
  };
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  function goalState(userId) {
    const p = store.getProfile(userId);
    const g = goalOf(p.goal);
    const currency = p.currency || 'USD';
    const current = Math.round(q.sum.get(userId, g.since, currency).s * 100) / 100;
    return { ...g, currency, current, pct: g.target ? Math.min(100, Math.round((current / g.target) * 1000) / 10) : 0 };
  }
  function state(userId) {
    const p = store.getProfile(userId);
    return { layout: layoutOf(p.overlay_cfg), goal: goalState(userId), top: store.topSupporters(userId, 5).map((t) => ({ donor: String(t.donor).slice(0, 40), total: t.total, currency: t.currency })),
      recent: q.recent.all(userId, 6).map((r) => ({ ts: r.ts, type: r.event_type, platform: r.platform, donor: String(r.donor).slice(0, 40), amount: r.amount, currency: r.currency, count: r.qty })) };
  }
  const userFor = (req, res, token) => {
    if (!limits.badToken.blocked(ip(req), 30).ok) { H.json(res, 429, { error: 'too many requests' }); return null; }
    const u = store.getUserByOverlayToken(token);
    if (!u) { limits.badToken.hit(ip(req), 30, 60e3); H.json(res, 404, { error: 'not found' }); return null; }
    return u;
  };
  ctx.addDynamic('GET', new RegExp(`^/studio/${TOKEN}$`), (req, res, m) => {
    const u = userFor(req, res, m[1]); if (!u) return;
    fs.readFile(HTML, 'utf8', (err, data) => {
      if (err) return H.json(res, 500, { error: 'overlay missing' });
      const tts = layoutOf(store.getProfile(u.id).overlay_cfg).chat_tts ? '1' : '0';
      H.send(res, 200, data.replace('data-chattts="0"', `data-chattts="${tts}"`), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache',
        ...H.csp({ ...H.GIPHY_CSP, img: [...H.GIPHY_CSP.img, 'https://files.kick.com'], frame: ["'self'", 'https://www.youtube-nocookie.com', 'https://clips.twitch.tv'] }) });
    });
  });
  ctx.addDynamic('GET', new RegExp(`^/studio/${TOKEN}/state\\.json$`), (req, res, m) => {
    const u = userFor(req, res, m[1]); if (!u) return;
    H.json(res, 200, state(u.id), { 'Cache-Control': 'no-store' });
  });
  ctx.addRoutes({
    async 'POST /settings/studio'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = validateStudio(p.f);
      if (v.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: v.error });
      const prof = store.getProfile(p.u.id); const old = goalOf(prof.goal);
      store.updateProfile(p.u.id, { overlay_cfg: { ...layoutOf(prof.overlay_cfg), chat_tts: v.value.chat_tts }, goal: { title: v.value.title, target: v.value.target, since: old.since || Date.now() } });
      ctx.hub.pushConfig(p.u.id);
      H.redirect(res, '/settings?saved=studio#studio');
    },
    // layout editor (Alerts tab): JSON + X-CSRF-Token; pushed live to connected overlays (no OBS refresh needed)
    async 'POST /api/studio/layout'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      if (!limits.settings.hit('layout:u' + u.id, 60, 60e3).ok) return H.json(res, 429, { error: 'too many saves' });
      let body; try { body = await H.readJson(req); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const v = validateBoxes(body);
      if (v.error) return H.json(res, 400, { error: v.error });
      const cur = layoutOf(store.getProfile(u.id).overlay_cfg);
      store.updateProfile(u.id, { overlay_cfg: { chat_tts: cur.chat_tts, boxes: v.value } });
      ctx.hub.pushConfig(u.id);
      H.json(res, 200, { ok: true, boxes: v.value, overlays: ctx.hub.overlayCount(u.id) });
    },
    async 'POST /settings/goal/reset'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const g = goalOf(store.getProfile(p.u.id).goal);
      store.updateProfile(p.u.id, { goal: { ...g, since: Date.now() } });
      H.redirect(res, '/settings?saved=goal_reset#studio');
    },
  });
  return { state, goalState, layoutOf, goalOf };
}

module.exports = { createStudio, validateStudio, validateBoxes, layoutOf, goalOf, WIDGETS, DEFAULT_BOXES, W, HGT };
