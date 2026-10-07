'use strict';
// Server-rendered HTML. Everything interpolated goes through esc(); no inline scripts/styles (strict CSP).
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);

function layout({ title, user, csrf, body, scripts = [], flash }) {
  const nav = user
    ? `<nav><a href="/dashboard">Dashboard</a><a href="/dashboard/links">Links</a><a href="/stats">Stats</a><a href="/settings/alerts">Alerts</a><a href="/settings/profile">Profile</a><a href="/settings/media">Media</a><a href="/settings">Settings</a>
        <span class="spacer"></span><span class="who">${esc(user.username)}</span>
        ${user.localMode ? '<span class="muted">local mode</span>' : `<form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="link" type="submit">Log out</button></form>`}</nav>`
    : '<nav><a href="/login">Log in</a><a href="/signup">Sign up</a></nav>';
  const f = flash ? `<div class="flash ${esc(flash.kind || 'ok')}" role="status">${esc(flash.text)}</div>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="csrf" content="${esc(csrf || '')}">
<title>${esc(title)} - Off-Brand Stream Tools</title><link rel="stylesheet" href="/static/style.css"></head>
<body><header><a class="brand" href="/">Off-Brand Stream Tools</a>${nav}</header>
<main>${f}${body}</main>${scripts.map((s) => `<script src="/static/${esc(s)}" defer></script>`).join('')}</body></html>`;
}

