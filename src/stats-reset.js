'use strict';
// "Reset stats": baselines only. Nothing is deleted (tips, payments and Stripe data stay); each reset adds an entry
// { id, scope, cats, at } to profiles.stats_reset and the app counts from the latest matching baseline. Undo removes
// the newest entry within UNDO_MS (and restores the goal's previous start).
//   scope: today (today's numbers, expires at midnight) | stream (today + live widgets, 12 h) | all (everything)
//   cats:  tips (totals) | top (leaderboards) | goal (goal progress) | counters (follows/subs/KICKs/rants) | events (event history)
const SCOPES = { today: 'Today / this session', stream: 'This stream', all: 'All-time' };
const CATS = { tips: 'Tip totals', top: 'Top tippers / leaderboards', goal: 'Goal progress', counters: 'Follower / sub counters', events: 'Event history' };
const UNDO_MS = 10 * 60e3, STREAM_MS = 12 * 3600e3, MAX_ENTRIES = 50;

const entriesOf = (v) => (v && Array.isArray(v.entries) ? v.entries.filter((e) => e && SCOPES[e.scope] && Array.isArray(e.cats) && Number(e.at) > 0) : []);
// effective "count from" timestamp for a stats period ('day'|'week'|'month'|'all'|'live') and category
function since(v, period, cat, { now = Date.now(), dayStart = 0 } = {}) {
  let t = 0;
  for (const e of entriesOf(v)) {
    if (!e.cats.includes(cat)) continue;
    const applies = e.scope === 'all'
      || (e.scope === 'today' && period === 'day' && e.at >= dayStart)
      || (e.scope === 'stream' && (period === 'day' || period === 'live') && now - e.at < STREAM_MS && (period === 'live' || e.at >= dayStart));
    if (applies && e.at > t) t = e.at;
  }
  return t;
}
function validate(f) {
  const scope = String(f.scope || '');
  if (!SCOPES[scope]) return { error: 'Pick what to reset: today, this stream or all-time.' };
  const cats = Object.keys(CATS).filter((k) => f['cat_' + k]);
  if (!cats.length) return { error: 'Pick at least one thing to reset.' };
  if (scope === 'all' && String(f.confirm || '').trim() !== 'RESET') return { error: 'Type RESET to confirm an all-time reset.' };
  return { value: { scope, cats } };
}
function add(v, { scope, cats }, goalPrev, now = Date.now()) {
  const entries = entriesOf(v);
  const id = 'r' + now.toString(36) + Math.random().toString(36).slice(2, 6);
  entries.push({ id, scope, cats, at: now, ...(goalPrev ? { goalPrev } : {}) });
  while (entries.length > MAX_ENTRIES) entries.shift();
  return { entries };
}
const undoable = (v, now = Date.now()) => { const e = entriesOf(v); const last = e[e.length - 1]; return last && now - last.at < UNDO_MS ? last : null; };
// Stats page card (owner / admin only); flash comes back as ?reset=done|undone|<error>
function resetCard({ csrf, v, canReset, esc }) {
  if (!canReset) return '';
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const last = undoable(v);
  const list = entriesOf(v).slice(-5).reverse().map((e) => `<li><b>${esc(SCOPES[e.scope])}</b>: ${e.cats.map((c) => esc(CATS[c])).join(', ')} <small class="muted" data-ts="${Number(e.at)}">${new Date(e.at).toISOString().slice(0, 16).replace('T', ' ')} UTC</small></li>`).join('');
  return `<section class="card" id="reset"><div class="card-head"><h2>Reset stats</h2><span class="muted small">Payments and Stripe records are never deleted</span></div>
<p class="muted">Start counting again from now. Only what the app shows is reset: tips, payouts and your payment history stay intact, and you can undo for 10 minutes.</p>
<form method="post" action="/stats/reset" class="reset-form" id="reset-form">${h}
<fieldset class="seg"><legend>Scope</legend>${Object.entries(SCOPES).map(([k, l], i) => `<label class="seg-opt"><input type="radio" name="scope" value="${k}"${i === 0 ? ' checked' : ''}><span>${esc(l)}</span></label>`).join('')}</fieldset>
<fieldset class="reset-cats"><legend>What to reset</legend>${Object.entries(CATS).map(([k, l]) => `<label class="check"><input type="checkbox" name="cat_${k}" value="1"${k === 'tips' || k === 'counters' ? ' checked' : ''}>${esc(l)}</label>`).join('')}</fieldset>
<label class="reset-confirm" id="reset-confirm" hidden>Type <b>RESET</b> to confirm an all-time reset<input name="confirm" autocomplete="off" spellcheck="false" placeholder="RESET"></label>
<div class="row-actions"><button type="submit" class="danger">Reset stats</button></div></form>
${last ? `<form method="post" action="/stats/reset/undo" class="inline">${h}<button type="submit" class="secondary small">Undo last reset</button></form>` : ''}
${list ? `<details class="reset-hist"><summary>Recent resets</summary><ul>${list}</ul></details>` : ''}</section>`;
}
module.exports = { resetCard, SCOPES, CATS, UNDO_MS, since, validate, add, undoable, entriesOf };

// routes: POST /stats/reset, POST /stats/reset/undo (owner/admin: team-perms 'team')
function installStatsReset(ctx) {
  const { store } = ctx;
  const H = require('./http');
  const G = require('./goal');
  ctx.addRoutes({
    async 'POST /stats/reset'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = validate(p.f);
      if (v.error) return H.redirect(res, '/stats?reset=' + encodeURIComponent(v.error) + '#reset');
      const prof = store.getProfile(p.u.id); let goalPrev = null; const now = Date.now();
      const upd = {};
      if (v.value.cats.includes('goal')) {
        const st = G.goalsOf(prof.goal); const g = st.goals.find((x) => x.id === st.active);
        goalPrev = { id: g.id, since: g.since };
        upd.goal = { ...st, goals: st.goals.map((x) => (x.id === g.id ? { ...x, since: now } : x)) };
      }
      upd.stats_reset = add(prof.stats_reset, v.value, goalPrev, now);
      store.updateProfile(p.u.id, upd);
      if (ctx.hub) ctx.hub.pushConfig(p.u.id);
      H.redirect(res, '/stats?reset=done#reset');
    },
    async 'POST /stats/reset/undo'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const prof = store.getProfile(p.u.id); const last = undoable(prof.stats_reset);
      if (!last) return H.redirect(res, '/stats?reset=' + encodeURIComponent('Nothing to undo (resets can be undone for 10 minutes).') + '#reset');
      const upd = { stats_reset: { entries: entriesOf(prof.stats_reset).filter((e) => e.id !== last.id) } };
      if (last.goalPrev) {
        const st = G.goalsOf(prof.goal);
        upd.goal = { ...st, goals: st.goals.map((x) => (x.id === last.goalPrev.id ? { ...x, since: last.goalPrev.since } : x)) };
      }
      store.updateProfile(p.u.id, upd);
      if (ctx.hub) ctx.hub.pushConfig(p.u.id);
      H.redirect(res, '/stats?reset=undone#reset');
    },
  });
}
module.exports.installStatsReset = installStatsReset;
