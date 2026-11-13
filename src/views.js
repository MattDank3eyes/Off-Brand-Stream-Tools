'use strict';
// Server-rendered HTML. Everything interpolated goes through esc(); no inline scripts/styles (strict CSP).
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);

// ---------------- app shell: sidebar nav (desktop) / top bar + menu button (phone, public/static/nav.js) ----------------
// Icons are inline SVG with presentation attributes only (no style attributes: strict CSP).
const ICON_PATHS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  broadcast: '<rect x="3" y="7" width="12" height="10" rx="2"/><path d="m15 10 6-3v10l-6-3z"/>',
  alerts: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  links: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  stats: '<path d="M3 3v18h18"/><path d="M8 17v-5"/><path d="M13 17V8"/><path d="M18 17v-9"/>',
  media: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  tts: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  settings: '<path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  login: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>',
  invite: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M22 11h-6"/>',
  recap: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  viewers: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/><path d="M19 3l2 2-2 2"/>',
  team: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  menu: '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/>',
  goal: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  support: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  commands: '<path d="M4 17l6-6-6-6"/><path d="M12 19h8"/>',
  rail: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="m15 10-2 2 2 2"/>',
};
const icon = (name, cls = 'ico') => `<svg class="${cls}" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON_PATHS[name] || ''}</svg>`;
const DESKTOP_APP_URL = 'https://github.com/MattDank3eyes/Off-Brand-Stream-Tools-Releases/releases';
const NAV = [
  ['Live', [['broadcast', '/broadcast', 'Broadcast'], ['dashboard', '/dashboard', 'Dashboard'], ['chat', '/dashboard/chat', 'Chat'], ['commands', '/commands', 'Commands'], ['viewers', '/viewers', 'Viewers'], ['recap', '/recap', 'Recap'], ['links', '/dashboard/links', 'Links']]],
  ['Overlay & alerts', [['alerts', '/alerts', 'Alerts'], ['media', '/settings/media', 'Media'], ['tts', '/settings/chat', 'Chat & TTS']]],
  ['Tips & goals', [['goal', '/alerts#goal', 'Tip goals'], ['stats', '/stats', 'Stats']]],
  ['Channel', [['profile', '/settings/profile', 'Profile'], ['team', '/team', 'Team'], ['invite', '/invite-people', 'Invite'], ['settings', '/settings', 'Settings']]],
];
// page title -> nav key (pages can pass `active` explicitly)
const ACTIVE_BY_TITLE = { Broadcast: 'broadcast', Commands: 'commands', Viewers: 'viewers', Recap: 'recap', Dashboard: 'dashboard', Alerts: 'alerts', Chat: 'chat', Links: 'links', Stats: 'stats', 'Chat & TTS': 'tts', Media: 'media', Profile: 'profile', Team: 'team', 'Invite people': 'invite', Settings: 'settings' };
const BRAND_MARK = '<span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg></span>';

const TEAM = require('./team-perms');
// "Managing: <streamer>" channel switcher (only shown to users who are on someone's team)
function switcher(user, csrf) {
  const t = user.team;
  if (!t || (!t.channels.length && t.role === 'owner')) return '';
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const opt = (id, name, role, on) => `<form method="post" action="/team/switch">${h}<input type="hidden" name="owner_id" value="${Number(id)}"><button type="submit" class="sw-opt${on ? ' on' : ''}"${on ? ' aria-current="true"' : ''}><span class="avatar" aria-hidden="true">${esc(String(name).slice(0, 1).toUpperCase())}</span><span>${esc(name)}</span><span class="role-chip r-${esc(role)}">${esc(TEAM.ROLE_LABEL[role])}</span></button></form>`;
  return `<details class="switcher"><summary><span class="sw-label">Managing</span><b>${esc(t.ownerName)}</b>${t.role !== 'owner' ? `<span class="role-chip r-${esc(t.role)}">${esc(TEAM.ROLE_LABEL[t.role])}</span>` : ''}</summary>
<div class="sw-list">${opt(0, t.me.username + ' (you)', 'owner', t.role === 'owner')}${t.channels.map((c) => opt(c.id, c.username, c.role, t.role !== 'owner' && c.username === t.ownerName)).join('')}</div></details>`;
}

// Team members never see the owner's secrets: payment sections, overlay/webhook tokens (even masked) are stripped
// from every page rendered while managing someone else's channel (the routes that change them are owner-only too).
const OWNER_ONLY = '<section class="card owner-only"><h2>%s</h2><p class="muted">Only the channel owner can see and change this.</p></section>';
function teamRedact(body, user) {
  let b = String(body)
    .replace(/<section class="card" id="paypal">[\s\S]*?<\/section>/, OWNER_ONLY.replace('%s', 'PayPal'))
    .replace(/<section class="card" id="stripe-tips">[\s\S]*?<\/section>/, OWNER_ONLY.replace('%s', 'Stripe on the tip page'))
    .replace(/<section class="card" id="overlay">[\s\S]*?<\/section>/, OWNER_ONLY.replace('%s', 'Alert overlay URL'));
  for (const tok of [user.overlay_token, user.webhook_token]) if (tok && String(tok).length >= 8) b = b.split(String(tok)).join('OWNER_ONLY_TOKEN');
  b = b.replace(/<div class="row"><input[^>]*OWNER_ONLY_TOKEN[^>]*>(<button[^>]*>Copy<\/button>)?<\/div>/g, '<p class="muted small owner-only">Only the owner can see this URL.</p>')
    .replace(/<a [^>]*OWNER_ONLY_TOKEN[^>]*>([\s\S]*?)<\/a>/g, '$1').replace(/OWNER_ONLY_TOKEN/g, '(owner only)');
  return b;
}

function layout({ title, user, csrf, body, scripts = [], flash, wide = false, styles = [], active }) {
  if (user && user.team && user.team.role !== 'owner') body = teamRedact(body, user);
  const cur = active || ACTIVE_BY_TITLE[title] || '';
  const curLabel = (NAV.flatMap(([, items]) => items).find(([k]) => k === cur) || [])[2] || title;
  const me = (user && user.team && user.team.me) || user || {};
  const linkedName = user && user.localMode && user.linkedAccount ? String(user.linkedAccount) : '';
  const shown = linkedName || me.username || '';
  const accountEnd = user && user.localMode
    ? (linkedName
      ? `<span class="pill ok">Linked</span><form method="post" action="/auth/desktop/logout" class="acct-out"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="acct-item" role="menuitem" type="submit">${icon('logout')}<span>Log out</span></button></form>`
      : `<a role="menuitem" class="acct-item" href="/auth/desktop/begin?platform=account" data-desktop-connect="account">${icon('login')}<span>Log in with Off-Brand account</span></a><span class="pill soon">local mode</span>`)
    : `<form method="post" action="/logout" class="acct-out"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="acct-item" role="menuitem" type="submit">${icon('logout')}<span>Log out</span></button></form>`;
  const brand = `<a class="brand" href="/">${BRAND_MARK}<span class="brand-name">Off-Brand <b>Stream Tools</b></span></a>`;
  const header = user
    ? `<header class="site"><div class="bar">${brand}<span class="here" aria-hidden="true">${esc(curLabel)}</span>
<button type="button" class="menu-btn" aria-expanded="false" aria-controls="site-nav" aria-label="Open menu">${icon('menu')}<span class="menu-label">Menu</span></button>
<button type="button" class="rail-btn" aria-controls="site-nav" aria-expanded="${user.navRail ? 'false' : 'true'}" aria-label="${user.navRail ? 'Expand sidebar' : 'Collapse sidebar'}" title="${user.navRail ? 'Expand sidebar' : 'Collapse sidebar'}">${icon('rail')}</button></div>
<nav id="site-nav" class="site-nav" aria-label="Main">${switcher(user, csrf)}${NAV.map(([group, items]) => [group, items.filter(([k, href]) => (k !== 'broadcast' || user.desktopApp) && (!user.team || TEAM.allowed(user.team.role, 'GET', href)))]).filter(([, items]) => items.length).map(([group, items]) => `<div class="nav-group"><span class="nav-title">${esc(group)}</span>${items.map(([k, href, label]) =>
    `<a href="${href}"${k === cur ? ' class="on" aria-current="page"' : ''} data-tip="${esc(label)}">${icon(k)}<span>${esc(label)}</span></a>`).join('')}</div>`).join('')}
${user.desktopApp ? '' : `<a class="nav-desktop" href="${DESKTOP_APP_URL}">Get the desktop app</a>`}
<a class="nav-support" href="/support" data-tip="Support the project">${icon('support')}<span>Support the project</span></a><div class="nav-foot"><details class="acct" data-acct><summary class="who" title="Account: ${esc(shown)}"><span class="avatar" aria-hidden="true">${esc(String(shown || '?').slice(0, 1).toUpperCase())}</span><span class="who-name">${esc(shown)}</span><span class="acct-chev" aria-hidden="true">&#9650;</span></summary>
<div class="acct-menu" role="menu"><div class="acct-head"><b>${esc(shown)}</b>${user.team && user.team.role !== 'owner' ? `<span class="muted small">${esc(TEAM.ROLE_LABEL[user.team.role])} on ${esc(user.team.ownerName)}</span>` : ''}</div>
<div class="acct-row"><a role="menuitem" class="acct-item" href="/invite-people">${icon('invite')}<span>Invite someone</span></a>${user.refCode ? `<button type="button" class="acct-copy" data-ref-copy="/r/${esc(user.refCode)}" title="Copy your invite link" aria-label="Copy your invite link">Copy link</button>` : ''}</div>
<a role="menuitem" class="acct-item" href="/team#invite-link">${icon('team')}<span>Invite to team</span></a>
${!user.team || user.team.role === 'owner' ? `<a role="menuitem" class="acct-item" href="/settings">${icon('settings')}<span>Settings</span></a>` : ''}
<a role="menuitem" class="acct-item" href="/support">${icon('support')}<span>Help &amp; support</span></a>
${user.localMode ? `<button type="button" class="acct-item" data-check-updates>${icon('support')}<span>Check for updates</span></button>` : ''}
${accountEnd}</div></details>
<div class="acct-toast" role="status" aria-live="polite" hidden>Copied!</div></div></nav></header>`
    : `<header class="site anon"><div class="bar">${brand}<nav class="anon-nav" aria-label="Account"><a href="/login"${title === 'Log in' ? ' aria-current="page"' : ''}>Log in</a><a class="btn small" href="/signup"${title === 'Sign up' ? ' aria-current="page"' : ''}>Sign up</a></nav></div></header>`;
  const studio = title === 'Broadcast';
  const localNote = user && user.localMode && !linkedName && !studio ? `<div class="flash info" role="status">This window is on this computer. Broadcast, Dashboard, Chat, and Settings switch in this window. Log in with your Off-Brand account from the account menu.</div>` : '';
  const f = flash ? `<div class="flash ${esc(flash.kind || 'ok')}" role="status">${esc(flash.text)}</div>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="csrf" content="${esc(csrf || '')}">
<meta name="theme-color" content="#0b0d12"><link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" href="/static/icon-192.png"><link rel="apple-touch-icon" href="/static/icon-192.png">
<title>${esc(title)} - Off-Brand Stream Tools</title><link rel="stylesheet" href="/static/style.css">${user && user.chipOrder ? `<meta name="chip-order" content="${esc(user.chipOrder.join(','))}">` : ''}<link rel="stylesheet" href="/static/platform-icons.css"><link rel="stylesheet" href="/static/chip-rail.css">${styles.map((x) => `<link rel="stylesheet" href="/static/${esc(x)}">`).join('')}<noscript><link rel="stylesheet" href="/static/nojs.css"></noscript></head>
<body class="${user ? 'has-nav' + (user.navRail ? ' nav-rail' : '') : 'no-nav'}${title === 'Broadcast' ? ' studio-page' : ''}"><a class="skip" href="#main">Skip to content</a>${header}
<main id="main"${wide ? ' class="wide"' : ''}>${localNote}${user && user.team && user.team.invites && active !== 'team' && title !== 'Team' ? `<div class="flash info team-invite-note" role="status">You have ${Number(user.team.invites)} team invite${user.team.invites > 1 ? 's' : ''}. <a href="/team#invites">Review</a></div>` : ''}${f}${body}</main>${title === 'Broadcast' ? '' : '<footer class="site-footer muted small"><a href="/support">&#9829; Support the project</a> &middot; <a href="/privacy">Privacy Policy</a> &middot; <a href="/terms">Terms of Service</a> &middot; &copy; Off-Brand Stream Tools</footer>'}${[...(user ? ['err-report.js', 'connection-refresh.js'] : []), 'pwa.js', 'nav.js', ...(user && user.localMode ? ['desktop-connect.js'] : []), ...scripts].map((s) => `<script src="/static/${esc(s)}" defer></script>`).join('')}</body></html>`;
}

