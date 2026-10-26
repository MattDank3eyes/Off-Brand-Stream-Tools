'use strict';
// All-in-one OBS overlay: /studio/<overlay token> (1920x1080 browser source, transparent) = alerts + combined chat +
// tip goal bar + recent events. Layout (which widgets, where) and the tip goal live in profiles.overlay_cfg / profiles.goal.
// The page polls /studio/<token>/state.json (goal progress, recent events, layout); alerts and chat use their own sockets.
const fs = require('fs');
const path = require('path');
const H = require('./http');

const TOKEN = '([A-Za-z0-9_-]{20,100})';
const WIDGETS = { alerts: 'Alerts', chat: 'Chat', goal: 'Tip goal', recent: 'Recent events' };
const POSITIONS = { 'top-left': 'Top left', 'top-center': 'Top center', 'top-right': 'Top right', 'middle-left': 'Middle left', 'center': 'Center', 'middle-right': 'Middle right',
  'bottom-left': 'Bottom left', 'bottom-center': 'Bottom center', 'bottom-right': 'Bottom right' };
const DEFAULT_LAYOUT = { alerts: { on: true, pos: 'top-center' }, chat: { on: true, pos: 'bottom-left' }, goal: { on: true, pos: 'bottom-center' }, recent: { on: true, pos: 'top-right' }, chat_tts: false };
const HTML = path.join(__dirname, '..', 'public', 'studio.html');
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const CTRL = /[\u0000-\u001f\u007f]/;

function layoutOf(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const out = { chat_tts: !!c.chat_tts };
  for (const k of Object.keys(WIDGETS)) {
    const w = c[k] && typeof c[k] === 'object' ? c[k] : {};
    out[k] = { on: w.on === undefined ? DEFAULT_LAYOUT[k].on : !!w.on, pos: has(POSITIONS, w.pos) ? w.pos : DEFAULT_LAYOUT[k].pos };
  }
  return out;
}
function goalOf(g) {
  const o = g && typeof g === 'object' ? g : {};
  return { title: typeof o.title === 'string' ? o.title.slice(0, 60) : '', target: Number(o.target) > 0 ? Number(o.target) : 0, since: Number(o.since) || 0 };
}
function validateStudio(f) {
  const layout = { chat_tts: !!f.chat_tts };
  for (const k of Object.keys(WIDGETS)) {
    const pos = String(f[`${k}_pos`] || DEFAULT_LAYOUT[k].pos);
    if (!has(POSITIONS, pos)) return { error: 'Unknown position.' };
    layout[k] = { on: !!f[`${k}_on`], pos };
  }
  const title = String(f.goal_title || '').trim();
  if (title.length > 60 || CTRL.test(title)) return { error: 'Goal title: up to 60 characters.' };
  const raw = String(f.goal_target || '').trim();
  const target = raw === '' ? 0 : Number(raw);
  if (!Number.isFinite(target) || target < 0 || target > 1000000) return { error: 'Goal amount must be 0-1000000.' };
  return { value: { layout, title, target: Math.round(target * 100) / 100 } };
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
    return { layout: layoutOf(p.overlay_cfg), goal: goalState(userId),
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
        ...H.csp({ ...H.GIPHY_CSP, img: [...H.GIPHY_CSP.img, 'https://files.kick.com'], frame: ['https://www.youtube-nocookie.com', 'https://clips.twitch.tv'] }) });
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
      const old = goalOf(store.getProfile(p.u.id).goal);
      store.updateProfile(p.u.id, { overlay_cfg: v.value.layout, goal: { title: v.value.title, target: v.value.target, since: old.since || Date.now() } });
      H.redirect(res, '/settings?saved=studio#studio');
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

module.exports = { createStudio, validateStudio, layoutOf, goalOf, WIDGETS, POSITIONS, DEFAULT_LAYOUT };
