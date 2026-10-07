'use strict';
// Server-rendered HTML. Everything interpolated goes through esc(); no inline scripts/styles (strict CSP).
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);

function layout({ title, user, csrf, body, scripts = [], flash }) {
  const nav = user
    ? `<nav><a href="/dashboard">Dashboard</a><a href="/stats">Stats</a><a href="/settings/alerts">Alerts</a><a href="/settings/profile">Profile</a><a href="/settings/media">Media</a><a href="/settings">Settings</a>
        <span class="spacer"></span><span class="who">${esc(user.username)}</span>
        ${user.localMode ? '<span class="muted">local mode</span>' : `<form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="link" type="submit">Log out</button></form>`}</nav>`
    : '<nav><a href="/login">Log in</a><a href="/signup">Sign up</a></nav>';
  const f = flash ? `<div class="flash ${esc(flash.kind || 'ok')}" role="status">${esc(flash.text)}</div>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="csrf" content="${esc(csrf || '')}">
<title>${esc(title)} - Stream Alerts</title><link rel="stylesheet" href="/static/style.css"></head>
<body><header><a class="brand" href="/">Stream Alerts</a>${nav}</header>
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

function errorPage(code, text, user, csrf) {
  return layout({ title: String(code), user, csrf, body: `<section class="card narrow"><h1>${esc(code)}</h1><p>${esc(text)}</p><p><a href="/">Home</a></p></section>` });
}


const fmtTime = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '-');
const fmtAmount = (a, c) => `${Number(a).toFixed(2)} ${esc(c)}`;
const PILL = { live: 'ok', not_live: 'warn', idle: 'warn', starting: 'warn', configured: 'ok', error: 'err', disabled: 'err', not_configured: '', stopped: 'warn', soon: 'soon' };
const pill = (state, text) => `<span class="pill ${PILL[state] || ''}" data-state="${esc(state)}">${esc(text || state.replace(/_/g, ' '))}</span>`;

function alertsTable(alerts) {
  if (!alerts.length) return '<p class="muted" id="no-alerts">No alerts yet. Send a test tip.</p><table id="alerts" hidden><tbody></tbody></table>';
  return `<table id="alerts"><thead><tr><th>Time</th><th>From</th><th>Amount</th><th>Source</th><th>Message</th></tr></thead><tbody>${alerts.map((a) =>
    `<tr><td>${fmtTime(a.ts)}</td><td>${esc(a.donor)}</td><td>${fmtAmount(a.amount, a.currency)}</td><td>${esc(a.platform)} / ${esc(a.source)}</td><td>${esc(a.message)}</td></tr>`).join('')}</tbody></table>`;
}

function copyRow(id, value, label) {
  return `<div class="row"><input id="${esc(id)}" type="text" value="${esc(value)}" readonly aria-label="${esc(label)}"><button type="button" class="secondary" data-copy="${esc(id)}">Copy</button></div>`;
}

function dashboardPage({ user, csrf, overlayUrl, status, alerts }) {
  const r = status.integrations.rumble, st = status.integrations.stripe;
  const body = `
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
<section class="card"><h2>Connections</h2><div class="grid cards3">
<div class="card"><h3>Rumble</h3><p id="rumble-state">${pill(r.state)}</p><p class="muted" id="rumble-detail">${esc(r.lastError || (r.state === 'not_configured' ? 'Add your Live Stream API URL in Settings.' : ''))}</p></div>
<div class="card"><h3>Stripe tips</h3><p id="stripe-state">${pill(st.configured ? 'configured' : 'not_configured')}</p><p class="muted" id="stripe-detail">${st.lastEventAt ? 'Last tip: ' + fmtTime(st.lastEventAt) : st.configured ? 'No Stripe tips received yet.' : 'Add your webhook signing secret in Settings.'}</p></div>
<div class="card"><h3>Kick</h3><p>${pill(status.integrations.kick.state || 'not_configured')}</p><p class="muted">${status.integrations.kick.username ? 'Channel: ' + esc(status.integrations.kick.username) : '<a href="/settings/chat">Connect Kick</a>'}</p></div>
<div class="card"><h3>X</h3><p>${pill('soon', 'awaiting API approval')}</p></div>
</div><p class="muted"><a href="/dashboard/chat">Live chat, viewer counts &amp; chat TTS controls</a> &middot; <a href="/settings/chat">Chat &amp; TTS settings, chat overlay URLs</a></p></section>
<section class="card"><h2>Recent alerts</h2>${alertsTable(alerts)}</section>`;
  return layout({ title: 'Dashboard', user, csrf, body, scripts: ['dashboard.js'] });
}

const FLASH = {
  overlay: 'Overlay settings saved.', rumble: 'Rumble connection saved. Polling starts in a few seconds.', rumble_removed: 'Rumble connection removed.',
  stripe: 'Stripe signing secret saved.', stripe_removed: 'Stripe secret removed.', overlay_token: 'New overlay URL created. Update it in OBS; the old one stopped working.',
  webhook_token: 'New webhook URL created. Update the endpoint URL in Stripe; the old one stopped working.', password: 'Password changed. Other sessions were logged out.',
};

function settingsPage({ user, csrf, settings: s, overlayUrl, webhookUrl, rumbleHint, stripeHint, error, local, flash }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const opt = (v, label) => `<option value="${v}"${s.chat_tts_mode === v ? ' selected' : ''}>${label}</option>`;
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<section class="card"><h1>Settings</h1><h2>Overlay &amp; text-to-speech</h2>
<form method="post" action="/settings/overlay">${hidden}
<label class="check"><input type="checkbox" name="tts_enabled" value="1"${s.tts_enabled ? ' checked' : ''}>Read alerts aloud (browser text-to-speech)</label>
<label>Max message length (characters shown/spoken)<input type="number" name="max_length" min="10" max="300" value="${esc(s.max_length)}"></label>
<label>Voice (part of the voice name, e.g. "Zira" or "Google US"; empty = default)<input name="voice" maxlength="64" value="${esc(s.voice)}"></label>
<label>Hold time (ms the card stays up)<input type="number" name="hold_ms" min="1000" max="60000" step="500" value="${esc(s.hold_ms)}"></label>
<label>Legacy Rumble-only chat TTS (spoken in this overlay)<select name="chat_tts_mode">${opt('off', 'Off')}${opt('command', 'Only messages starting with !tts')}${opt('all', 'All chat messages')}</select>
<small>Superseded by <a href="/settings/chat">Chat &amp; TTS</a> (all platforms, tip priority, queue controls, server audio). Leave this Off when you use that.</small></label>
<button type="submit">Save overlay settings</button></form>
<h3>Overlay URL</h3>${copyRow('overlay-url', overlayUrl, 'Overlay URL')}
<form method="post" action="/settings/regenerate" data-confirm="Create a new overlay URL? The current one stops working immediately.">${hidden}<input type="hidden" name="which" value="overlay"><button class="secondary" type="submit">Regenerate overlay URL</button></form>
</section>

<section class="card"><h2>Rumble</h2>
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

module.exports = { esc, layout, authPage, errorPage, dashboardPage, settingsPage, FLASH };