const KICK_LOGO = '<svg class="kick-logo" viewBox="0 0 16 17" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M2 1H6V5H8V3H10V1H14V6H12V8H10V9H12V11H14V16H10V14H8V12H6V16H2Z"/></svg>';
let socialLogins = () => ({ twitch: false, youtube: false });
const setSocialLogins = (fn) => { socialLogins = fn; };
const TWITCH_LOGO = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false"><path fill="currentColor" d="M4.3 3 3 6.4v13.5h4.6V22h2.6l2.4-2.1h3.7l5-4.9V3H4.3Zm15.6 11.2-2.9 2.8h-4.6l-2.4 2.1V17H6.2V4.7h13.7v9.5ZM17.1 8v5h-1.8V8h1.8Zm-4.9 0v5h-1.8V8h1.8Z"/></svg>';
const YT_LOGO = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.2 3.6-6.2 3.6Z"/></svg>';
function authPage({ mode, csrf, error, values = {}, signupEnabled, kickLogin = false, xLogin = false }) {
  const sl = socialLogins() || {};
  const login = mode === 'login';
  const err = error ? `<div class="flash err" role="alert">${esc(error)}</div>` : '';
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">${login && values.next ? `<input type="hidden" name="next" value="${esc(values.next)}">` : ''}`;
  const kickLabel = login ? 'Sign in with Kick' : 'Sign up with Kick';
  const kick = kickLogin
    ? `<form method="post" action="/auth/kick/login" class="kick-form">${hidden}<input type="hidden" name="intent" value="${login ? 'login' : 'signup'}">
<button type="submit" class="btn-kick">${KICK_LOGO}<span>${kickLabel}</span></button></form>
<p class="auth-note">${login ? 'New here? Signing in with Kick creates your account with Kick already linked.' : 'Creates your account with your Kick channel already linked. No password needed.'}</p>`
    : `<button type="button" class="btn-kick" disabled aria-describedby="kick-soon">${KICK_LOGO}<span>${kickLabel}</span></button>
<p class="auth-note" id="kick-soon">Sign in with Kick is coming soon on this server.</p>`;
  const xBtn = xLogin ? `<form method="post" action="/auth/x/login" class="kick-form x-form">${hidden}<input type="hidden" name="intent" value="${login ? 'login' : 'signup'}"><button type="submit" class="btn-x"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M18.9 2H22l-7.6 8.7L23 22h-6.8l-5.3-6.9L4.8 22H1.7l8.1-9.3L1 2h7l4.8 6.3L18.9 2Zm-1.2 18h1.9L6.4 3.9H4.4L17.7 20Z"/></svg><span>${login ? 'Sign in with X' : 'Sign up with X'}</span></button></form>` : '';
  const social = (p, cls, logo, name) => `<form method="post" action="/auth/${p}/login" class="kick-form ${p}-form">${hidden}<input type="hidden" name="intent" value="${login ? 'login' : 'signup'}"><button type="submit" class="${cls}">${logo}<span>${login ? 'Sign in' : 'Sign up'} with ${name}</span></button></form>`;
  const twBtn = sl.twitch ? social('twitch', 'btn-twitch', TWITCH_LOGO, 'Twitch') : '';
  const ytBtn = sl.youtube ? social('youtube', 'btn-youtube', YT_LOGO, 'YouTube') : '';
  const form = login
    ? `<form method="post" action="/login" autocomplete="on" class="auth-form">${hidden}
<label>Username or email<input name="identifier" value="${esc(values.identifier)}" maxlength="254" autocomplete="username" required autofocus></label>
<label>Password<input name="password" type="password" maxlength="200" autocomplete="current-password" required></label>
<button type="submit" class="btn-block">Log in</button></form>
<p class="auth-foot">${signupEnabled ? 'No account yet? <a href="/signup">Create one</a>' : 'Sign-up is currently disabled on this server.'}</p>`
    : `<form method="post" action="/signup" autocomplete="on" class="auth-form">${hidden}
<label>Username<input name="username" value="${esc(values.username)}" minlength="3" maxlength="32" pattern="[A-Za-z0-9_\\-]+" autocomplete="username" required autofocus>
<small>3-32 letters, digits, <code>_</code> or <code>-</code></small></label>
<label>Email<input name="email" type="email" value="${esc(values.email)}" maxlength="254" autocomplete="email" required>
<small>Used to log in. There is no email verification or password-reset email yet.</small></label>
<label>Password<input name="password" type="password" minlength="10" maxlength="200" autocomplete="new-password" required>
<small>At least 10 characters.</small></label>
<button type="submit" class="btn-block">Create account</button></form>
<p class="auth-foot">Already registered? <a href="/login">Log in</a></p>`;
  const body = `<div class="auth-wrap">
<section class="auth-card" aria-labelledby="auth-title">
<div class="auth-mark">${BRAND_MARK}</div>
<h1 id="auth-title">${login ? 'Welcome back' : 'Create your account'}</h1>
<p class="auth-sub">${login ? 'Log in to your stream command center.' : 'Tip alerts, combined chat and TTS for Kick, Rumble and X.'}</p>
${err}${kick}${twBtn}${xBtn}${ytBtn}
<div class="auth-or" role="separator"><span>${login ? 'or log in with a password' : 'or sign up with email'}</span></div>
${form}
</section>
<aside class="auth-side" aria-label="What you get">
<h2>One account, every stream.</h2>
<ul class="auth-feats">
<li><b>Combined chat &amp; TTS</b><span>Kick, Rumble and X chat in one feed, read aloud on stream.</span></li>
<li><b>Tip alerts that pop</b><span>Stripe, PayPal, Rumble Rants, Kick subs and KICKs as overlay alerts.</span></li>
<li><b>A tip page fans love</b><span>Your banner, live player and supporters wall at one link.</span></li>
</ul></aside></div>`;
  return layout({ title: login ? 'Log in' : 'Sign up', csrf, body, wide: true });
}

// Friendly error pages: a plain-language title + what to do next. `text` is the specific reason (escaped).
const ERRORS = {
  400: ['Something in that request was not right', 'Go back, check the form and try again.'],
  401: ['Please log in', 'Your session ended. Log in again to continue.'],
  403: ['Not allowed', 'The page may have been open too long (security token expired). Reload it and try again.'],
  404: ['Page not found', 'The link may be old or mistyped. Overlay links stop working after you regenerate them in Settings.'],
  405: ['Not allowed', 'That address does not accept this kind of request.'],
  409: ['Already in use', 'This is connected somewhere else already.'],
  413: ['Too large', 'The file or form was too big. Try a smaller one.'],
  415: ['Unsupported format', 'That file or request type is not supported.'],
  429: ['Slow down a little', 'Too many requests in a short time. Wait a minute and try again.'],
  500: ['Something went wrong on our side', 'It was logged. Try again in a moment; if it keeps happening, restart the app or tell the admin.'],
  502: ['A connected service did not answer properly', 'Kick, Stripe, PayPal or Rumble returned an error. Try again in a moment.'],
  503: ['Temporarily unavailable', 'Try again in a moment.'],
};
function errorPage(code, text, user, csrf) {
  const [title, hint] = ERRORS[code] || (code >= 500 ? ERRORS[500] : ['Something went wrong', '']);
  const detail = text && !/^(not found\.?|internal error)$/i.test(String(text)) ? `<p>${esc(text)}</p>` : '';
  const links = user ? '<a href="/dashboard">Dashboard</a> &middot; <a href="/settings">Settings</a>' : '<a href="/">Home</a> &middot; <a href="/login">Log in</a>';
  return layout({ title, user, csrf, body: `<section class="card narrow error-page"><p class="muted">Error ${esc(code)}</p><h1>${esc(title)}</h1>${detail}<p class="muted">${esc(hint)}</p><p>${links}</p></section>` });
}


const fmtTime = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '-');
const AlertCore = require('../public/static/alert-core');
const PILL = { live: 'ok', not_live: 'warn', idle: 'warn', starting: 'warn', configured: 'ok', error: 'err', disabled: 'err', not_configured: '', stopped: 'warn', soon: 'soon' };
const pill = (state, text) => `<span class="pill ${PILL[state] || ''}" data-state="${esc(state)}">${esc(text || state.replace(/_/g, ' '))}</span>`;

