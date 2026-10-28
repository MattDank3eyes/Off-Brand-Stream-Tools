'use strict';
// Settings > Overlays & setup: All-in-one overlay card (widgets, positions, tip goal) and the OBS dock card.
const { esc, copyRow } = require('./views');

function studioCard({ csrf, base, token, layout }) {
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const url = `${base}/studio/${token}`;
  return `<section class="card" id="studio"><div class="card-head"><h2>All-in-one overlay</h2><span class="pill soon">1920x1080</span></div>
<p class="muted">One browser source for everything: alerts, combined chat, tip goal and recent events. In OBS: Sources &rarr; + &rarr; Browser, paste the URL, width <b>1920</b>, height <b>1080</b>. Background is transparent.</p>
${copyRow('studio-url', url, 'All-in-one overlay URL')}
<form method="post" action="/settings/studio" class="studio-form">${h}
<p class="muted">Place and size every widget in the <a href="/alerts#layout">Alerts &rarr; Overlay layout</a> editor. Set up your tip goal under <a href="#goal">Tip goal</a>.</p>
<label class="check"><input type="checkbox" name="chat_tts" value="1"${layout.chat_tts ? ' checked' : ''}>Read chat aloud from this overlay (turn off if a separate chat overlay already does)</label>
<div class="row-actions"><button type="submit">Save overlay</button><a class="btn secondary" href="${esc(url)}" target="_blank" rel="noopener">Open overlay</a></div></form></section>`;
}

