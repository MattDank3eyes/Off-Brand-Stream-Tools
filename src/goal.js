'use strict';
// Tip goals: several saved goals, one active. Stored in profiles.goal (JSON):
//   { active: 'g1', goals: [{ id, title, target, start, ends, since, style, fill, track, text, show, celebrate, on_tip }] }
// Legacy shape { title, target, since } is read as one goal. Progress = start + real tips/rants (profile currency) since `since`.
const STYLES = { slim: 'Slim', chunky: 'Chunky', glow: 'Rounded glow', segments: 'Segmented' };
// what the goal counts: money (tips + rants, profile currency) or a number of events
const KINDS = { tips: 'Tips & rants (money)', subs: 'Subs (gifted count too)', follows: 'Follows', kicks: 'Kick KICKs' };
// leaderboard (top tippers widget, dashboard card, tip page): period + size, profiles.ui_prefs.leaderboard
const UNITS = { tips: '', subs: 'subs', follows: 'follows', kicks: 'KICKs' };
const LB_PERIODS = { live: 'This stream (since last reset)', week: 'This week', month: 'This month', all: 'All time' };
const LB_SIZES = [3, 5, 10];
function leaderboardOf(prefs) { const o = (prefs && prefs.leaderboard) || {}; return { period: Object.prototype.hasOwnProperty.call(LB_PERIODS, o.period) ? o.period : 'live', n: LB_SIZES.includes(Number(o.n)) ? Number(o.n) : 5 }; }
const SHOW = { both: '$X / $Y and %', amount: '$X / $Y', pct: 'Percent only' };
const DEF = { kind: 'tips', title: '', target: 0, start: 0, ends: 0, since: 0, style: 'glow', fill: '#8b5cf6', track: '#1b1f2a', text: '#ffffff', show: 'both', celebrate: true, on_tip: true };
const MAX_GOALS = 10;
const HEX = /^#[0-9a-f]{6}$/;
const CTRL = /[\u0000-\u001f\u007f]/;
const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(max, Math.round(n * 100) / 100) : 0; };

function goalItem(o, i = 0) {
  const g = o && typeof o === 'object' ? o : {};
  return {
    id: typeof g.id === 'string' && /^g[0-9a-z]{1,12}$/.test(g.id) ? g.id : 'g' + (i + 1),
    kind: Object.prototype.hasOwnProperty.call(KINDS, g.kind) ? g.kind : 'tips',
    title: typeof g.title === 'string' ? g.title.slice(0, 60) : '',
    target: num(g.target, 1e6), start: num(g.start, 1e6), ends: Number(g.ends) > 0 ? Number(g.ends) : 0, since: Number(g.since) || 0,
    style: Object.prototype.hasOwnProperty.call(STYLES, g.style) ? g.style : DEF.style,
    fill: HEX.test(g.fill) ? g.fill : DEF.fill, track: HEX.test(g.track) ? g.track : DEF.track, text: HEX.test(g.text) ? g.text : DEF.text,
    show: Object.prototype.hasOwnProperty.call(SHOW, g.show) ? g.show : DEF.show,
    celebrate: g.celebrate === undefined ? true : !!g.celebrate, on_tip: g.on_tip === undefined ? true : !!g.on_tip,
  };
}
// -> { active, goals[] } (always at least one goal)
function goalsOf(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  let goals = Array.isArray(o.goals) ? o.goals.slice(0, MAX_GOALS).map(goalItem) : [goalItem(o, 0)];
  if (!goals.length) goals = [goalItem({}, 0)];
  const seen = new Set(); goals = goals.filter((g) => !seen.has(g.id) && seen.add(g.id));
  const active = goals.some((g) => g.id === o.active) ? o.active : goals[0].id;
  return { active, goals };
}
const activeGoal = (raw) => { const s = goalsOf(raw); return s.goals.find((g) => g.id === s.active); };
const newId = (s) => { for (let i = 1; ; i++) if (!s.goals.some((g) => g.id === 'g' + i)) return 'g' + i; };

// Settings form -> goal fields
function validateGoal(f, { tz } = {}) {
  const title = String(f.goal_title || '').trim();
  if (title.length > 60 || CTRL.test(title)) return { error: 'Goal title: up to 60 characters.' };
  const nums = {};
  for (const [k, label] of [['goal_target', 'Goal amount'], ['goal_start', 'Starting amount']]) {
    const raw = String(f[k] || '').trim(); const n = raw === '' ? 0 : Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) return { error: `${label} must be 0-1000000.` };
    nums[k] = Math.round(n * 100) / 100;
  }
  let ends = 0;
  const e = String(f.goal_ends || '').trim();
  if (e) {
    // datetime-local (browser local time); the page also sends the browser's UTC offset in minutes
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(e);
    if (!m) return { error: 'End date: pick a date and time.' };
    const off = Number(f.tz_offset); const offset = Number.isFinite(off) && Math.abs(off) <= 840 ? off : (tz || 0);
    ends = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) + offset * 60e3;
  }
  const g = {};
  for (const k of ['fill', 'track', 'text']) {
    const v = String(f['goal_' + k] || DEF[k]).toLowerCase();
    if (!HEX.test(v)) return { error: 'Goal colors must be #rrggbb.' };
    g[k] = v;
  }
  const kind = String(f.goal_kind || 'tips');
  if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) return { error: 'Unknown goal type.' };
  if (kind !== 'tips') { nums.goal_target = Math.round(nums.goal_target); nums.goal_start = Math.round(nums.goal_start); }
  const style = String(f.goal_style || DEF.style), show = String(f.goal_show || DEF.show);
  if (!Object.prototype.hasOwnProperty.call(STYLES, style)) return { error: 'Unknown bar style.' };
  if (!Object.prototype.hasOwnProperty.call(SHOW, show)) return { error: 'Unknown amount display.' };
  return { value: { kind, title, target: nums.goal_target, start: nums.goal_start, ends, style, show, ...g, celebrate: !!f.goal_celebrate, on_tip: !!f.goal_on_tip } };
}
// progress for one goal given the summed tips since goal.since
function progress(g, sum, currency) {
  if (g.kind && g.kind !== 'tips') currency = '';   // count goal: no currency
  const current = Math.round((g.start + sum) * 100) / 100;
  return { ...g, currency, unit: UNITS[g.kind] || '', current, pct: g.target ? Math.min(100, Math.round((current / g.target) * 1000) / 10) : 0, reached: g.target > 0 && current >= g.target, ended: g.ends > 0 && Date.now() >= g.ends };
}

module.exports = { UNITS, KINDS, LB_PERIODS, LB_SIZES, leaderboardOf, STYLES, SHOW, DEF, MAX_GOALS, goalItem, goalsOf, activeGoal, newId, validateGoal, progress };