function alertsTable(alerts) {
  if (!alerts.length) return '<p class="muted" id="no-alerts">No alerts yet. Send a test tip.</p><table id="alerts" hidden><tbody></tbody></table>';
  return `<table id="alerts"><thead><tr><th>Time</th><th>From</th><th>Amount</th><th>Source</th><th>Message</th></tr></thead><tbody>${alerts.map((a) =>
    `<tr><td>${fmtTime(a.ts)}</td><td>${esc(a.donor)}</td><td>${esc(AlertCore.amountText(a, (x, c) => `${Number(x).toFixed(2)} ${c}`) || a.event_type)}</td><td>${esc(a.platform)} / ${esc(a.source)}</td><td>${esc(a.message)}</td></tr>`).join('')}</tbody></table>`;
}

function copyRow(id, value, label) {
  return `<div class="row"><input id="${esc(id)}" type="text" value="${esc(value)}" readonly aria-label="${esc(label)}"><button type="button" class="secondary" data-copy="${esc(id)}">Copy</button></div>`;
}

// Settings > Overlays & setup: overlay URLs (Copy) first, then the remaining setup steps
function setupSection(o) {
  if (!o) return '';
  const obs = o.steps.find((x) => x.id === 'obs');
  const rest = o.steps.filter((x) => x.id !== 'obs');
  const urls = obs && obs.urls ? obs.urls.map(([label, url], j) => `<div class="ov-url"><small>${esc(label)}</small>${copyRow(`ov-url-${j}`, url, label)}</div>`).join('') : '';
  const items = rest.map((s) => `<li class="${s.done ? 'done' : 'todo'}"><span class="tick" aria-hidden="true">${s.done ? '&#10003;' : ''}</span><div><b>${s.href ? `<a href="${esc(s.href)}">${esc(s.title)}</a>` : esc(s.title)}</b>${s.optional ? ' <small class="muted">optional</small>' : ''}${s.done ? ' <span class="pill ok">done</span>' : ''}
<div class="muted">${esc(s.text)}</div></div></li>`).join('');
  return `<section class="card" id="setup"><div class="card-head"><h2>Overlays &amp; setup</h2><span class="row-actions"><span class="pill ${o.done === o.total ? 'ok' : 'warn'}">${o.done}/${o.total} done</span><a class="btn secondary small" href="/setup">Setup wizard</a></span></div>
<h3>Overlay URLs ${obs && obs.done ? '<span class="pill ok">connected</span>' : ''}</h3>
<p class="muted">${esc(obs ? obs.text : '')} Keep these URLs private.</p>
<div class="ov-urls">${urls}</div>
<p class="muted mc-doc">Chat overlay options (add to its URL): <code>?platforms=kick,rumble</code> shows only those platforms, <code>&amp;timestamps=1</code> shows the time. Example: <code>/chat/&lt;token&gt;?platforms=kick&amp;timestamps=1</code>. TTS still reads every platform.</p>
${o.done === o.total ? `<details class="adv"><summary>Setup steps (all done)</summary><ol class="checklist">${items}</ol></details>` : `<h3>Setup steps</h3><ol class="checklist">${items}</ol>`}</section>`;
}

function setupBanner(o, csrf) {
  if (!o) return '';
  return `<div class="setup-banner" role="status"><span class="sb-dot" aria-hidden="true"></span><span>Finish setup: <a href="/setup">continue the setup wizard</a> <b>(${o.done}/${o.total})</b>${o.payDone === false ? ' &middot; <a href="/settings#payments">Add Stripe tips</a>' : ''}</span>
<form method="post" action="/onboarding/dismiss" class="inline"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="ghost small" type="submit" aria-label="Dismiss the setup reminder" title="Dismiss">&times;</button></form></div>`;
}

// Chat TTS controls (dashboard + chat panel): play/pause, skip, clear, speech rate, interval. public/static/tts-controls.js
function ttsControls(t) {
  if (!t) return '';
  const rate = Number(t.rate) || 1, iv = Number(t.intervalSec) || 0;
  return `<section class="card tts-controls" id="tts-controls" data-paused="${t.paused ? 1 : 0}"><h2>Chat TTS</h2>
<p id="tts-now" class="muted" aria-live="polite">${t.paused ? 'Paused.' : 'Idle.'}</p>
<div class="row wrap"><button type="button" id="tts-toggle" data-ttsc="toggle" aria-pressed="${t.paused ? 'true' : 'false'}">${t.paused ? '&#9654; Play' : '&#10074;&#10074; Pause'}</button>
<button type="button" class="secondary" data-ttsc="skip">&#9197; Skip</button><button type="button" class="tts-kill in-card" data-tts-kill aria-label="Kill TTS: stop all text-to-speech now"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/></svg><span>Kill TTS</span></button><button type="button" class="secondary" data-ttsc="clear">Clear queue</button>
<span class="muted" id="tts-queue">Queue: ${Number(t.queueLength) || 0}</span></div>
<div class="grid">
<label>Speech rate <output id="tts-rate-val">${rate.toFixed(2)}x</output><input type="range" id="tts-rate" min="0.5" max="2" step="0.05" value="${rate}" aria-label="Speech rate"><small class="muted">0.5x slow-mo &middot; 1x normal &middot; 2x fast</small></label>
<label>Pause between messages <output id="tts-interval-val">${iv} s</output><input type="range" id="tts-interval" min="0" max="30" step="1" value="${iv}" aria-label="Pause between messages in seconds"><small class="muted">0-30 seconds of silence between two chat messages</small></label>
</div>
<small class="muted">Changes reach connected chat overlays immediately and are saved. Pause keeps collecting messages; Play continues the queue. Mode and filters: <a href="/settings/chat">Chat &amp; TTS settings</a>.</small>
<span id="tts-error" class="err" role="alert"></span></section>`;
}

// Link catcher rows (dashboard card + /dashboard/links). Links are text + explicit buttons; never opened automatically.
const fmtIso = (ts) => new Date(Number(ts) || 0).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
function linkRow(l, csrf, q = '') {
  return `<li class="link-item" data-id="${Number(l.id)}">
<div class="link-main"><b class="link-domain">${esc(l.domain)}</b> <span class="link-url" title="${esc(l.url)}">${esc(l.url)}</span></div>
<div class="link-meta muted"><span class="link-sender">${esc(l.sender)}</span> &middot; <span class="pill">${esc(l.platform || '?')}</span> &middot; <span>${esc(l.source)}</span> &middot; <time datetime="${new Date(Number(l.ts)).toISOString()}" data-ts="${Number(l.ts)}">${fmtIso(l.ts)}</time></div>
<div class="link-actions"><button type="button" class="secondary small" data-copy-url="${esc(l.url)}">Copy</button>
<a class="btn secondary small" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer nofollow">Open in new tab</a>
<form method="post" action="/settings/links/dismiss" class="inline"><input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="id" value="${Number(l.id)}"><input type="hidden" name="q" value="${esc(q)}"><button type="submit" class="link small">Dismiss</button></form></div></li>`;
}
function linksCard(links, csrf) {
  if (!links) return '';
  return `<section class="card"><h2>Links <small class="muted">${links.total} caught</small></h2>
${links.items.length ? `<ul class="links" id="links-list">${links.items.map((l) => linkRow(l, csrf)).join('')}</ul>` : '<p class="muted">Links posted in chat or in tip messages show up here. They are never opened automatically.</p>'}
<p><a href="/dashboard/links">Open the Links menu</a> (search, copy, dismiss)</p></section>`;
}

// ---------------- dashboard: the streamer's live command center ----------------
// Desktop: stats across the top, then live chat | events + TTS | viewers, links, tools. Mobile: one panel at a time
// behind a tab bar (public/static/dash-live.js; without JS every panel is shown stacked).
const PLATFORM_LABEL = { rumble: 'Rumble', kick: 'Kick', twitch: 'Twitch', youtube: 'YouTube', tiktok: 'TikTok', x: 'X', antislave: 'AntiSlave', test: 'Test', preview: 'Preview', any: '' };
const EVENT_LABEL = { tip: 'Tip', rant: 'Rant', follow: 'Follow', sub: 'Sub', gift_sub: 'Gifted subs', kicks: 'KICKs', raid: 'Raid' };
const n0 = (n) => Number(n || 0).toLocaleString('en-US');
const moneyTot = (t) => (t && Object.keys(t).length ? Object.entries(t).map(([c, v]) => `${Number(v).toFixed(2)} ${esc(c)}`).join(' + ') : '0.00');
const platIcon = (p) => `<span class="pi pi-${PLATFORM_LABEL[p] !== undefined && p !== 'any' && p !== 'preview' ? esc(p) : 'test'}" title="${esc(PLATFORM_LABEL[p] || p)}"></span>`;

function eventRow(a) {
  const type = a.event_type || 'tip';
  const what = AlertCore.amountText(a, (x, c) => `${Number(x).toFixed(2)} ${c}`) || '';
  const via = a.platform && a.platform !== 'any' ? a.platform : a.source;
  return `<li class="ev ev-${esc(type)}" data-id="${Number(a.id)}">${platIcon(via)}<div class="ev-main"><div><b class="ev-who">${esc(a.donor)}</b> <span class="pill ev-type">${esc(EVENT_LABEL[type] || type)}</span>${what ? ` <b class="ev-amt">${esc(what)}</b>` : ''}</div>
${a.message ? `<div class="ev-msg">${esc(a.message)}</div>` : ''}<small class="muted"><time data-ts="${Number(a.ts)}">${fmtTime(a.ts)}</time> &middot; ${esc(a.platform)} / ${esc(a.source)}</small></div>
<button type="button" class="secondary small ev-replay" data-replay="${Number(a.id)}" title="Show this alert on the overlay again">Replay</button></li>`;
}

function statTile(key, label, value, sub = '') {
  return `<div class="tile"><span class="tile-label">${esc(label)}</span><b class="tile-val" data-stat="${esc(key)}">${value}</b>${sub ? `<small class="muted" data-stat-sub="${esc(key)}">${sub}</small>` : ''}</div>`;
}

