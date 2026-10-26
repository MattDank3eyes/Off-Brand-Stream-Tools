'use strict';
// Live overlay controls (dashboard card, Alerts tab, pop-out chat and the OBS chat dock):
//   master show/hide (fade), per-widget on/off, pause alerts (held server-side; play or discard on resume), skip current.
// Session routes (team roles: editors everything, mods pause/resume/skip only - see team-perms):
//   GET /api/overlay/control, POST /api/overlay/visibility {hidden?|widget,on}, POST /api/overlay/alerts {action: pause|resume|skip, then?: play|discard}
// Token routes for the OBS dock (same private token as the overlay): GET/POST /dock/overlay/<token>[/visibility|/alerts]
const H = require('./http');
const { layoutOf, WIDGETS } = require('./studio');
const TOKEN = '([A-Za-z0-9_-]{20,100})';

function createOverlayControl(ctx) {
  const { store, cfg, limits } = ctx;
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  function state(uid) {
    const l = layoutOf(store.getProfile(uid).overlay_cfg);
    return { hidden: l.live.hidden, paused: l.live.paused, held: ctx.hub.heldCount(uid), overlays: ctx.hub.overlayCount(uid),
      widgets: Object.fromEntries(Object.keys(WIDGETS).map((k) => [k, !!l.boxes[k].on])), labels: WIDGETS };
  }
  function save(uid, fn) {
    const p = store.getProfile(uid); const l = layoutOf(p.overlay_cfg);
    fn(l);
    store.updateProfile(uid, { overlay_cfg: { chat_tts: l.chat_tts, boxes: l.boxes, live: l.live } });
    ctx.hub.pushConfig(uid);
  }
  function visibility(uid, b) {
    if (b.widget !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(WIDGETS, b.widget)) return { status: 400, body: { error: 'unknown widget' } };
      save(uid, (l) => { l.boxes[b.widget].on = !!b.on; });
    } else if (b.hidden !== undefined) save(uid, (l) => { l.live.hidden = !!b.hidden; });
    else return { status: 400, body: { error: 'nothing to change' } };
    return { status: 200, body: state(uid) };
  }
  function alerts(uid, b) {
    const a = String(b.action || '');
    if (a === 'skip') { ctx.hub.skip(uid); return { status: 200, body: state(uid) }; }
    if (a === 'pause') { save(uid, (l) => { l.live.paused = true; }); return { status: 200, body: state(uid) }; }
    if (a === 'resume') {
      const then = b.then === 'discard' ? 'discard' : 'play';
      save(uid, (l) => { l.live.paused = false; });
      const r = ctx.hub.release(uid, then === 'play');
      return { status: 200, body: { ...state(uid), ...r } };
    }
    return { status: 400, body: { error: 'unknown action' } };
  }
  async function body(req, res) {
    if (!H.contentTypeIs(req, 'application/json')) { H.json(res, 415, { error: 'send JSON' }); return null; }
    try { return await H.readJson(req, 1024); } catch { H.json(res, 400, { error: 'bad JSON' }); return null; }
  }
  const out = (res, r) => H.json(res, r.status, r.body, { 'Cache-Control': 'no-store' });
  ctx.addRoutes({
    'GET /api/overlay/control'(req, res) {
      const u = ctx.auth.currentUser(req); if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, state(u.id), { 'Cache-Control': 'no-store' });
    },
    async 'POST /api/overlay/visibility'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      const b = await body(req, res); if (b) out(res, visibility(u.id, b));
    },
    async 'POST /api/overlay/alerts'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      const b = await body(req, res); if (b) out(res, alerts(u.id, b));
    },
  });
  // OBS dock: the private dock/overlay token is the credential (no cookies in an OBS dock); JSON only, so no simple-form CSRF
  const byToken = (req, res, t) => {
    if (!limits.badToken.blocked(ip(req), 30).ok) { H.json(res, 429, { error: 'too many requests' }); return null; }
    const u = store.getUserByOverlayToken(t);
    if (!u) { limits.badToken.hit(ip(req), 30, 60e3); H.json(res, 404, { error: 'not found' }); return null; }
    return u;
  };
  ctx.addDynamic('GET', new RegExp(`^/dock/overlay/${TOKEN}$`), (req, res, m) => { const u = byToken(req, res, m[1]); if (u) H.json(res, 200, state(u.id), { 'Cache-Control': 'no-store' }); });
  ctx.addDynamic('POST', new RegExp(`^/dock/overlay/${TOKEN}/(visibility|alerts)$`), async (req, res, m) => {
    const u = byToken(req, res, m[1]); if (!u) return;
    if (!limits.settings.hit('ovc:u' + u.id, 120, 60e3).ok) return H.json(res, 429, { error: 'too many requests' });
    const b = await body(req, res); if (!b) return;
    out(res, m[2] === 'visibility' ? visibility(u.id, b) : alerts(u.id, b));
  });
  return { state };
}
module.exports = { createOverlayControl };
