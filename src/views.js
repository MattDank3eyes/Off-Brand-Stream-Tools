'use strict';
// Server-rendered HTML. Everything interpolated goes through esc(); no inline scripts/styles (strict CSP).
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);

function layout({ title, user, csrf, body, scripts = [], flash }) {
  const nav = user
    ? `<nav><a href="/dashboard">Dashboard</a><a href="/settings">Settings</a>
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

module.exports = { esc, layout, authPage, errorPage };