const TILE_KEYS = ['tips', 'viewers', 'chat', 'follows', 'subs', 'kicks', 'rants', 'tiktok'];
function statsPanel(ds, filters, periods, tz, tileKeys, tiktok = null) {
  const q = (o) => `/dashboard?${new URLSearchParams({ platform: ds.platform, period: ds.period, ...o }).toString().replace(/&/g, '&amp;')}`;
  const pfilter = `<nav class="pfilter" aria-label="Platform filter">${Object.entries(filters).map(([k, f]) =>
    `<a href="${q({ platform: k })}" data-platform="${esc(k)}"${k === ds.platform ? ' class="on" aria-current="true"' : ''}>${k !== 'all' && PLATFORM_LABEL[k] ? platIcon(k) : ''}${esc(f.label)}</a>`).join('')}</nav>`;
  const pnav = `<nav class="periods" aria-label="Period">${Object.entries(periods).map(([k, l]) =>
    `<a href="${q({ period: k })}" data-period="${esc(k)}"${k === ds.period ? ' class="on" aria-current="true"' : ''}>${esc(l)}</a>`).join('')}</nav>`;
  const e = ds.events; const chatOk = !!ds.chat;
  const tiles = [
    statTile('tips', 'Tips', moneyTot(ds.tips.totals), `${n0(ds.tips.count)} tip${ds.tips.count === 1 ? '' : 's'}`),
    chatOk ? statTile('viewers', 'Viewers now', n0(ds.viewers), `peak ${n0(ds.chat.peakViewers)}`) : '',
    chatOk ? statTile('chat', 'Chat messages', n0(ds.chat.messages)) : '',
    statTile('follows', 'Follows', n0(e.follow)),
    statTile('subs', 'Subs', n0(e.sub + e.gift_sub), `${n0(e.gift_sub)} gifted`),
    ds.platform === 'all' || ds.platform === 'kick' ? statTile('kicks', 'KICKs', n0(e.kicks)) : '',
    ds.platform === 'all' || ds.platform === 'rumble' ? statTile('rants', 'Rants', n0(e.rant)) : '',
    tiktok && (ds.platform === 'all' || ds.platform === 'tiktok') ? statTile('tiktok', 'TikTok followers', n0(tiktok.followers), `${n0(tiktok.likes)} likes &middot; ${n0(tiktok.videos)} videos`) : '',
  ].join('');
  const breakdown = ds.breakdown ? `<div class="table-scroll"><table class="breakdown"><thead><tr><th>Platform</th><th>Tips</th><th>Follows</th><th>Subs</th><th>Chat</th><th>Viewers</th></tr></thead><tbody>${ds.breakdown.map((b) =>
    `<tr data-row="${esc(b.key)}"${!b.tips.count && !b.events.follow && !b.events.sub && !b.events.gift_sub && !(b.chat && b.chat.messages) && !b.viewers ? ' class="quiet"' : ''}><td>${PLATFORM_LABEL[b.key] ? platIcon(b.key) : ''}<a href="${q({ platform: b.key })}">${esc(b.label)}</a></td><td data-col="tips">${moneyTot(b.tips.totals)} <small class="muted">(${n0(b.tips.count)})</small></td><td data-col="follows">${n0(b.events.follow)}</td><td data-col="subs">${n0(b.events.sub + b.events.gift_sub)}</td><td data-col="chat">${b.chat ? n0(b.chat.messages) : '&ndash;'}</td><td data-col="viewers">${b.viewers === null ? '&ndash;' : n0(b.viewers)}</td></tr>`).join('')}</tbody></table></div>` : '';
  const shown = new Set(tileKeys || TILE_KEYS);
  const tilesHtml = tiles.replace(/<div class="tile">(<span class="tile-label">[^<]*<\/span><b class="tile-val" data-stat="([a-z]+)")/g, (m0, rest, k) => `<div class="tile" data-tile="${k}"${shown.has(k) ? '' : ' hidden'}>${rest}`);
  return {
    tiles: `<section class="card dash-stats" id="dash-stats" data-platform="${esc(ds.platform)}" data-period="${esc(ds.period)}" data-tz="${Number(tz) || 0}">
<div class="dash-head"><h1>Dashboard${ds.platform !== 'all' ? ` <small class="muted inline">&middot; ${esc(filters[ds.platform].label)}</small>` : ''}</h1>${pnav}</div>
${pfilter}<div class="tiles">${tilesHtml}</div>
<p class="muted small">Test tips are not counted. Viewers now = live viewer count right now. <a href="/stats?platform=${esc(ds.platform)}">Full statistics</a></p></section>`,
    breakdown: breakdown ? `<section class="card" id="dash-breakdown"><div class="card-head"><h2>Platform breakdown</h2></div>${breakdown}</section>` : '',
  };
}

function viewersCard(v) {
  const ps = (v && v.platforms) || {};
  const row = (p) => { const x = ps[p]; return `<li data-vplatform="${p}">${platIcon(p)}<span>${esc(PLATFORM_LABEL[p])}</span><b data-viewers="${p}">${x && x.live ? n0(x.count) : 'offline'}</b></li>`; };
  return `<div class="card viewers-card"><h2>Stream info <small class="muted inline">viewers</small> <b class="accent" id="viewers-total">${n0(v ? v.total : 0)}</b></h2><ul class="viewers">${['antislave', 'kick', 'rumble', 'x', 'youtube'].map(row).join('')}</ul>
<small class="muted">Rumble, Kick and YouTube report viewers while live. Twitch viewers need a Twitch app; X and AntiSlave have no viewer API.</small></div>`;
}

const MON_PILL = { live: ['ok', 'live'], offline: ['', 'watching'], connecting: ['warn', 'checking'], blocked: ['err', 'blocked'], not_found: ['err', 'not found'], error: ['err', 'error'], limit: ['err', 'server limit'], disabled: ['soon', 'off'] };
const monConnPill = (m) => { const [c, t] = MON_PILL[m.state] || ['', m.state]; return `<span class="pill ${c}">${esc(m.state === 'live' ? `live · ${n0(m.viewers)}` : t)}</span>`; };
const monConnText = (m) => `Watching ${esc(m.username || String(m.channel || '').replace(/^(c|user)\//, ''))} (username)${m.lastError ? ' &middot; ' + esc(m.lastError) : ''}`;

function heldQueue(held, csrf) {
  if (!held || !held.length) return '';
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  return `<section class="card held-queue" id="held"><h2>Tips waiting for approval <span class="pill warn">${held.length}</span></h2>
<p class="muted small">The card is only authorised. Approve to charge it and play the alert; decline to release the hold (nothing is charged). Holds expire after about 7 days.</p>
<ul class="held-list">${held.map((t) => `<li><div class="held-top"><b>${esc(t.donor)}</b><span class="amt">${Number(t.amount).toFixed(2)} ${esc(t.currency)}</span></div>${t.message ? `<div class="held-msg">${esc(t.message)}</div>` : ''}
<div class="held-actions"><form method="post" action="/tips/held" class="inline">${h}<input type="hidden" name="id" value="${esc(t.id)}"><button type="submit" name="action" value="approve" class="small">Approve</button></form>
<form method="post" action="/tips/held" class="inline">${h}<input type="hidden" name="id" value="${esc(t.id)}"><button type="submit" name="action" value="decline" class="danger small">Decline</button></form></div></li>`).join('')}</ul></section>`;
}
function reviewQueue(list, csrf) {
  if (!list || !list.length) return '';
  const { mediaUrl } = require('./voices');
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  return `<section class="card held-queue" id="review"><h2>Media share to review <span class="pill warn">${list.length}</span></h2>
<p class="muted small">Paid media tips wait here. Approve plays the video on stream with the alert; Deny plays the alert without the video (the tip is kept, no automatic refund).</p>
<ul class="held-list">${list.map((t) => { let m = {}; try { m = JSON.parse(t.media); } catch { /* ignore */ } const url = m.id ? mediaUrl(m) : '';
    return `<li><div class="held-top"><b>${esc(t.donor)}</b><span class="amt">${Number(t.amount).toFixed(2)} ${esc(t.currency)}</span></div>${t.message ? `<div class="held-msg">${esc(t.message)}</div>` : ''}
${url ? `<div class="held-msg"><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(m.kind === 'youtube' ? 'YouTube' : 'Twitch clip')}: ${esc(m.id)}${m.start ? ` @ ${Number(m.start)}s` : ''}</a> <small class="muted">(open to check it first)</small></div>` : ''}
<div class="held-actions"><form method="post" action="/tips/review" class="inline">${h}<input type="hidden" name="id" value="${esc(t.id)}"><button type="submit" name="action" value="approve" class="small">Approve &amp; play</button></form>
<form method="post" action="/tips/review" class="inline">${h}<input type="hidden" name="id" value="${esc(t.id)}"><button type="submit" name="action" value="reject" class="danger small">Deny video</button></form></div></li>`; }).join('')}</ul></section>`;
}
// Media queue (dashboard card): videos waiting for approval + live controls for the one playing on stream
function mediaQueueCard(list, csrf, on) {
  const q = reviewQueue(list, csrf).replace('<section class="card held-queue" id="review"><h2>Media share to review', '<div class="mq-list" id="review"><h3>Waiting for approval').replace(/<\/h2>/, '</h3>').replace(/<\/section>$/, '</div>');
  return `<section class="card mq-card" id="media-queue"><div class="card-head"><h2>Media queue ${list && list.length ? `<span class="pill warn">${list.length}</span>` : ''}</h2><a class="btn secondary small" href="/settings#media-share">Settings</a></div>
${on ? '' : '<p class="muted small">Media share is off. Turn it on in <a href="/settings#media-share">Settings</a> to let viewers pay to play a video.</p>'}
<div class="mq-ctl" data-mq role="group" aria-label="Video on stream"><span class="muted small">Now playing:</span>
<button type="button" class="secondary small" data-mq-act="pause">&#10073;&#10073; Pause</button><button type="button" class="secondary small" data-mq-act="resume">&#9654; Resume</button><button type="button" class="secondary small" data-mq-act="skip">&#9193; Skip</button>
<label class="mq-vol">Volume <input type="range" min="0" max="100" value="100" data-mq-vol aria-label="Video volume"></label><span class="muted small" data-mq-out role="status"></span></div>
${q || '<p class="muted small mq-empty">No videos waiting. Approved videos play in the Media share box of your overlay.</p>'}
<p class="muted small">Deny shows the alert without the video. Tips are never refunded automatically.</p></section>`;
}
// Dashboard Preview panel (public/static/dash-preview.js): stream player + own overlay in a 16:9 stage, toggle remembered per user
function previewCard(pv) {
  return `<section class="card pv-card${pv.on ? ' on' : ''}" id="pv" data-on="${pv.on ? '1' : '0'}" data-mode="${esc(pv.mode)}">
<div class="card-head"><h2>Preview</h2><div class="pv-tools">
<div class="pv-seg" role="group" aria-label="Preview mode"><button type="button" data-mode="stream"${pv.mode === 'stream' ? ' aria-pressed="true"' : ' aria-pressed="false"'}>Stream + overlay</button><button type="button" data-mode="overlay"${pv.mode === 'overlay' ? ' aria-pressed="true"' : ' aria-pressed="false"'}>Overlay only</button></div>
<select id="pv-src" aria-label="Stream source" hidden></select>
<label class="switch"><input type="checkbox" role="switch" id="pv-on"${pv.on ? ' checked' : ''}><span class="switch-label">Show</span></label></div></div>
<div class="pv-body" id="pv-body"${pv.on ? '' : ' hidden'}><div class="pv-stage" id="pv-stage"><div class="pv-player" id="pv-player"></div><div class="pv-ov" id="pv-ov"></div></div>
<p class="muted small pv-note">Muted preview. The overlay here never reads chat aloud or plays sounds; OBS is unaffected.</p></div></section>`;
}

