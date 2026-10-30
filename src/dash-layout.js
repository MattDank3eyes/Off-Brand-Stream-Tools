'use strict';
// Customizable dashboard: two columns of cards, per-user order / hidden / collapsed + which stat tiles show.
// Saved in profiles.ui_prefs.dash via POST /api/dash/layout (JSON + X-CSRF-Token). Phones: one column in the same order.
const CARDS = {
  preview: 'Preview', scenes: 'OBS scenes', audio: 'OBS audio', overlay: 'Overlay controls', media: 'Media queue', streaminfo: 'Stream info', teamchat: 'Team chat', chat: 'Live chat', tiles: 'Stats tiles', breakdown: 'Platform breakdown',
  events: 'Recent events', top: 'Top tippers', goal: 'Tip goal', tts: 'Chat TTS', links: 'Links', test: 'Test alert', connections: 'Connections',
};
const TILES = { tips: 'Tips', viewers: 'Viewers now', chat: 'Chat messages', follows: 'Follows', subs: 'Subs', kicks: 'KICKs', rants: 'Rants', tiktok: 'TikTok followers' };
const DEFAULT = {
  left: ['preview', 'scenes', 'audio', 'tiles', 'breakdown', 'events', 'links'],
  right: ['chat', 'streaminfo', 'overlay', 'media', 'tts', 'goal', 'top', 'test', 'connections'],
  hidden: [], collapsed: ['breakdown'], tiles: Object.keys(TILES),
};
const known = (a, set) => (Array.isArray(a) ? [...new Set(a.filter((k) => Object.prototype.hasOwnProperty.call(set, k)))] : null);
function layoutOf(raw) {
  const o = raw && typeof raw === 'object' ? raw : null;
  if (!o) return { ...JSON.parse(JSON.stringify(DEFAULT)), custom: false };
  const left = known(o.left, CARDS) || [], right = (known(o.right, CARDS) || []).filter((k) => !left.includes(k));
  const hidden = (known(o.hidden, CARDS) || []).filter((k) => !left.includes(k) && !right.includes(k));
  // cards added in later versions land in their default column
  for (const k of Object.keys(CARDS)) if (![...left, ...right, ...hidden].includes(k)) (DEFAULT.left.includes(k) ? left : right).push(k);
  return { left, right, hidden, collapsed: known(o.collapsed, CARDS) || [], tiles: known(o.tiles, TILES) || Object.keys(TILES), custom: true };
}
function validate(b) {
  if (!b || typeof b !== 'object') return { error: 'bad layout' };
  if (b.reset === true) return { value: null };
  for (const f of ['left', 'right', 'hidden', 'collapsed', 'tiles']) if (b[f] !== undefined && !Array.isArray(b[f])) return { error: f + ' must be a list' };
  const all = [...(b.left || []), ...(b.right || []), ...(b.hidden || []), ...(b.collapsed || [])];
  if (all.some((k) => !Object.prototype.hasOwnProperty.call(CARDS, k))) return { error: 'unknown card' };
  if ((b.tiles || []).some((k) => !Object.prototype.hasOwnProperty.call(TILES, k))) return { error: 'unknown tile' };
  const l = layoutOf(b);
  return { value: { left: l.left, right: l.right, hidden: l.hidden, collapsed: l.collapsed, tiles: l.tiles } };
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function wrap(k, html, lay) {
  const col = lay.collapsed.includes(k);
  return `<div class="dc${col ? ' collapsed' : ''}" data-card="${k}" data-label="${esc(CARDS[k])}">${html}</div>`;
}
function install(ctx) {
  const H = require('./http'); const { store } = ctx;
  ctx.addRoutes({
    async 'POST /api/dash/layout'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      if (u.team && u.team.role !== 'owner') return H.json(res, 403, { error: 'Only the channel owner can change the dashboard layout.' });
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let b; try { b = await H.readJson(req, 4096); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const v = validate(b); if (v.error) return H.json(res, 400, { error: v.error });
      const old = { ...(store.getProfile(u.id).ui_prefs || {}) };
      if (v.value) old.dash = v.value; else delete old.dash;
      store.updateProfile(u.id, { ui_prefs: old });
      H.json(res, 200, { ok: true, layout: layoutOf(old.dash) });
    },
  });
}
module.exports = { CARDS, TILES, DEFAULT, layoutOf, validate, wrap, install };
