'use strict';
// Settings > Overlays & setup: All-in-one overlay card (widgets, positions, tip goal) and the OBS dock card.
const { esc, copyRow } = require('./views');
const S = require('./studio');

function studioCard({ csrf, base, token, layout, goal }) {
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const url = `${base}/studio/${token}`;
  const rows = Object.entries(S.WIDGETS).map(([k, label]) => `<div class="w-row"><label class="switch"><input type="checkbox" role="switch" name="${k}_on" value="1"${layout[k].on ? ' checked' : ''}><span class="switch-label">${esc(label)}</span></label>
<select name="${k}_pos" aria-label="${esc(label)} position">${Object.entries(S.POSITIONS).map(([v, l]) => `<option value="${v}"${layout[k].pos === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`).join('');
  const pct = goal.target ? Math.min(100, Math.round((goal.current / goal.target) * 100)) : 0;
  const money = (a) => `${Number(a).toFixed(2)} ${esc(goal.currency)}`;
  return `<section class="card" id="studio"><div class="card-head"><h2>All-in-one overlay</h2><span class="pill soon">1920x1080</span></div>
<p class="muted">One browser source for everything: alerts, combined chat, tip goal and recent events. In OBS: Sources &rarr; + &rarr; Browser, paste the URL, width <b>1920</b>, height <b>1080</b>. Background is transparent.</p>
${copyRow('studio-url', url, 'All-in-one overlay URL')}
<form method="post" action="/settings/studio" class="studio-form">${h}
<div class="studio-grid"><div><h3>Widgets</h3><div class="w-rows">${rows}</div>
<label class="check"><input type="checkbox" name="chat_tts" value="1"${layout.chat_tts ? ' checked' : ''}>Read chat aloud from this overlay (turn off if your separate chat overlay already does)</label></div>
<div><h3>Tip goal</h3>
<label>Goal title<input name="goal_title" maxlength="60" value="${esc(goal.title)}" placeholder="New mic fund"></label>
<label>Target (${esc(goal.currency)})<input type="number" name="goal_target" min="0" step="0.01" value="${goal.target || ''}" placeholder="e.g. 250"><small>0 or empty hides the goal bar</small></label>
${goal.target ? `<div class="goal-mini" aria-label="Goal progress"><div class="goal-mini-bar"><span class="gm-${Math.round(pct / 5) * 5}"></span></div><small>${money(goal.current)} of ${money(goal.target)} (${pct}%) since ${new Date(goal.since).toISOString().slice(0, 10)}. Real tips and rants count; test tips don't.</small></div>` : ''}
</div></div>
<div class="row-actions"><button type="submit">Save overlay</button><a class="btn secondary" href="${esc(url)}" target="_blank" rel="noopener">Open overlay</a></div></form>
${goal.target ? `<form method="post" action="/settings/goal/reset" class="inline" data-confirm="Start the goal over from 0?">${h}<button type="submit" class="ghost small">Reset goal progress</button></form>` : ''}</section>`;
}

function dockCard({ base, token }) {
  const url = `${base}/dock/chat/${token}`;
  return `<section class="card" id="obs-dock"><div class="card-head"><h2>Chat dock for OBS</h2></div>
<p class="muted">Your combined chat as an OBS panel next to your scenes: selectable, copyable text, platform filters and auto-scroll.</p>
${copyRow('dock-url', url, 'Chat dock URL')}
<ol class="steps"><li>In OBS: <b>Docks</b> &rarr; <b>Custom Browser Docks&hellip;</b></li><li>Dock name: <i>Chat</i>, URL: paste the link above, then <b>Apply</b>.</li><li>Drag the new panel wherever you like. Keep the URL private.</li></ol>
<p class="muted">Signed in on this site? Use <a href="/chat/popout" data-popout>Pop out chat</a> for a separate window.</p></section>`;
}
module.exports = { studioCard, dockCard };