const densityToggle = (d) => `<div class="density" role="group" aria-label="Chat density"><button type="button" data-density="cozy" aria-pressed="${d !== 'compact'}">Cozy</button><button type="button" data-density="compact" aria-pressed="${d === 'compact'}">Compact</button></div>`;
function dashboardPage({ density = 'cozy', tiktok = null, ttState = '', topLabel = '', xState = '', mediaOn = false, dashLayout = null, top = [], goal = null, preview = null, user, csrf, overlayUrl, status, alerts, onboarding, tts, links, stats, filters, periods, viewers, tz, chatPlatforms = [], held = [], review = [] }) {
  const r = status.integrations.rumble, st = status.integrations.stripe;
  const kick = status.integrations.kick || {};
  const mon = status.integrations.monitors || {};
  const kickLinked = !!kick.username;
  const D = require('./dash-layout');
  const lay = D.layoutOf(dashLayout);
  const sp = statsPanel(stats, filters, periods, tz, lay.tiles, tiktok);
  const cards = {
    preview: preview ? previewCard(preview) : '',
    // OBS scene selector + audio mixer: the BROWSER talks to OBS (obs-websocket v5) directly; settings + password stay in localStorage. public/static/obs-studio.js
    scenes: `<section class="card obs-card" id="obs-scenes"><div class="card-head"><h2>Scenes <span class="obs-dot" data-obs-dot title="OBS not connected"></span><small class="muted inline" data-obs-state>OBS not connected</small></h2><div class="obs-acts"><div class="obs-out" data-obs-out hidden><button type="button" class="secondary small" data-obs-stream>Start stream</button><button type="button" class="secondary small" data-obs-record>Start recording</button></div><button type="button" class="obs-gear" data-obs-gear aria-expanded="false" aria-label="OBS connection settings" title="OBS connection settings"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button></div></div>
<form class="obs-set" data-obs-set hidden autocomplete="off"><div class="obs-set-row"><label>Host<input name="host" value="localhost" maxlength="64" spellcheck="false"></label><label>Port<input name="port" type="number" min="1" max="65535" value="4455"></label><label>Password<input name="password" type="password" maxlength="200" autocomplete="off"></label></div>
<label class="switch"><input type="checkbox" role="switch" name="auto" checked><span class="switch-label">Connect automatically</span></label><label class="switch"><input type="checkbox" role="switch" name="outputs"><span class="switch-label">Stream &amp; record buttons</span></label>
<div class="obs-set-row"><button type="submit" class="small" data-obs-connect>Connect</button><button type="button" class="secondary small" data-obs-disconnect>Disconnect</button></div>
<p class="muted small">Saved only in this browser; the password never goes to our server. Works in Chrome, Edge and Firefox (Chrome may ask to allow local network access: click Allow).</p></form>
<div class="obs-scenes" data-obs-scenes role="group" aria-label="OBS scenes"></div>
<p class="muted small obs-help" data-obs-help>Connect OBS to switch scenes from here: <b>OBS &gt; Tools &gt; WebSocket Server Settings &gt; Enable WebSocket server</b>, then open the gear and paste the port and password.</p></section>`,
    audio: `<section class="card obs-card" id="obs-audio"><div class="card-head"><h2>Audio <small class="muted inline">OBS</small></h2><button type="button" class="obs-master" data-obs-master aria-pressed="false" disabled><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/></svg><span>Mute stream audio</span></button></div>
<ul class="obs-mix" data-obs-mix><li class="muted small">Audio sources show up here once OBS is connected.</li></ul></section>`,
    overlay: '<section class="card ovc-card" id="ovc"><div class="card-head"><h2>Overlay controls</h2><span class="muted small">Live on stream, no OBS refresh</span></div><div data-ovc data-base="/api/overlay"></div></section>',
    tiles: sp.tiles,
    breakdown: sp.breakdown,
    chat: `<section class="card chat-card"><div class="card-head cs-head"><div class="cs-left" id="cs-left"><h2>Live chat <small class="muted inline" id="chat-conn"></small></h2></div><div class="cs-right" id="cs-right">${densityToggle(density)}<a class="btn secondary small" href="/chat/popout" target="_blank" rel="noopener" data-popout>Pop out</a></div></div>
<div class="tc-tabs" role="tablist" aria-label="Chat"><button type="button" role="tab" class="tc-tab on" aria-selected="true" data-tc-tab="stream">Stream chat</button><button type="button" role="tab" class="tc-tab" aria-selected="false" data-tc-tab="team">Team chat <span class="tc-badge" data-tc-badge hidden>0</span></button></div>
<div data-tc-pane="stream"><div id="chat-info" class="cs-panel-host"></div>
<div class="mc-bar" id="mc-bar"></div>
<div id="chat-log" class="chat-log dash-chat density-${density === 'compact' ? 'compact' : 'cozy'}" aria-live="polite" data-platforms="${esc(chatPlatforms.join(','))}" data-x-state="${esc(xState)}" data-mc-user="${esc(user.id)}"><p class="muted">Waiting for chat&hellip;</p></div>
<p class="muted"><a href="/dashboard/chat">Open the full chat panel</a> (moderation, test messages)</p></div>
<div data-tc-pane="team" hidden><div class="team-chat" data-team-chat></div><p class="muted small">Private to ${esc((user.team && user.team.ownerName) || user.username)}'s team: owner, admin, editors and mods. Kept 30 days. <a href="/team-chat" target="_blank" rel="noopener">Pop out</a> (also works as an OBS custom dock while you're logged in).</p></div></section>`,
    media: mediaQueueCard(review, csrf, mediaOn),
    tts: ttsControls(tts),
    events: `<section class="card"><h2>Recent events <small class="muted inline">tips, rants, follows, subs</small></h2>
<ul class="events" id="events">${alerts.length ? alerts.map(eventRow).join('') : '<li class="muted" id="no-events">No alerts yet. Send a test tip.</li>'}</ul>
<small class="muted" id="replay-result" role="status"></small></section>`,
    top: `<section class="card" id="dash-top"><h2>Top tippers${topLabel ? ` <span class="muted inline small">${esc(topLabel)}</span>` : ''}</h2>${(top || []).length ? `<ol class="top-list">${top.map((t) => `<li><span>${esc(t.donor)}</span><b>${esc(Number(t.total).toFixed(2))} ${esc(t.currency)}</b></li>`).join('')}</ol>` : '<p class="muted">No tips yet.</p>'}</section>`,
    goal: goal && goal.target ? `<section class="card" id="dash-goal"><div class="card-head"><h2>Tip goal</h2><a class="btn secondary small" href="/alerts#goal">Edit</a></div><div class="goal-host" data-goal="${esc(JSON.stringify(goal))}"></div></section>`
      : '<section class="card" id="dash-goal"><h2>Tip goal</h2><p class="muted">No goal yet. <a href="/alerts#goal">Set one up</a>.</p></section>',
    links: linksCard(links, csrf),
    test: `<section class="card"><div class="card-head"><h2>Test alert</h2><a class="btn secondary small" href="/settings#setup">Overlay URLs</a></div>
<small class="muted">Sends a test tip to your overlay. Overlays connected: <b id="overlay-count">${status.overlays}</b>. Per-type tests: <a href="/alerts">Alerts</a>.</small>
<form id="test-tip" class="grid3">
<label>Name<input name="donor" value="TestDonor" maxlength="64"></label>
<label>Amount<input name="amount" type="number" step="0.01" min="0" value="5.00"></label>
<label>Message<input name="message" value="Great stream, keep it up!" maxlength="300"></label>
</form><button type="submit" form="test-tip">Send test tip</button> <span id="test-result" class="muted"></span>
</section>`,
    connections: `<section class="card"><h2>Connections</h2><ul class="conns">
<li>${platIcon('rumble')}<span>Rumble</span><span id="rumble-state">${r.state === 'not_configured' && mon.rumble ? monConnPill(mon.rumble) : pill(r.state)}</span>${r.state !== 'not_configured' ? '<button type="button" class="btn secondary small refresh-conn" data-refresh-connection="rumble">Refresh connection</button> <span class="fine" data-connection-status="rumble"></span>' : ''}<small class="muted" id="rumble-detail">${r.state === 'not_configured' && mon.rumble ? monConnText(mon.rumble) + ' &middot; chat needs the API key' : esc(r.lastError || (r.state === 'not_configured' ? 'Add your channel or API key in Settings.' : ''))}${r.state !== 'not_configured' && mon.rumble ? ' &middot; ' + monConnText(mon.rumble) : ''}</small></li>
<li>${platIcon('kick')}<span>Kick</span><span>${kickLinked ? pill(kick.state) : mon.kick ? monConnPill(mon.kick) : kick.state === 'unavailable' ? pill('not_configured', 'not connected') : pill(kick.state || 'not_configured')}</span>${kickLinked ? '<button type="button" class="btn secondary small refresh-conn" data-refresh-connection="kick">Refresh connection</button> <span class="fine" data-connection-status="kick"></span>' : ''}<small class="muted">${kickLinked ? 'Kick login: ' + esc(kick.username) + (mon.kick ? ' &middot; ' + monConnText(mon.kick) : '') : mon.kick ? monConnText(mon.kick) : '<a href="/settings#kick">Add your Kick username in Settings</a>'}</small></li>
<li>${platIcon('twitch')}<span>Twitch</span><span data-connection-status="twitch"></span>${status.twitchAccount ? '<button type="button" class="btn secondary small refresh-conn" data-refresh-connection="twitch">Refresh connection</button>' : ''}</li>
<li>${platIcon('youtube')}<span>YouTube</span><span data-connection-status="youtube"></span>${status.ytCanWrite || (status.integrations && status.integrations.youtube && status.integrations.youtube.authMode === 'oauth') ? '<button type="button" class="btn secondary small refresh-conn" data-refresh-connection="youtube">Refresh connection</button>' : ''}</li>
<li>${platIcon('x')}<span>X</span><span>${xState === 'subscribed' ? pill('connected', 'live chat on') : xState === 'needs_reconnect' ? pill('error', 'needs reconnect') : xState ? pill('soon', 'waiting on X') : pill('not_configured', 'not connected')}</span><span class="fine" data-connection-status="x"></span>${xState && xState !== 'not_connected' && xState !== 'keys_missing' ? '<button type="button" class="btn secondary small refresh-conn" data-refresh-connection="x">Refresh connection</button>' : ''}<small class="muted">${mon.x ? '@' + esc(mon.x.channel) + ' saved' : ''}</small></li>
<li>${platIcon('tiktok')}<span>TikTok</span><span>${tiktok ? pill('connected') : ttState === 'error' ? pill('error', 'reconnect') : pill('not_configured', ttState === 'keys_missing' ? 'link only' : 'not connected')}</span><small class="muted">${tiktok ? '@' + esc(tiktok.username) + ' &middot; ' + n0(tiktok.followers) + ' followers' : ttState === 'not_connected' || ttState === 'error' ? '<a href="/settings#tiktok">Connect TikTok in Settings</a>' : 'No official LIVE chat API'}</small></li>
<li><span class="pi pi-test"></span><span>Stripe</span><span id="stripe-state">${pill(st.configured ? 'configured' : 'not_configured')}</span><small class="muted" id="stripe-detail">${st.lastEventAt ? 'Last tip: ' + fmtTime(st.lastEventAt) : st.configured ? 'No Stripe tips received yet.' : 'Add your webhook signing secret in Settings.'}</small></li>
</ul><p class="muted"><a href="/settings#accounts">Link accounts in Settings</a></p></section>`,
  };
  cards.streaminfo = '<section class="card" id="stream-info-card"><div class="card-head"><h2>Stream info</h2></div><div data-si-host></div></section>';
  const role = user.team ? user.team.role : 'owner'; const own = role === 'owner';
  if (!own) {
    if (!TEAM.can(role, 'view')) cards.teamchat = `<section class="card" id="team-chat-card"><div class="card-head"><h2>Team chat</h2><a class="btn secondary small" href="/team-chat" target="_blank" rel="noopener">Pop out</a></div><div class="team-chat" data-team-chat></div><p class="muted small">Private to ${esc(user.team.ownerName)}'s team. Kept 30 days.</p></section>`;
    for (const k of Object.keys(cards)) if (!TEAM.can(role, TEAM.CARD_PERM[k] || 'owner')) delete cards[k];
    if (cards.streaminfo) { lay.right = ['streaminfo', ...(cards.teamchat ? ['teamchat'] : []), ...lay.right.filter((k) => k !== 'streaminfo' && k !== 'teamchat')]; lay.collapsed = lay.collapsed.filter((k) => k !== 'streaminfo'); }
    lay.hidden = lay.hidden.filter((k) => cards[k]); for (const k of Object.keys(cards)) if (![...lay.left, ...lay.right, ...lay.hidden].includes(k)) lay.right.push(k);
  }
  const VERB = { admin: "You're an admin for", mod: "You're moderating for", editor: "You're editing for" };
  const roleBar = own ? '' : `<div class="role-bar" role="note"><span class="avatar" aria-hidden="true">${esc(String(user.team.ownerName).slice(0, 1).toUpperCase())}</span><div><b>${esc(VERB[role])} ${esc(user.team.ownerName)}</b><span class="muted small">${esc({ admin: 'Moderation, stream info, alerts and the team. Payments and connected accounts stay with the owner.', mod: 'Chat moderation, team chat, the media queue and alert/TTS controls.', editor: 'Stream title and category, overlay, alerts and media.' }[role])}</span></div><form method="post" action="/team/switch" class="inline"><input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="owner_id" value="0"><button type="submit" class="secondary small">Back to my channel</button></form></div>`;
  const col = (keys) => keys.filter((k) => cards[k]).map((k) => D.wrap(k, cards[k], lay)).join('\n');
  const body = `<div class="dash dash2${lay.custom ? ' custom' : ''}" id="dash" data-layout="${esc(JSON.stringify(lay))}">
${roleBar}${own ? setupBanner(onboarding, csrf) : ''}
${own ? heldQueue(held, csrf) : ''}
${own ? '<div class="dash-bar"><button type="button" class="tts-kill" data-tts-kill aria-label="Kill TTS: stop all text-to-speech now"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/></svg><span>Kill TTS</span></button><button type="button" class="secondary small" id="dash-preflight" hidden>Pre-flight check</button><button type="button" class="secondary small" id="dash-edit" aria-pressed="false">Edit layout</button></div>' : '<div class="dash-bar"><button type="button" class="tts-kill" data-tts-kill aria-label="Kill TTS: stop all text-to-speech now"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/></svg><span>Kill TTS</span></button><button type="button" class="secondary small" id="dash-preflight" hidden>Pre-flight check</button><button type="button" id="dash-edit" hidden>Edit layout</button></div>'}
<section class="card" id="program-card" hidden>
<div class="card-head"><h2>Program</h2><div class="obs-acts">
<span class="studio-stat"><small>Bitrate</small><b id="prog-bitrate">—</b></span>
<span class="studio-stat"><small>FPS</small><b id="prog-fps">—</b></span>
<span class="studio-stat"><small>Dropped</small><b id="prog-dropped">—</b></span>
<span class="studio-stat"><small>CPU</small><b id="prog-cpu">—</b></span>
<span class="studio-stat"><small>Timer</small><b id="prog-timer">--:--</b></span>
<button type="button" id="prog-go">Go Live</button>
</div></div>
<div class="program-stage"><canvas id="program-preview" width="1280" height="720"></canvas><div id="program-editor"></div></div>
<p class="muted small" id="program-rate">receiving 0 fps · painted 0 fps</p>
<div id="prog-layers" class="layer-list"></div>
<div class="obs-scenes" id="prog-scenes" role="radiogroup" aria-label="Scene"></div>
<ul class="obs-mix" id="prog-mix"></ul>
<div id="prog-output-rows" class="output-rows" aria-label="Outputs"></div>
</section>
<script src="/broadcast/preview-draw.js"></script>
<script src="/broadcast/scene-edit.js"></script>
<div class="studio-top" id="studio-top"><div class="studio-live"><span class="studio-badge" data-studio-badge>OFFLINE</span><div class="viewer-strip" id="viewer-strip" aria-label="Live status per platform"></div></div>
<div class="studio-meta"><span class="studio-stat"><small>Viewers</small><b id="studio-viewers">0</b></span><span class="studio-stat"><small>Uptime</small><b id="studio-uptime" data-since="">--:--</b></span><span class="studio-stat"><small>Scene</small><b data-obs-scene-name>&ndash;</b></span>
<button type="button" class="secondary small" data-studio-test${cards.test ? '' : ' hidden'}>Test alert</button><a class="btn secondary small" href="/chat/popout" target="_blank" rel="noopener" data-popout>Pop out chat</a></div></div>
<section class="card" id="broadcast-stats"><div class="card-head"><h2>Stats</h2></div><dl class="broadcast-stats" id="broadcast-stats-grid"><div><dt>Bitrate</dt><dd id="dash-bitrate">—</dd></div><div><dt>Encoder fps</dt><dd id="dash-fps">—</dd></div><div><dt>Dropped</dt><dd id="dash-dropped">—</dd></div><div><dt>Lagged</dt><dd id="dash-lagged">—</dd></div><div><dt>Reconnects</dt><dd id="dash-reconnects">0</dd></div><div><dt>Recording</dt><dd id="dash-recording">Off</dd></div></dl><div id="dash-output-rows" class="output-rows" aria-label="Outputs">
<div class="output-row" data-output="antislave"><button type="button" class="switch" data-output-toggle="antislave" aria-pressed="true" aria-label="AntiSlave"><i></i></button><span class="output-name">AntiSlave</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="antislave">Start</button></div>
<div class="output-row" data-output="kick"><button type="button" class="switch" data-output-toggle="kick" aria-pressed="true" aria-label="Kick"><i></i></button><span class="output-name">Kick</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="kick">Start</button></div>
<div class="output-row" data-output="rumble"><button type="button" class="switch" data-output-toggle="rumble" aria-pressed="true" aria-label="Rumble"><i></i></button><span class="output-name">Rumble</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="rumble">Start</button></div>
<div class="output-row" data-output="twitch"><button type="button" class="switch" data-output-toggle="twitch" aria-pressed="true" aria-label="Twitch"><i></i></button><span class="output-name">Twitch</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="twitch">Start</button></div>
<div class="output-row" data-output="x"><button type="button" class="switch" data-output-toggle="x" aria-pressed="true" aria-label="X"><i></i></button><span class="output-name">X</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="x">Start</button></div>
<div class="output-row" data-output="youtube"><button type="button" class="switch" data-output-toggle="youtube" aria-pressed="true" aria-label="YouTube"><i></i></button><span class="output-name">YouTube</span><span class="output-state" data-state="off">off</span><button type="button" class="secondary small" data-output-act="youtube">Start</button></div>
</div><p class="muted small" id="dash-outputs">No output yet.</p></section>
<div class="dash-cols"><div class="dash-colA" data-col="left">${col(lay.left)}</div><div class="dash-colB" data-col="right">${col(lay.right)}</div></div>
<div class="dash-hidden" id="dash-hidden" hidden><h3>Hidden cards</h3><div class="dash-hidden-list">${lay.hidden.filter((k) => cards[k]).map((k) => D.wrap(k, cards[k], lay)).join('')}</div></div>
</div>`;
  return layout({ title: 'Dashboard', user, csrf, body, wide: true, styles: ['chat-panel.css', 'overlay-controls.css', 'goal-bar.css', 'chat-stats.css', 'team-chat.css'], scripts: ['cozy.js', 'alert-core.js', 'chat-common.js', 'chip-rail.js', 'multichat.js', 'stream-info.js', 'chat-stats.js', 'dashboard.js', 'tts-controls.js', 'tts-kill.js', 'links.js', 'dash-live.js', 'dash-preview.js', 'overlay-controls.js', 'goal-bar.js', 'dash-layout.js', 'media-queue.js', 'team-chat.js', 'obs-ws.js', 'obs-studio.js', 'program.js', 'preflight.js'] });
}

