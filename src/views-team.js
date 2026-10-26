'use strict';
// Team page (/team): your channel's team (owner/admin), invites to you, channels you help with, audit log.
const { esc, layout } = require('./views');
const P = require('./team-perms');
const fmtTime = (ts) => `<time data-ts="${Number(ts)}">${esc(new Date(Number(ts)).toISOString().slice(0, 16).replace('T', ' '))} UTC</time>`;
const CAN = {
  mod: 'Dashboard, live chat + moderation, TTS controls, replay/test alerts, link catcher, stats.',
  editor: 'Alerts, media library, overlay/widget + chat settings, profile and tip page content (not payments), GIPHY, stats.',
  admin: 'Everything a moderator and an editor can do, plus adding and removing moderators and editors.',
};
function teamPage({ links = [], base = '', user, csrf, t, canManage, msg, members = [], counts = {}, audit = [], invites = [], channels = [], local }) {
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  if (local) return layout({ title: 'Team', user, csrf, active: 'team', body: '<div class="page-head"><div><h1>Team</h1><p class="muted">Team roles need the hosted (multi-user) app; the desktop app has a single owner.</p></div></div>' });
  const own = t.role === 'owner';
  const slots = ['admin', 'mod', 'editor'].map((r) => `<span class="chip-stat"><b>${counts[r] || 0}/${P.LIMITS[r]}</b> ${esc(P.ROLE_LABEL[r])}${P.LIMITS[r] > 1 ? 's' : ''}</span>`).join('');
  const roleOpts = ['mod', 'editor'].concat(own ? ['admin'] : []).map((r) => `<option value="${r}">${esc(P.ROLE_LABEL[r])}</option>`).join('');
  const memberRow = (m) => {
    const removable = own || m.role !== 'admin';
    return `<li class="team-row"><span class="avatar" aria-hidden="true">${esc(m.username.slice(0, 1).toUpperCase())}</span><div class="tr-main"><b>${esc(m.username)}</b>
<div class="tr-meta"><span class="role-chip r-${esc(m.role)}">${esc(P.ROLE_LABEL[m.role])}</span>${m.status === 'pending' ? '<span class="pill warn">pending</span>' : '<span class="pill ok">active</span>'}</div></div>
${removable ? `<form method="post" action="/team/remove" data-confirm="Remove ${esc(m.username)}? Their access ends immediately.">${h}<input type="hidden" name="member_id" value="${Number(m.member_id)}"><button class="ghost small danger-text" type="submit">${m.status === 'pending' ? 'Cancel' : 'Remove'}</button></form>` : ''}</li>`;
  };
  const manage = canManage ? `<section class="card" id="team-members"><div class="card-head"><h2>${own ? 'Your team' : `${esc(t.owner.username)}'s team`}</h2><div class="chip-stats">${slots}</div></div>
${members.length ? `<ul class="team-list">${members.map(memberRow).join('')}</ul>` : '<div class="empty"><b>No team members yet.</b><span class="muted">Invite moderators and editors by their username on this app.</span></div>'}
<form method="post" action="/team/invite" class="team-invite" autocomplete="off">${h}
<h3 class="inv-h">Invite by username</h3><label>Username <small class="muted">(or leave blank to make an invite link)</small><input name="username" maxlength="40" placeholder="their username" spellcheck="false" autocapitalize="none" data-inv-user></label>
<label>Role<select name="role">${roleOpts}</select></label>
<label class="inv-link-opt">Link expires<select name="days"><option value="1">in 1 day</option><option value="7" selected>in 7 days</option><option value="30">in 30 days</option></select></label>
<label class="inv-link-opt">Max uses<input name="uses" type="number" min="1" max="20" value="1" inputmode="numeric"></label>
<button type="submit" data-inv-submit>Send invite</button></form>
<details class="adv"><summary>What each role can do</summary><dl class="kv">${['mod', 'editor', 'admin'].map((r) => `<dt>${esc(P.ROLE_LABEL[r])}</dt><dd>${esc(CAN[r])}</dd>`).join('')}<dt>Owner only</dt><dd>Payment keys (Stripe/PayPal), API keys, connected accounts, the admin slot, password and account. Team members never see secrets.</dd></dl></details></section>` : '';
  const inv = invites.length ? `<section class="card" id="invites"><h2>Invites for you</h2><ul class="team-list">${invites.map((i) => `<li class="team-row"><span class="avatar" aria-hidden="true">${esc(i.username.slice(0, 1).toUpperCase())}</span><div class="tr-main"><b>${esc(i.username)}</b><div class="tr-meta"><span class="role-chip r-${esc(i.role)}">${esc(P.ROLE_LABEL[i.role])}</span><span class="muted small">${esc(CAN[i.role])}</span></div></div>
<form method="post" action="/team/respond" class="row-btns">${h}<input type="hidden" name="owner_id" value="${Number(i.owner_id)}"><button type="submit" name="action" value="accept" class="small">Accept</button><button type="submit" name="action" value="decline" class="secondary small">Decline</button></form></li>`).join('')}</ul></section>` : '';
  const chans = `<section class="card" id="channels"><h2>Channels you help with</h2>${channels.length ? `<ul class="team-list">${channels.map((c) => `<li class="team-row"><span class="avatar" aria-hidden="true">${esc(c.username.slice(0, 1).toUpperCase())}</span><div class="tr-main"><b>${esc(c.username)}</b><div class="tr-meta"><span class="role-chip r-${esc(c.role)}">${esc(P.ROLE_LABEL[c.role])}</span></div></div>
<div class="row-btns"><form method="post" action="/team/switch">${h}<input type="hidden" name="owner_id" value="${Number(c.owner_id)}"><button type="submit" class="small">Manage</button></form><form method="post" action="/team/leave" data-confirm="Leave ${esc(c.username)}'s team?">${h}<input type="hidden" name="owner_id" value="${Number(c.owner_id)}"><button type="submit" class="ghost small">Leave</button></form></div></li>`).join('')}</ul>` : '<div class="empty"><span class="muted">None yet. When a streamer invites you, the invite shows up here.</span></div>'}</section>`;
  const linkCard = canManage ? `<section class="card inv-card" id="invite-link"><div class="card-head"><div><h2>Invite link</h2><p class="muted small">Make a link and send it to your mod or editor. They sign up or log in, and join with the role you pick. No username needed.</p></div></div>
<form method="post" action="/team/invite" class="team-invite inv-quick" autocomplete="off">${h}<input type="hidden" name="username" value="">
<label>Role<select name="role">${roleOpts}</select></label>
<label>Link expires<select name="days"><option value="1">in 1 day</option><option value="7" selected>in 7 days</option><option value="30">in 30 days</option></select></label>
<label>Max uses<input name="uses" type="number" min="1" max="20" value="1" inputmode="numeric"></label>
<button type="submit" class="inv-cta">&#128279; Create invite link</button></form>
${links.length ? `<div class="inv-links"><h3>Pending invite links</h3><ul class="team-list">${links.map((l) => `<li class="team-row inv-row"><div class="tr-main"><div class="copy-row"><input readonly id="inv-${Number(l.id)}" value="${esc(base)}/invite/${esc(l.token)}" aria-label="Invite link"><button type="button" class="secondary small" data-copy="inv-${Number(l.id)}">Copy</button></div>
<div class="tr-meta"><span class="role-chip r-${esc(l.role)}">${esc(P.ROLE_LABEL[l.role])}</span><span class="muted small">${Number(l.uses)}/${Number(l.max_uses)} used &middot; expires ${fmtTime(l.expires_at)}</span></div></div>
<form method="post" action="/team/invite/revoke" data-confirm="Revoke this invite link? It stops working at once.">${h}<input type="hidden" name="invite_id" value="${Number(l.id)}"><button class="ghost small danger-text" type="submit">Revoke</button></form></li>`).join('')}</ul></div>` : ''}
</section>` : '';
  const log = canManage ? `<section class="card" id="audit"><h2>Audit log <small class="muted">role changes and team members' actions</small></h2>${audit.length ? `<ul class="audit">${audit.map((a) => `<li><span class="muted small">${fmtTime(a.ts)}</span> <b>${esc(a.actor || '?')}</b> <span class="role-chip">${esc(a.action)}</span> ${esc(a.detail)}</li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}</section>` : '';
  const body = `<div class="page-head"><div><h1>Team</h1><p class="muted">${own ? 'Give moderators and editors access to your channel without sharing your login. Payment keys, connected accounts and your password stay owner-only.' : `You're managing <b>${esc(t.owner.username)}</b> as <b>${esc(P.ROLE_LABEL[t.role])}</b>.`}</p></div></div>
${msg ? `<div class="flash ok" role="status">${esc(msg)}</div>` : ''}${inv}${linkCard}<div class="team-grid">${manage}${chans}</div>${log}`;
  return layout({ title: 'Team', user, csrf, body, active: 'team', scripts: ['dashboard.js', 'team.js'] });
}
module.exports = { teamPage };
