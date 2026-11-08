'use strict';
// All-in-one OBS overlay: /studio/<overlay token> (1920x1080 browser source, transparent) = alerts + combined chat +
// tip goal bar + recent events. Layout (which widgets, where) and the tip goal live in profiles.overlay_cfg / profiles.goal.
// The page polls /studio/<token>/state.json (goal progress, recent events, layout); alerts and chat use their own sockets.
const fs = require('fs');
const path = require('path');
const H = require('./http');
const { versionAssets } = require('./build');

const TOKEN = '([A-Za-z0-9_-]{20,100})';
// Layout = boxes in 1920x1080 pixels (the browser source size), edited on Alerts > Overlay layout.
const W = 1920, HGT = 1080;
const WIDGETS = { alerts: 'Alerts', chat: 'Chat box', media: 'Media share', goal: 'Tip goal', viewers: 'Viewer count', emotes: 'Emote wall', top: 'Top tippers', recent: 'Recent events' };
const DEFAULT_BOXES = {
  alerts: { on: true, x: 560, y: 40, w: 800, h: 320 }, chat: { on: true, x: 1440, y: 360, w: 440, h: 680 },
  media: { on: false, x: 40, y: 40, w: 640, h: 360 }, goal: { on: true, x: 560, y: 920, w: 800, h: 130 },
  viewers: { on: false, x: 40, y: 980, w: 280, h: 60 }, emotes: { on: false, x: 0, y: 0, w: 1920, h: 1080 },
  top: { on: false, x: 40, y: 420, w: 380, h: 300 }, recent: { on: true, x: 40, y: 40, w: 380, h: 300 },
};
const MIN = { w: 80, h: 40 };
const VERTICAL_VIEWERS = { w: 200, h: 420 };   // default Viewer count box when the widget is vertical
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
  const lv = c.live && typeof c.live === 'object' ? c.live : {};
  return { chat_tts: !!c.chat_tts, boxes, live: { hidden: !!lv.hidden, paused: !!lv.paused } };   // live: dashboard Overlay controls
}
const G = require('./goal');
const goalOf = (g) => G.activeGoal(g);    // the active goal (legacy single-goal JSON is read too)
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
    count: {
      subs: db.prepare("SELECT COALESCE(SUM(CASE WHEN qty > 0 THEN qty ELSE 1 END), 0) AS s FROM tips WHERE user_id = ? AND is_test = 0 AND ts >= ? AND event_type IN ('sub', 'gift_sub')"),
      follows: db.prepare("SELECT COUNT(*) AS s FROM tips WHERE user_id = ? AND is_test = 0 AND ts >= ? AND event_type = 'follow'"),
      kicks: db.prepare("SELECT COALESCE(SUM(CASE WHEN qty > 0 THEN qty ELSE 1 END), 0) AS s FROM tips WHERE user_id = ? AND is_test = 0 AND ts >= ? AND event_type = 'kicks'"),
    },
    recent: db.prepare('SELECT ts, event_type, platform, donor, amount, currency, qty FROM tips WHERE user_id = ? AND ts >= ? ORDER BY id DESC LIMIT ?'),
  };
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  function goalState(userId) {
    const p = store.getProfile(userId);
    const g = goalOf(p.goal);
    const currency = p.currency || 'USD';
    const sum = g.kind && g.kind !== 'tips' ? q.count[g.kind].get(userId, g.since).s : q.sum.get(userId, g.since, currency).s;
    return G.progress(g, sum, currency);
  }
  // top tippers for the configured period (this stream / week / month / all time) in the channel time zone
  function leaderboard(userId) {
    const lb = G.leaderboardOf(store.getProfile(userId).ui_prefs);
    if (lb.period === 'live') return store.topSupporters(userId, lb.n);
    const tz = require('./timezone').tzFor(store, userId);
    const since = require('./stats').periodStarts(Date.now(), tz)[lb.period];
    return store.topSupportersSince(userId, since, lb.n);
  }
  function state(userId) {
    const p = store.getProfile(userId);
    return { layout: layoutOf(p.overlay_cfg), goal: goalState(userId), top: leaderboard(userId).map((t) => ({ donor: String(t.donor).slice(0, 40), total: t.total, currency: t.currency })),
      recent: q.recent.all(userId, require('./stats-reset').since(p.stats_reset, 'live', 'events'), 6).map((r) => ({ ts: r.ts, type: r.event_type, platform: r.platform, donor: String(r.donor).slice(0, 40), amount: r.amount, currency: r.currency, count: r.qty })) };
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
      // ?preview=1: the dashboard Preview panel frames this page (same origin only); never reads chat aloud there
      const preview = new URL(req.url, 'http://x').searchParams.get('preview') === '1';
      const tts = !preview && layoutOf(store.getProfile(u.id).overlay_cfg).chat_tts ? '1' : '0';
      const pol = H.csp({ ...H.GIPHY_CSP, img: [...H.GIPHY_CSP.img, 'https://files.kick.com'], frame: ["'self'", 'https://www.youtube-nocookie.com', 'https://clips.twitch.tv'] });
      if (preview) { pol['Content-Security-Policy'] = pol['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'"); pol['X-Frame-Options'] = 'SAMEORIGIN'; }
      H.send(res, 200, versionAssets(data.replace('data-chattts="0"', `data-chattts="${tts}"`)), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...pol });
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
      const prof = store.getProfile(p.u.id);
      const upd = { overlay_cfg: { ...layoutOf(prof.overlay_cfg), chat_tts: v.value.chat_tts } };
      if ('goal_title' in p.f || 'goal_target' in p.f) {     // older form: title + target of the active goal
        const st = G.goalsOf(prof.goal);
        upd.goal = { ...st, goals: st.goals.map((g) => (g.id === st.active ? { ...g, title: v.value.title, target: v.value.target, since: g.since || Date.now() } : g)) };
      }
      store.updateProfile(p.u.id, upd);
      ctx.hub.pushConfig(p.u.id);
      H.redirect(res, '/alerts?saved=studio#w-chat');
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
      store.updateProfile(u.id, { overlay_cfg: { chat_tts: cur.chat_tts, live: cur.live, boxes: v.value } });
      ctx.hub.pushConfig(u.id);
      H.json(res, 200, { ok: true, boxes: v.value, overlays: ctx.hub.overlayCount(u.id) });
    },
    async 'POST /settings/goal/reset'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const st = G.goalsOf(store.getProfile(p.u.id).goal);
      store.updateProfile(p.u.id, { goal: { ...st, goals: st.goals.map((g) => (g.id === st.active ? { ...g, since: Date.now() } : g)) } });
      ctx.hub.pushConfig(p.u.id);
      H.redirect(res, '/alerts?saved=goal_reset#goal');
    },
    // Tip goal card: action = save (edit goal_id) | new | activate | delete
    async 'POST /settings/goal'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const st = G.goalsOf(store.getProfile(p.u.id).goal);
      const id = String(p.f.goal_id || st.active), action = String(p.f.action || 'save');
      const has = st.goals.some((g) => g.id === id);
      let next = st, flash = 'goal';
      if (action === 'leaderboard') {
        const period = String(p.f.lb_period || ''), n = Number(p.f.lb_n);
        if (!Object.prototype.hasOwnProperty.call(G.LB_PERIODS, period) || !G.LB_SIZES.includes(n)) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'Pick a leaderboard period and size.' });
        const old = store.getProfile(p.u.id).ui_prefs || {};
        store.updateProfile(p.u.id, { ui_prefs: { ...old, leaderboard: { period, n } } });
        ctx.hub.pushConfig(p.u.id);
        return H.redirect(res, '/alerts?saved=leaderboard#leaderboard');
      }
      if (action === 'new') {
        if (st.goals.length >= G.MAX_GOALS) return ctx.renderSettings(req, res, p.u, { status: 400, error: `Up to ${G.MAX_GOALS} goals.` });
        const g = G.goalItem({ id: G.newId(st), title: 'New goal', target: 100, since: Date.now() });
        next = { active: g.id, goals: [...st.goals, g] };
      } else if (!has) return ctx.renderSettings(req, res, p.u, { status: 400, error: 'That goal no longer exists.' });
      else if (action === 'activate') next = { ...st, active: id };
      else if (action === 'delete') {
        const goals = st.goals.filter((g) => g.id !== id);
        next = goals.length ? { active: st.active === id ? goals[0].id : st.active, goals } : G.goalsOf({});
      } else {
        const v = G.validateGoal(p.f);
        if (v.error) return ctx.renderSettings(req, res, p.u, { status: 400, error: v.error });
        next = { ...st, goals: st.goals.map((g) => (g.id === id ? { ...g, ...v.value, since: (g.kind || 'tips') !== v.value.kind ? Date.now() : g.since || Date.now() } : g)) };
        if (p.f.make_active) next.active = id;
      }
      store.updateProfile(p.u.id, { goal: next });
      ctx.hub.pushConfig(p.u.id);
      H.redirect(res, `/alerts?saved=${flash}&goal=${encodeURIComponent(next.goals.some((g) => g.id === id) && action !== 'new' ? id : next.active)}#goal`);
    },
  });
  // Viewer widget vertical/horizontal -> box shape. Vertical: a box too short for the stacked list (< 300 px) becomes a
  // tall box (200x420, x kept, y clamped); a taller hand-sized box is left alone. Horizontal: only our vertical default
  // goes back to the horizontal default. Returns true when it changed the saved layout.
  function fitViewerBox(userId, orientation) {
    const prof = store.getProfile(userId); const l = layoutOf(prof.overlay_cfg); const b = l.boxes.viewers;
    const H0 = DEFAULT_BOXES.viewers, V0 = VERTICAL_VIEWERS;
    let to = null;
    if (orientation === 'vertical' && b.h < 300) to = V0;
    else if (orientation !== 'vertical' && b.w === V0.w && b.h === V0.h) to = H0;
    if (!to) return false;
    const keepBottom = b.y + b.h > HGT / 2;   // bottom-half boxes grow upward, top-half boxes grow downward
    const y = keepBottom ? b.y + b.h - to.h : b.y;
    const nb = { ...b, w: to.w, h: to.h, x: Math.max(0, Math.min(W - to.w, b.x)), y: Math.max(0, Math.min(HGT - to.h, y)) };
    store.updateProfile(userId, { overlay_cfg: { ...l, boxes: { ...l.boxes, viewers: nb } } });
    return true;
  }
  return { state, goalState, layoutOf, goalOf, leaderboard, fitViewerBox };
}

module.exports = { VERTICAL_VIEWERS, createStudio, validateStudio, validateBoxes, layoutOf, goalOf, WIDGETS, DEFAULT_BOXES, W, HGT };