const FLASH = {
  studio: 'All-in-one overlay saved. It updates within a few seconds.', goal_reset: 'Goal progress reset to 0.',
  overlay: 'Alert defaults saved.', rumble: 'Rumble connection saved. Polling starts in a few seconds.', rumble_ok: 'Rumble key works: connected to your Live Stream API. You are not live right now; chat and rants appear as soon as you go live.', rumble_ok_live: 'Rumble key works and you are live: chat and rants are coming in now.', rumble_unverified: 'Rumble key saved, but Rumble could not be reached to check it right now. We will keep trying; check the status on this card in a minute.', rumble_removed: 'Rumble connection removed.',
  stripe: 'Stripe signing secret saved.', stripe_removed: 'Stripe secret removed.', overlay_token: 'New overlay URL created. Update it in OBS; the old one stopped working.',
  webhook_token: 'New webhook URL created. Update the endpoint URL in Stripe; the old one stopped working.', password: 'Password changed. Other sessions were logged out.',
  kick: 'Kick connected. Subscribing to events...', kick_removed: 'Kick disconnected.', relay_revoked: 'Relay token revoked.',
  monitor: 'Channel saved. Watching starts in a few seconds.', monitor_removed: 'Channel username removed.', x_connected: 'X connected.', leaderboard: 'Leaderboard saved.', x_removed: 'X disconnected.', x_scheduled: 'Scheduled stream saved on X.', x_scheduled_removed: 'Scheduled stream deleted on X.', x_live: 'Going live on X.', monitor_x: 'X username saved. It is used as soon as X grants API access.',
  stripe_key: 'Stripe secret key saved. Use "Test Stripe connection" to check it.', stripe_key_removed: 'Stripe secret key removed.', stripe_link: 'Payment Link saved.', stripe_link_removed: 'Payment Link removed.',
  paypal: 'PayPal settings saved.', paypal_removed: 'PayPal removed.',
  twitch_connected: 'Twitch connected. Follows, subs, cheers and viewer counts now come in.', twitch_disconnected: 'Twitch disconnected.',
  youtube_connected: 'YouTube connected. Chat is read automatically while you are live.', youtube_disconnected: 'YouTube disconnected.', youtube_key: 'YouTube API key saved.', youtube_key_removed: 'YouTube API key removed.',
  stripe_connected: 'Stripe connected. Card tips now go straight to your Stripe account.', stripe_disconnected: 'Stripe disconnected.', stripe_pending: 'Stripe saved your progress. Finish the remaining steps to start taking card tips.',
  safety: 'Chargeback protection saved.', safety_filters: 'Safety filters saved.',
  password_set: 'Password set. You can now also log in with your username and password.',
};