// Tip goal card: saved goals (one active) + editor with live preview (public/static/goal-editor.js + goal-bar.js)
function goalCard({ csrf, goals, state, selected }) {
  const G = require('./goal');
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const g = goals.goals.find((x) => x.id === selected) || goals.goals.find((x) => x.id === goals.active);
  const isActive = g.id === goals.active;
  const prog = isActive ? state : G.progress(g, 0, state.currency);
  const chips = goals.goals.map((x) => `<a class="goal-chip${x.id === g.id ? ' sel' : ''}" href="/alerts?goal=${esc(x.id)}#goal"${x.id === g.id ? ' aria-current="true"' : ''}><span>${esc(x.title || 'Untitled goal')}</span>${x.id === goals.active ? '<span class="pill ok">Active</span>' : ''}</a>`).join('');
  const styles = Object.entries(G.STYLES).map(([k, l]) => `<label class="gs-tile"><input type="radio" name="goal_style" value="${k}"${g.style === k ? ' checked' : ''}><span class="gs-demo gs-${k}"><i></i></span><span>${esc(l)}</span></label>`).join('');
  const show = Object.entries(G.SHOW).map(([k, l]) => `<option value="${k}"${g.show === k ? ' selected' : ''}>${esc(l)}</option>`).join('');
  const PRE = [['#8b5cf6', '#1b1f2a', '#ffffff', 'Off-Brand'], ['#f59e0b', '#1a130a', '#ffffff', 'Amber'], ['#ff5f6d', '#22121a', '#ffffff', 'Rose'], ['#22c7ff', '#0f1a24', '#ffffff', 'Ice'], ['#ffb300', '#221a0c', '#fff6e0', 'Gold'], ['#ffffff', '#111318', '#ffffff', 'Mono']];
  const presets = PRE.map(([f, t, x, l]) => `<button type="button" class="swatch-btn" data-gp="${f},${t},${x}" title="${esc(l)}" aria-label="${esc(l)} colors"><span class="sw-${l.toLowerCase().replace(/[^a-z]/g, '')}"></span></button>`).join('');
  const money = (a) => `${Number(a).toFixed(2)} ${esc(state.currency)}`;
  return `<section class="card" id="goal"><div class="card-head"><h2>Tip goal</h2><span class="muted inline">Shows on your overlay, tip page and layout preview</span></div>
<div class="goal-chips">${chips}<form method="post" action="/settings/goal" class="inline">${h}<input type="hidden" name="action" value="new"><button type="submit" class="ghost small"${goals.goals.length >= G.MAX_GOALS ? ' disabled' : ''}>+ New goal</button></form></div>
<div class="goal-ed">
<form method="post" action="/settings/goal" id="goal-form" class="goal-form" data-currency="${esc(state.currency)}" data-kind="${esc(g.kind || 'tips')}" data-current="${esc(prog.current)}" data-start="${esc(g.start)}" data-ends="${esc(g.ends || '')}">${h}
<input type="hidden" name="goal_id" value="${esc(g.id)}"><input type="hidden" name="tz_offset" id="goal-tz" value="0">
<label>Goal name<input name="goal_title" maxlength="60" value="${esc(g.title)}" placeholder="New mic fund"></label>
<label>Goal counts<select name="goal_kind">${Object.entries(G.KINDS).map(([k, l]) => `<option value="${k}"${(g.kind || 'tips') === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select><small class="muted">Money goals use your currency; the others count events since the goal started.</small></label>
<div class="grid-2"><label><span id="goal-tl" data-cur="${esc(state.currency)}">Target (${(g.kind || 'tips') === 'tips' ? esc(state.currency) : esc(G.UNITS[g.kind])})</span><input type="number" name="goal_target" min="0" max="1000000" step="${(g.kind || 'tips') === 'tips' ? '0.01' : '1'}" value="${g.target || ''}" placeholder="e.g. 250"><small>0 or empty hides the goal</small></label>
<label><span id="goal-sl">Starting ${(g.kind || 'tips') === 'tips' ? 'amount' : 'count'}</span><input type="number" name="goal_start" min="0" max="1000000" step="${(g.kind || 'tips') === 'tips' ? '0.01' : '1'}" value="${g.start || ''}" placeholder="0"><small id="goal-sh">${(g.kind || 'tips') === 'tips' ? 'Count tips from before you set this up' : 'Count events from before you set this up'}</small></label></div>
<div class="grid-2"><label>Ends (optional)<input type="datetime-local" name="goal_ends" id="goal-ends"><small>Shows a countdown. Leave empty for no end.</small></label>
<label>Show amount as<select name="goal_show">${show}</select></label></div>
<span class="field-label">Bar style</span><div class="gs-tiles">${styles}</div>
<span class="field-label">Colors</span><div class="goal-colors"><label class="color-field">Fill<input type="color" name="goal_fill" value="${esc(g.fill)}"></label><label class="color-field">Background<input type="color" name="goal_track" value="${esc(g.track)}"></label><label class="color-field">Text<input type="color" name="goal_text" value="${esc(g.text)}"></label><div class="swatches" aria-label="Color presets">${presets}</div></div>
<label class="check"><input type="checkbox" name="goal_celebrate" value="1"${g.celebrate ? ' checked' : ''}>Celebrate when the goal is reached (confetti on the overlay)</label>
<label class="check"><input type="checkbox" name="goal_on_tip" value="1"${g.on_tip ? ' checked' : ''}>Show on my tip page</label>
${isActive ? '' : '<label class="check"><input type="checkbox" name="make_active" value="1" checked>Make this the active goal</label>'}
<div class="row-actions"><button type="submit" name="action" value="save">Save goal</button>${isActive ? '' : `<button type="submit" name="action" value="activate" class="secondary">Make active</button>`}</div></form>
<div class="goal-side"><span class="field-label">Live preview</span><div class="goal-stage" id="goal-stage"><div class="goal-prev" id="goal-prev"></div></div>
<div class="row wrap"><label class="inline-label">Preview progress<input type="range" id="goal-sim" min="0" max="120" value="${Math.round(prog.pct) || 40}"></label><button type="button" class="secondary small" id="goal-party">Preview celebration</button></div>
${isActive && g.target ? `<p class="muted small">Now: ${money(prog.current)} of ${money(g.target)} (${prog.pct}%) since ${new Date(g.since).toISOString().slice(0, 10)}. Real tips and rants count; test tips don't.</p>
<form method="post" action="/settings/goal/reset" class="inline" data-confirm="Start the goal over from the starting amount?">${h}<button type="submit" class="ghost small">Reset progress</button></form>` : isActive ? '' : '<p class="muted small">Not active. Progress counts tips since this goal was created.</p>'}
${goals.goals.length > 1 || g.title || g.target ? `<form method="post" action="/settings/goal" class="inline" data-confirm="Delete this goal?">${h}<input type="hidden" name="goal_id" value="${esc(g.id)}"><button type="submit" name="action" value="delete" class="ghost small">Delete goal</button></form>` : ''}
</div></div></section>`;
}

function dockCard({ base, token }) {
  const url = `${base}/dock/chat/${token}`;
  return `<section class="card" id="obs-dock"><div class="card-head"><h2>Chat dock for OBS</h2></div>
<p class="muted">Your combined chat as an OBS panel next to your scenes: selectable, copyable text, platform filters and auto-scroll.</p>
${copyRow('dock-url', url, 'Chat dock URL')}
<ol class="steps"><li>In OBS: <b>Docks</b> &rarr; <b>Custom Browser Docks&hellip;</b></li><li>Dock name: <i>Chat</i>, URL: paste the link above, then <b>Apply</b>.</li><li>Drag the new panel wherever you like. Keep the URL private.</li></ol>
<p class="muted">Signed in on this site? Use <a href="/chat/popout" data-popout>Pop out chat</a> for a separate window.</p></section>`;
}
function leaderboardCard({ csrf, lb }) {
  const G = require('./goal');
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="action" value="leaderboard">`;
  return `<section class="card" id="leaderboard"><div class="card-head"><h2>Leaderboard</h2><span class="muted inline">Top tippers on your overlay widget, dashboard and tip page</span></div>
<form method="post" action="/settings/goal" class="row-form">${h}
<label>Period<select name="lb_period">${Object.entries(G.LB_PERIODS).map(([k, l]) => `<option value="${k}"${lb.period === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
<label>Show top<select name="lb_n">${G.LB_SIZES.map((n) => `<option value="${n}"${lb.n === n ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
<button type="submit">Save leaderboard</button></form>
<p class="muted small">Week and month follow your channel time zone. "Reset stats" for top tippers still clears every period.</p></section>`;
}
module.exports = { leaderboardCard, goalCard, studioCard, dockCard };
