'use strict';
// Channel time zone (IANA, profiles.ui_prefs.timezone; default America/Chicago). Every "Today / This week / This month"
// boundary on the server uses it, so the first page render and every live refresh agree, DST included.
const H = require('./http');
const DEFAULT_TZ = 'America/Chicago';
const ZONES = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return [DEFAULT_TZ, 'UTC']; } })();
const valid = (z) => typeof z === 'string' && z.length < 64 && (z === 'UTC' || ZONES.includes(z));
function zoneOf(profile) { const z = ((profile && profile.ui_prefs) || {}).timezone; return valid(z) ? z : DEFAULT_TZ; }
// minutes east of UTC for `zone` at instant `now`
function offsetMin(zone, now = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(now)).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return Math.round((asUtc - Math.floor(now / 1000) * 1000) / 60e3);
}
const tzFor = (store, userId, now = Date.now()) => offsetMin(zoneOf(store.getProfile(userId)), now);
function install(ctx) {
  const { store, auth } = ctx;
  ctx.addRoutes({
    async 'POST /settings/timezone'(req, res) {
      const u = auth.currentUser(req); if (!u) return H.redirect(res, '/login');
      const f = await H.readForm(req);
      if (!auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, require('./views').errorPage(403, 'Your session expired. Reload the page and try again.', u));
      if (!valid(f.timezone)) return H.redirect(res, '/settings?m=' + encodeURIComponent('Pick a time zone from the list.') + '#timezone', 303);
      const old = store.getProfile(u.id).ui_prefs || {};
      store.updateProfile(u.id, { ui_prefs: { ...old, timezone: f.timezone } });
      H.redirect(res, '/settings#timezone', 303);
    },
  });
}
function card(profile, csrf, esc) {
  const z = zoneOf(profile);
  return `<section class="card" id="timezone"><h2>Time zone</h2><p class="muted small">Used for "Today", "This week" and "This month" on the dashboard and stats, and for daily resets. Right now it's ${esc(new Date().toLocaleString('en-US', { timeZone: z, hour: 'numeric', minute: '2-digit', weekday: 'short' }))} there.</p>
<form method="post" action="/settings/timezone" class="row-form"><input type="hidden" name="_csrf" value="${esc(csrf)}">
<label>Channel time zone<select name="timezone" data-tz-select>${ZONES.map((x) => `<option${x === z ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
<button type="button" class="secondary small" data-tz-detect>Use this device's</button><button type="submit">Save</button></form></section>`;
}
module.exports = { DEFAULT_TZ, zoneOf, offsetMin, tzFor, install, card, valid };