// Settings > Payments > Chargeback protection: max tip, 3D Secure, hold-and-approve over an amount, responsibility note
function safetyHtml({ hidden, sf }) {
  if (!sf) return '';
  const cur = esc(sf.currency); const on = (b) => (b ? ' checked' : '');
  const mode = (k, title, sub) => `<label class="seg-opt"><input type="radio" name="hold_mode" value="${k}"${on(sf.holdMode === k)}><span><b>${title}</b><small>${sub}</small></span></label>`;
  return `<section class="card safety" id="chargebacks"><div class="card-head"><h2>Chargeback protection</h2>${sf.require3ds ? '<span class="pill ok">3D Secure on</span>' : '<span class="pill warn">3D Secure off</span>'}</div>
<p class="muted">Limits that keep fraud and "friendly fraud" disputes away from your card tips. Applies to Stripe card tips on your tip page.</p>
<form method="post" action="/settings/payments/safety" class="safety-form">${hidden}
<div class="safety-row"><div class="safety-copy"><b>Maximum tip</b><small class="muted">Big one-off tips are where most stolen-card chargebacks happen. Minimum is ${esc(Number(sf.min).toFixed(2))} ${cur} (Profile &rarr; Tip box).</small></div>
<label class="money-in"><span class="sr-only">Maximum tip (${cur})</span><input type="number" name="max_amount" min="${esc(sf.min)}" max="10000" step="0.01" required value="${esc(sf.max)}"><span class="unit">${cur}</span></label></div>
<div class="safety-row"><div class="safety-copy"><b>Require 3D Secure</b><small class="muted">The tipper's bank verifies the card (often invisibly). If a verified payment is later disputed as fraud, liability usually shifts to the card issuer instead of you.</small></div>
<label class="check"><span class="sr-only">Require 3D Secure</span><input type="checkbox" name="require_3ds" value="1"${on(sf.require3ds)}></label></div>
<div class="safety-row stack"><div class="safety-copy"><b>Hold card tips for approval</b><small class="muted">Held tips are only authorised; the card is charged when you approve on the Dashboard (about 7 days to decide).</small></div>
<div class="seg" role="radiogroup" aria-label="Hold card tips">${mode('off', 'Off', 'Charge right away')}${mode('over', 'Over an amount', 'Only big tips wait')}${mode('all', 'All tips', 'Approve every tip')}</div>
<label class="money-in hold-over">Hold tips over<input type="number" name="hold_over" min="1" max="10000" step="0.01" value="${esc(sf.holdOver || 50)}"><span class="unit">${cur}</span></label></div>
<div class="resp-note" role="note"><b>Your responsibility</b><p>Card tips are charged on <b>your</b> Stripe account, so disputes and chargebacks (and Stripe's dispute fee) are handled by you in your Stripe Dashboard, not by Off-Brand Stream Tools. Tippers agree that tips are <b>voluntary, non-refundable gifts</b> (<a href="/refund-policy" target="_blank" rel="noopener">refund policy</a>); each payment records the tipper's email, name, message and time to help you answer a dispute.</p></div>
<div class="btn-row"><button type="submit">Save protection settings</button></div></form></section>
`;
}