function authPage({ mode, csrf, error, values = {}, signupEnabled }) {
  const login = mode === 'login';
  const err = error ? `<div class="flash err" role="alert">${esc(error)}</div>` : '';
  const body = login
    ? `<section class="card narrow"><h1>Log in</h1>${err}
<form method="post" action="/login" autocomplete="on">
<input type="hidden" name="_csrf" value="${esc(csrf)}">
<label>Username or email<input name="identifier" value="${esc(values.identifier)}" maxlength="254" autocomplete="username" required autofocus></label>
<label>Password<input name="password" type="password" maxlength="200" autocomplete="current-password" required></label>
<button type="submit">Log in</button></form>
${signupEnabled ? '<p class="muted">No account? <a href="/signup">Sign up</a></p>' : '<p class="muted">Sign-up is currently disabled on this server.</p>'}
</section>`
    : `<section class="card narrow"><h1>Sign up</h1>${err}
<form method="post" action="/signup" autocomplete="on">
<input type="hidden" name="_csrf" value="${esc(csrf)}">
<label>Username<input name="username" value="${esc(values.username)}" minlength="3" maxlength="32" pattern="[A-Za-z0-9_\\-]+" autocomplete="username" required autofocus>
<small>3-32 letters, digits, <code>_</code> or <code>-</code></small></label>
<label>Email<input name="email" type="email" value="${esc(values.email)}" maxlength="254" autocomplete="email" required>
<small>Used to log in. There is no email verification or password-reset email yet.</small></label>
<label>Password<input name="password" type="password" minlength="10" maxlength="200" autocomplete="new-password" required>
<small>At least 10 characters.</small></label>
<button type="submit">Create account</button></form>
<p class="muted">Already registered? <a href="/login">Log in</a></p></section>`;
  return layout({ title: login ? 'Log in' : 'Sign up', csrf, body });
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

function onboardingCard(o, csrf) {
  if (!o) return '';
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const items = o.steps.map((s, i) => `<li class="${s.done ? 'done' : 'todo'}"><span class="tick" aria-hidden="true">${s.done ? '&#10003;' : i + 1}</span><div><b>${s.href ? `<a href="${esc(s.href)}">${esc(s.title)}</a>` : esc(s.title)}</b>${s.optional ? ' <small class="muted">optional</small>' : ''}${s.done ? ' <small class="muted">(done)</small>' : ''}
<div class="muted">${esc(s.text)}</div>${s.urls ? s.urls.map(([label, url], j) => `<small>${esc(label)}</small>${copyRow(`ob-${s.id}-${j}`, url, label)}`).join('') : ''}</div></li>`).join('');
  return `<section class="card onboarding" id="onboarding"><h2>Get started <small class="muted">${o.done}/${o.total} done</small></h2><ol class="checklist">${items}</ol>
<form method="post" action="/onboarding/dismiss">${hidden}<button class="secondary small" type="submit">Hide this checklist</button> <small class="muted">Bring it back any time: <a href="/dashboard?onboarding=1">/dashboard?onboarding=1</a></small></form></section>`;
}

// Chat TTS controls (dashboard + chat panel): play/pause, skip, clear, speech rate, interval. public/static/tts-controls.js
function ttsControls(t) {
  if (!t) return '';
  const rate = Number(t.rate) || 1, iv = Number(t.intervalSec) || 0;
  return `<section class="card tts-controls" id="tts-controls" data-paused="${t.paused ? 1 : 0}"><h2>Chat TTS</h2>
<p id="tts-now" class="muted" aria-live="polite">${t.paused ? 'Paused.' : 'Idle.'}</p>
<div class="row wrap"><button type="button" id="tts-toggle" data-ttsc="toggle" aria-pressed="${t.paused ? 'true' : 'false'}">${t.paused ? '&#9654; Play' : '&#10074;&#10074; Pause'}</button>
<button type="button" class="secondary" data-ttsc="skip">&#9197; Skip</button><button type="button" class="secondary" data-ttsc="clear">Clear queue</button>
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

function dashboardPage({ user, csrf, overlayUrl, status, alerts, onboarding, tts, links }) {
  const r = status.integrations.rumble, st = status.integrations.stripe;
  const body = `${onboardingCard(onboarding, csrf)}
<section class="card"><h1>Dashboard</h1>
<h3>OBS browser source URL</h3>
${copyRow('overlay-url', overlayUrl, 'Overlay URL')}
<small class="muted">Add it in OBS: Sources &rarr; + &rarr; Browser, width 1280, height 400. Anyone with this URL can watch your alerts: regenerate it in Settings if it leaks. Overlays connected now: <b id="overlay-count">${status.overlays}</b>.</small>
<form id="test-tip" class="grid">
<label>Name<input name="donor" value="TestDonor" maxlength="64"></label>
<label>Amount<input name="amount" type="number" step="0.01" min="0" value="5.00"></label>
<label>Message<input name="message" value="Great stream, keep it up!" maxlength="300"></label>
</form><button type="submit" form="test-tip">Send test tip</button> <span id="test-result" class="muted"></span>
</section>
${ttsControls(tts)}
${linksCard(links, csrf)}
<section class="card"><h2>Connections</h2><div class="grid cards3">
<div class="card"><h3>Rumble</h3><p id="rumble-state">${pill(r.state)}</p><p class="muted" id="rumble-detail">${esc(r.lastError || (r.state === 'not_configured' ? 'Add your Live Stream API URL in Settings.' : ''))}</p></div>
<div class="card"><h3>Stripe tips</h3><p id="stripe-state">${pill(st.configured ? 'configured' : 'not_configured')}</p><p class="muted" id="stripe-detail">${st.lastEventAt ? 'Last tip: ' + fmtTime(st.lastEventAt) : st.configured ? 'No Stripe tips received yet.' : 'Add your webhook signing secret in Settings.'}</p></div>
<div class="card"><h3>Kick</h3><p>${pill(status.integrations.kick.state || 'not_configured')}</p><p class="muted">${status.integrations.kick.username ? 'Channel: ' + esc(status.integrations.kick.username) : '<a href="/settings/chat">Connect Kick</a>'}</p></div>
<div class="card"><h3>X</h3><p>${pill('soon', 'awaiting API approval')}</p></div>
</div><p class="muted"><a href="/dashboard/chat">Live chat &amp; viewer counts</a> &middot; <a href="/settings/chat">Chat &amp; TTS settings, chat overlay URLs</a></p></section>
<section class="card"><h2>Recent alerts</h2>${alertsTable(alerts)}</section>`;
  return layout({ title: 'Dashboard', user, csrf, body, scripts: ['alert-core.js', 'dashboard.js', 'tts-controls.js', 'links.js'] });
}

const FLASH = {
  overlay: 'Overlay settings saved.', rumble: 'Rumble connection saved. Polling starts in a few seconds.', rumble_removed: 'Rumble connection removed.',
  stripe: 'Stripe signing secret saved.', stripe_removed: 'Stripe secret removed.', overlay_token: 'New overlay URL created. Update it in OBS; the old one stopped working.',
  webhook_token: 'New webhook URL created. Update the endpoint URL in Stripe; the old one stopped working.', password: 'Password changed. Other sessions were logged out.',
};

function settingsPage({ user, csrf, settings: s, overlayUrl, webhookUrl, rumbleHint, stripeHint, error, local, flash }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<section class="card"><h1>Settings</h1><h2>Overlay &amp; text-to-speech</h2>
<form method="post" action="/settings/overlay">${hidden}
<label class="check"><input type="checkbox" name="tts_enabled" value="1"${s.tts_enabled ? ' checked' : ''}>Read alerts aloud (browser text-to-speech)</label>
<label>Max message length (characters shown/spoken)<input type="number" name="max_length" min="10" max="300" value="${esc(s.max_length)}"></label>
<label>Voice (part of the voice name, e.g. "Zira" or "Google US"; empty = default)<input name="voice" maxlength="64" value="${esc(s.voice)}"></label>
<label>Hold time (ms the card stays up)<input type="number" name="hold_ms" min="1000" max="60000" step="500" value="${esc(s.hold_ms)}"></label>
<p class="muted">Reading viewer chat aloud (Rumble, Kick, <code>!tts</code>, filters, queue) is set up under <a href="/settings/chat">Chat &amp; TTS</a>.</p>
<button type="submit">Save overlay settings</button></form>
<h3>Overlay URL</h3>${copyRow('overlay-url', overlayUrl, 'Overlay URL')}
<form method="post" action="/settings/regenerate" data-confirm="Create a new overlay URL? The current one stops working immediately.">${hidden}<input type="hidden" name="which" value="overlay"><button class="secondary" type="submit">Regenerate overlay URL</button></form>
</section>

<section class="card" id="rumble"><h2>Rumble</h2>
<p class="muted">Paste the Live Stream API URL from <a href="https://rumble.com/account/livestream-api" rel="noopener noreferrer" target="_blank">rumble.com/account/livestream-api</a> (it contains your private key). It is stored encrypted and never shown again in full.</p>
<p>Stored: <span class="secret-hint" id="rumble-hint">${rumbleHint ? esc(rumbleHint) : 'nothing'}</span></p>
<form method="post" action="/settings/rumble" autocomplete="off">${hidden}
<label>Live Stream API URL<input type="password" name="url" maxlength="600" placeholder="https://rumble.com/-livestream-api/get-data?key=..." autocomplete="off" spellcheck="false"></label>
<button type="submit" name="action" value="save">Save</button>${rumbleHint ? ' <button type="submit" class="danger" name="action" value="remove" formnovalidate>Remove</button>' : ''}</form>
</section>

<section class="card"><h2>Stripe tips (Payment Link)</h2>
<ol class="muted"><li>In Stripe: Developers &rarr; Webhooks &rarr; add an endpoint with this URL and the event <code>checkout.session.completed</code>.</li>
<li>Copy that endpoint's signing secret (<code>whsec_...</code>) here.</li></ol>
<h3>Your webhook URL</h3>${copyRow('webhook-url', webhookUrl, 'Stripe webhook URL')}
${local ? '<small class="muted">Local mode: Stripe needs a public HTTPS URL, so expose only <code>/webhook/stripe/...</code> through a tunnel (see README).</small>' : ''}
<form method="post" action="/settings/regenerate" data-confirm="Create a new webhook URL? You must update it in Stripe.">${hidden}<input type="hidden" name="which" value="webhook"><button class="secondary" type="submit">Regenerate webhook URL</button></form>
<p>Stored signing secret: <span class="secret-hint" id="stripe-hint">${stripeHint ? esc(stripeHint) : 'nothing'}</span></p>
<form method="post" action="/settings/stripe" autocomplete="off">${hidden}
<label>Webhook signing secret<input type="password" name="secret" maxlength="220" placeholder="whsec_..." autocomplete="off" spellcheck="false"></label>
<button type="submit" name="action" value="save">Save</button>${stripeHint ? ' <button type="submit" class="danger" name="action" value="remove" formnovalidate>Remove</button>' : ''}</form>
</section>

<section class="grid cards3">
<div class="card"><h2>Connect Kick</h2><p class="muted">Kick OAuth + webhooks (chat, follows, subs, KICKs, live status, viewer count).</p><a class="btn" href="/settings/chat">Kick &amp; chat settings</a></div>
<div class="card"><h2>Connect X</h2><p class="muted">X Livestream chat needs an approved (whitelisted) X app: awaiting API approval.</p><button type="button" disabled>Awaiting approval</button></div>
</section>

${local ? '' : `<section class="card"><h2>Account</h2><p>Username: <b>${esc(user.username)}</b> &middot; Email: <b>${esc(user.email)}</b></p>
<form method="post" action="/settings/password">${hidden}
<label>Current password<input type="password" name="current" autocomplete="current-password" maxlength="200" required></label>
<label>New password (10+ characters)<input type="password" name="password" autocomplete="new-password" minlength="10" maxlength="200" required></label>
<button type="submit" class="secondary">Change password</button></form></section>`}`;
  return layout({ title: 'Settings', user, csrf, body, flash, scripts: ['dashboard.js'] });
}

module.exports = { esc, layout, authPage, errorPage, dashboardPage, settingsPage, ttsControls, linkRow, FLASH };