// Settings > Payments: everything for Stripe and PayPal in setup order, each field with a saved/missing pill
const st = (ok, yes = 'saved', no = 'missing') => `<span class="pill ${ok ? 'ok' : 'warn'}">${ok ? yes : no}</span>`;
function paymentsHtml({ hidden, webhookUrl, stripeHint, local, pay }) {
  const pp = pay.paypal || {};
  const cn = pay.connect || {}; const ci = cn.enabled && cn.info && cn.info.ready !== false && cn.info; const pend = cn.enabled && cn.info && cn.info.ready === false;
  const ready = ci || pay.stripeKeyHint || pay.stripeLink;
  const manual = !!(pay.stripeKeyHint || stripeHint || pay.stripeLink);
  const connectBlock = ci
    ? `<div class="pay-step connect-step"><div class="step-head"><b>Connected with Stripe</b> ${st(true, ci.livemode ? 'live' : 'test mode')}</div>
<p class="muted small">Account <code>${esc(ci.account.slice(0, 9))}&hellip;${esc(ci.account.slice(-4))}</code>. Card tips are charged on <b>your</b> Stripe account and paid out by Stripe to you; paid tips pop up as alerts automatically. Nothing else to set up.</p>
<form method="post" action="/settings/stripe/disconnect" data-confirm="Disconnect Stripe? Card tips stop until you connect again (or use your own keys).">${hidden}<div class="btn-row"><button type="submit" class="danger">Disconnect Stripe</button></div></form></div>`
    : pend
      ? `<div class="pay-step connect-step"><div class="step-head"><b>Stripe setup not finished</b> <span class="pill warn">pending</span></div>
<p class="muted small">Stripe still needs a few details before card tips can be paid to you. Pick up where you left off:</p>
<div class="btn-row"><a class="btn stripe-connect" href="/settings/stripe/connect" rel="nofollow">Finish Stripe setup</a></div>
<form method="post" action="/settings/stripe/disconnect" data-confirm="Cancel Stripe setup?">${hidden}<div class="btn-row"><button type="submit" class="danger">Cancel</button></div></form></div>`
    : cn.enabled
      ? `<div class="pay-step connect-step"><div class="step-head"><b>Connect with Stripe</b> <span class="pill">recommended</span></div>
<p class="muted small">One click: log in to (or create) your Stripe account and approve. Tips go straight to your own Stripe account and pop up as alerts. No keys or webhooks to copy.</p>
<div class="btn-row"><a class="btn stripe-connect" href="/settings/stripe/connect" rel="nofollow">Connect with Stripe</a></div></div>`
      : `<div class="pay-step connect-step"><div class="step-head"><b>Connect with Stripe</b> <span class="pill warn">waiting for platform setup</span></div>
<p class="muted small"><b>Waiting for platform setup.</b> One-click Stripe login turns on as soon as the site's Stripe platform key is added. Until then you can set up Stripe with your own keys below (3 steps, about 5 minutes).</p>
<div class="btn-row"><button type="button" class="stripe-connect" disabled>Connect with Stripe (waiting for platform setup)</button></div></div>`;
  return `${safetyHtml({ hidden, sf: pay.safety })}<section class="card" id="stripe"><div class="card-head"><h2>Stripe</h2>${st(ready, 'tips enabled', 'tips not enabled yet')}</div>
${connectBlock}
<details class="adv pay-manual"${!cn.enabled || (manual && !ci) ? ' open' : ''}><summary>Advanced: use your own keys${ci && manual ? ' (Connect is used while connected)' : ''}</summary>
<p class="muted">Three steps and your tip page takes card payments that pop up as alerts. Step 1 enables tipping; steps 2 and 3 make paid tips show on stream.</p>
<div class="pay-step"><div class="step-head"><span class="step">1</span><b>Secret key</b> ${st(pay.stripeKeyHint)}</div>
<p class="muted small">Open <a href="https://dashboard.stripe.com/apikeys" target="_blank" rel="noopener noreferrer">dashboard.stripe.com/apikeys</a>. Recommended: <b>Create restricted key</b> with <b>Checkout Sessions: Write</b> (everything else "None") and paste it (<code>rk_live_...</code>). A standard secret key (<code>sk_live_...</code>) also works.</p>
${pay.stripeKeyHint ? `<p class="small">Stored key: <span class="secret-hint">${esc(pay.stripeKeyHint)}</span></p>` : ''}
<form method="post" action="/settings/stripe-checkout" autocomplete="off" class="inline-form">${hidden}
<label>Secret key${pay.stripeKeyHint ? ' (leave empty to keep the stored one)' : ''}<input type="password" name="secret_key" maxlength="260" autocomplete="off" spellcheck="false" placeholder="rk_live_... or sk_live_..."></label>
<div class="btn-row"><button type="submit" name="action" value="save_key">Save key</button>${pay.stripeKeyHint ? `<button type="submit" class="secondary" formaction="/settings/stripe/test" name="action" value="test">Test Stripe connection</button><button type="submit" class="danger" name="action" value="remove_key" formnovalidate>Remove key</button>` : ''}</div></form></div>
<div class="pay-step"><div class="step-head"><span class="step">2</span><b>Webhook URL</b> <span class="muted small">copy into Stripe</span></div>
<p class="muted small">Open <a href="https://dashboard.stripe.com/webhooks" target="_blank" rel="noopener noreferrer">dashboard.stripe.com/webhooks</a> &rarr; <b>Add endpoint</b>, paste this URL and select the event below.</p>
${copyRow('webhook-url', webhookUrl, 'Stripe webhook URL')}
<small class="muted">Event to select:</small>${copyRow('webhook-event', 'checkout.session.completed', 'Stripe event name')}
${local ? '<small class="muted">Local mode: Stripe needs a public HTTPS URL, so expose only <code>/webhook/stripe/...</code> through a tunnel (see README).</small>' : ''}
<details class="adv"><summary>Regenerate webhook URL</summary><form method="post" action="/settings/regenerate" data-confirm="Create a new webhook URL? You must update it in Stripe.">${hidden}<input type="hidden" name="which" value="webhook"><button class="secondary small" type="submit">Regenerate webhook URL</button></form></details></div>
<div class="pay-step"><div class="step-head"><span class="step">3</span><b>Signing secret</b> ${st(stripeHint)}</div>
<p class="muted small">On that endpoint's page in Stripe, click <b>Reveal</b> under "Signing secret" and paste it (<code>whsec_...</code>). Without it, payments work but don't trigger alerts.</p>
${stripeHint ? `<p class="small">Stored: <span class="secret-hint" id="stripe-hint">${esc(stripeHint)}</span></p>` : '<span id="stripe-hint" hidden>nothing</span>'}
<form method="post" action="/settings/stripe" autocomplete="off" class="inline-form">${hidden}
<label>Webhook signing secret<input type="password" name="secret" maxlength="220" placeholder="whsec_..." autocomplete="off" spellcheck="false"></label>
<div class="btn-row"><button type="submit" name="action" value="save">Save secret</button>${stripeHint ? '<button type="submit" class="danger" name="action" value="remove" formnovalidate>Remove</button>' : ''}</div></form></div>
<details class="adv pay-opt"${pay.stripeLink ? ' open' : ''}><summary>Optional: Stripe Payment Link instead of a key</summary><div class="pay-step"><div class="step-head"><b>Payment Link</b> ${st(pay.stripeLink, 'saved', 'not set')}</div>
<p class="muted small">A Stripe Payment Link shown as a "Tip via Stripe" button. Works without the secret key (add custom fields <code>name</code> and <code>message</code> in Stripe).</p>
<form method="post" action="/settings/stripe-checkout" autocomplete="off" class="inline-form">${hidden}
<label>Payment Link URL<input name="stripe_link" maxlength="500" value="${esc(pay.stripeLink || '')}" placeholder="https://buy.stripe.com/..."></label>
<div class="btn-row"><button type="submit" name="action" value="save_link">Save link</button>${pay.stripeLink ? '<button type="submit" class="danger" name="action" value="remove_link" formnovalidate>Remove link</button>' : ''}</div></form></div></details>
</details>
</section>
<section class="card" id="paypal"><div class="card-head"><h2>PayPal</h2>${st(pp.ready, 'tips enabled', 'tips not enabled yet')}</div>
<p class="muted">Business account with a REST app: open <a href="https://developer.paypal.com/dashboard/applications" target="_blank" rel="noopener noreferrer">developer.paypal.com &rarr; Apps &amp; Credentials</a> (Sandbox or Live) and create an app.</p>
<form method="post" action="/settings/paypal" autocomplete="off">${hidden}
<div class="pay-step"><div class="step-head"><span class="step">1</span><b>Client ID</b> ${st(pp.clientId)}</div>
<label>Client ID<input name="client_id" maxlength="128" value="${esc(pp.clientId || '')}" spellcheck="false"></label></div>
<div class="pay-step"><div class="step-head"><span class="step">2</span><b>Secret</b> ${st(pp.hint)}</div>
${pp.hint ? `<p class="small">Stored secret: <span class="secret-hint">${esc(pp.hint)}</span></p>` : ''}
<label>Secret${pp.hint ? ' (leave empty to keep the stored one)' : ''}<input type="password" name="secret" maxlength="128" autocomplete="off"></label></div>
<div class="pay-step"><div class="step-head"><span class="step">3</span><b>Webhook</b> <span class="muted small">for alerts</span> ${st(pp.webhookId)}</div>
<p class="muted small">In your PayPal app &rarr; <b>Add Webhook</b>, paste this URL, select the event below, then paste the Webhook ID.</p>
${copyRow('pp-webhook', pp.webhookUrl || '', 'PayPal webhook URL')}<small class="muted">Event to select:</small>${copyRow('pp-event', 'PAYMENT.CAPTURE.COMPLETED', 'PayPal event name')}
<label>Webhook ID<input name="webhook_id" maxlength="50" value="${esc(pp.webhookId || '')}" spellcheck="false"></label></div>
<label>Mode<select name="mode"><option value="sandbox"${pp.mode !== 'live' ? ' selected' : ''}>Sandbox (testing)</option><option value="live"${pp.mode === 'live' ? ' selected' : ''}>Live</option></select></label>
<div class="btn-row"><button type="submit" name="action" value="save">Save PayPal</button>${pp.ready ? '<button type="submit" class="secondary" formaction="/settings/paypal/test" name="action" value="test" formnovalidate>Test PayPal connection</button>' : ''}${pp.clientId ? '<button type="submit" class="danger" name="action" value="remove" formnovalidate>Remove PayPal</button>' : ''}</div></form></section>`;
}

function settingsPage({ user, csrf, settings: s, overlayUrl, webhookUrl, rumbleHint, stripeHint, error, local, flash, accounts, rumbleState, kickLinked, setup, team, pay = {}, extras = '' }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const chips = [['setup', 'Overlays & setup'], ['accounts', 'Accounts'], ['payments', 'Payments'], ...(local ? [] : [['team', 'Team'], ['account', 'Login & security']])]
    .map(([id, l]) => `<a class="pill-link" href="#${id}">${esc(l)}</a>`).join('') + (local ? '' : '<a class="pill-link" href="/team">Team &amp; invites</a><a class="pill-link" href="/invite-people">Invite people</a>');
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<div class="page-head"><div><h1>Settings</h1><p class="muted">Your overlays, connected accounts, payments, team and login. Alert types, sounds, GIFs and tests live on the <a href="/alerts">Alerts</a> tab.</p></div></div>
<nav class="pill-nav" aria-label="Settings sections">${chips}</nav>

<h2 class="group-title">Overlays &amp; setup</h2>
${setupSection(setup)}
${extras}

<h2 class="group-title" id="accounts-group">Connected accounts</h2>
<section class="card" id="accounts"><div class="acct-intro">
<p class="muted">Link all your channels to this one account. Kick, Rumble and X feed the <b>same</b> combined chat, TTS, alerts, <a href="/dashboard">dashboard</a> and stats. Each platform can be watched by <b>channel username</b> (read-only, no login), linked with a <b>full login / API key</b>, or both: they merge into one entry.</p></div>
${accounts && accounts.cards ? accounts.cards : '<p class="muted">Chat subsystem not available.</p>'}
${accounts ? accounts.relay : ''}
</section>

<h2 class="group-title" id="payments">Payments</h2>
${paymentsHtml({ hidden, webhookUrl, stripeHint, local, pay })}

${local ? '' : `<h2 class="group-title">Team</h2>
<section class="card" id="team"><div class="card-head"><h2>Team</h2><a class="btn secondary small" href="/team">Manage team</a></div>
<p class="muted">Give up to 5 moderators, 3 editors and 1 admin access to your channel without sharing your login. Payment keys, connected accounts and your password stay owner-only.</p>
${team ? `<div class="chip-stats">${['admin', 'mod', 'editor'].map((r) => `<span class="chip-stat"><b>${Number(team.counts[r] || 0)}/${TEAM.LIMITS[r]}</b> ${esc(TEAM.ROLE_LABEL[r])}${TEAM.LIMITS[r] > 1 ? 's' : ''}</span>`).join('')}</div>` : ''}</section>

<h2 class="group-title">Login &amp; security</h2>
<section class="card" id="account"><h2>Account</h2>
<dl class="kv"><dt>Username</dt><dd><b>${esc(user.username)}</b></dd><dt>Email</dt><dd>${/@kick-login\.invalid$/i.test(user.email) ? '<span class="muted">none (you signed up with Kick)</span>' : `<b>${esc(user.email)}</b>`}</dd>
<dt>Sign-in</dt><dd>${user.password_hash ? 'Password' : '<span class="pill warn">Kick only</span>'}${kickLinked ? ' &middot; Sign in with Kick' : ''}</dd></dl>
${user.password_hash ? `<details class="adv"><summary>Change password</summary><form method="post" action="/settings/password" class="pw-form">${hidden}
<label>Current password<input type="password" name="current" autocomplete="current-password" maxlength="200" required></label>
<label>New password (10+ characters)<input type="password" name="password" autocomplete="new-password" minlength="10" maxlength="200" required></label>
<button type="submit" class="secondary">Change password</button></form></details>` : `<form method="post" action="/settings/password" class="pw-form">${hidden}<p class="muted">You sign in with Kick. Set a password to also log in with your username <b>${esc(user.username)}</b>.</p>
<label>New password (10+ characters)<input type="password" name="password" autocomplete="new-password" minlength="10" maxlength="200" required></label>
<button type="submit">Set password</button></form>`}</section>`}`;
  return layout({ title: 'Settings', user, csrf, body, flash, scripts: ['dashboard.js', 'goal-bar.js', 'goal-editor.js'], styles: ['goal-bar.css'] });
}

module.exports = { setSocialLogins, esc, icon, layout, authPage, errorPage, dashboardPage, settingsPage, ttsControls, linkRow, copyRow, FLASH };
