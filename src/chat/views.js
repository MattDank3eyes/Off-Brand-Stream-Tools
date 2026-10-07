'use strict';
// HTML for the chat pages. Same rules as src/views.js: everything interpolated goes through esc(), no inline
// scripts or styles (strict CSP).
const { esc, layout, ttsControls, linkRow } = require('../views');

const OVERLAY_CSP = "default-src 'self'; img-src 'self' data: https://files.kick.com; media-src 'self'; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const PAGE_CSP = "default-src 'self'; img-src 'self' data: https://files.kick.com; media-src 'self'; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self' https://id.kick.com; frame-ancestors 'none'";

function overlayHtml(kind) {
  const scripts = { chat: 'chat-overlay.js', viewers: 'chat-viewers.js', emotes: 'chat-emotes.js' };
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(kind)} overlay</title>
<link rel="stylesheet" href="/static/chat-overlay.css"></head>
<body class="ov-${esc(kind)}"><div id="root"></div><div id="debug"></div>
<script src="/static/chat-common.js"></script><script src="/static/${scripts[kind]}"></script></body></html>`;
}

// Same shell as every page (the nav already has Chat, Links and Chat & TTS) plus the chat panel stylesheet.
function chatLayout(opts) {
  return layout({ ...opts, styles: ['chat-panel.css', ...(opts.styles || [])] });
}

const PILL = { connected: 'ok', live: 'ok', not_live: 'warn', connecting: 'warn', reconnecting: 'warn', stopped: 'warn', error: 'err', needs_reauth: 'err', not_configured: '', unavailable: 'soon', awaiting_approval: 'soon' };
const pill = (state, text) => `<span class="pill ${PILL[state] || ''}" data-state="${esc(state)}">${esc(text || String(state).replace(/_/g, ' '))}</span>`;
const copyRow = (id, value, label) => `<div class="row"><input id="${esc(id)}" type="text" value="${esc(value)}" readonly aria-label="${esc(label)}"><button type="button" class="secondary" data-copy="${esc(id)}">Copy</button></div>`;
const chk = (name, on, label) => `<label class="check"><input type="checkbox" name="${esc(name)}" value="1"${on ? ' checked' : ''}>${label}</label>`;
const sel = (name, value, opts) => `<select name="${esc(name)}">${opts.map(([v, l]) => `<option value="${esc(v)}"${String(value) === String(v) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
const num = (name, value, min, max, step = 1) => `<input type="number" name="${esc(name)}" min="${min}" max="${max}" step="${step}" value="${esc(value)}">`;

// Kick account linking + the cloud relay card. Rendered on the Settings page (Settings -> Connected accounts), next to
// Rumble, X and AntiSlave; the routes (/settings/kick/*, /auth/kick/callback, /settings/chat/relay) redirect back there.
function kickAccountHtml({ csrf, status, local, kickApp, base, relayToken }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const k = status.adapters.kick;
  const kickBody = k.mode === 'relay'
    ? `<p>Receiving Kick events through the relay at <code>${esc(k.relayHost || '')}</code>. ${pill(k.state)}</p><p class="muted">${esc(k.lastError || '')}</p>`
    : !kickApp.enabled
      ? `<div class="notice warn" id="kick-not-configured" role="note"><b>Kick isn't set up on this server yet.</b>
<p>Linking a Kick account needs a Kick developer app registered by whoever runs this server. Until then there is nothing to connect, so the button stays off.</p></div>
<button type="button" disabled aria-describedby="kick-not-configured">Connect Kick</button>
<details class="help"><summary>For the server admin</summary><p class="muted">Register an app at <a href="https://kick.com/settings/developer" target="_blank" rel="noopener noreferrer">kick.com/settings/developer</a> with the redirect URL <code>${esc((base || '') + '/auth/kick/callback')}</code> and the webhook URL <code>${esc((base || '') + '/webhook/kick')}</code>, then set <code>KICK_CLIENT_ID</code> and <code>KICK_CLIENT_SECRET</code> on the server and restart it (README &rarr; "Kick").</p></details>`
      : k.account
        ? `<p>Connected as <b>${esc(k.account.username)}</b> (broadcaster id ${esc(k.account.broadcasterUserId)}) ${pill(k.state)}</p>
<p class="muted">Scopes: <code>${esc(k.account.scopes || '-')}</code>${k.lastError ? `<br>Last error: ${esc(k.lastError)}` : ''}${k.subscriptions && k.subscriptions.errors.length ? `<br>Subscription errors: ${esc(k.subscriptions.errors.join('; '))}` : ''}</p>
<form method="post" action="/settings/kick/disconnect" data-confirm="Disconnect Kick? Event subscriptions are removed and the token revoked.">${hidden}<button type="submit" class="danger">Disconnect Kick</button></form>`
        : `<form method="post" action="/settings/kick/connect">${hidden}
<p class="muted">Always requested: <code>user:read</code> (your channel id) and <code>events:subscribe</code> (chat, follows, subs, KICKs, live status).</p>
${chk('mod_delete', true, 'Allow deleting chat messages from the dashboard (<code>moderation:chat_message:manage</code>)')}
${chk('mod_ban', true, 'Allow banning / timing out users from the dashboard (<code>moderation:ban</code>)')}
${chk('chat_write', false, 'Allow sending chat messages (<code>chat:write</code>, not used yet)')}
<button type="submit">Connect Kick</button></form>`;
  const kick = `${kickBody}
${kickApp.enabled && !local ? `<p class="muted">Kick sends events to <code>${esc(kickApp.webhookUrl || '(PUBLIC_URL not set)')}</code>.</p>` : ''}
${local && k.mode !== 'relay' ? '<p class="muted">Local mode: Kick webhooks need a public HTTPS URL. Run a tunnel (Cloudflare Tunnel / ngrok) to <code>/webhook/kick</code> and set <code>PUBLIC_URL</code>, or use the relay from a cloud deployment (README).</p>' : ''}`;
  const relay = local ? '' : `<div class="card" id="kick-relay"><h3>Kick relay for the local app</h3>
<p class="muted">A local (desktop) install cannot receive Kick webhooks without a public URL. It can instead connect to this server and receive your verified Kick events: set <code>KICK_RELAY_URL=${esc(base.replace(/^http/, 'ws'))}/ws/kick-relay</code> and <code>KICK_RELAY_TOKEN</code> in the local app's <code>.env</code>. Relay clients connected now: <b>${status.relayClients}</b>.</p>
${relayToken ? `<p><b>New relay token (shown once):</b></p>${copyRow('relay-token', relayToken, 'Relay token')}` : ''}
<form method="post" action="/settings/chat/relay" class="inline">${hidden}<button type="submit" name="action" value="create" class="secondary">${status.hasRelayToken ? 'Replace relay token' : 'Create relay token'}</button></form>
${status.hasRelayToken ? ` <form method="post" action="/settings/chat/relay" class="inline">${hidden}<button type="submit" name="action" value="revoke" class="danger">Revoke</button></form>` : ''}</div>`;
  return { kick, relay, state: k.state };
}

function chatSettingsPage({ user, csrf, s, base, token, status, flash, error }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const t = s.tts; const o = s.overlay; const e = s.emoteWall;
  const engineList = status.engines.map((x) => `<li><b>${esc(x.label)}</b>: ${x.available ? pill('connected', 'available') : pill('unavailable', 'not available')} <span class="muted inline">${esc(x.note || '')}</span></li>`).join('');
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<section class="card"><h1>Chat &amp; TTS</h1>
<h3>OBS browser sources</h3>
<p class="muted">Chat overlay (transparent; also plays chat TTS unless <code>?tts=0</code>):</p>${copyRow('chat-url', `${base}/chat/${token}`, 'Chat overlay URL')}
<p class="muted">Viewer count widget:</p>${copyRow('viewers-url', `${base}/widget/viewers/${token}`, 'Viewer widget URL')}
<p class="muted">Emote wall:</p>${copyRow('emotes-url', `${base}/widget/emotes/${token}`, 'Emote wall URL')}
<small class="muted">Query params override settings per source: <code>?lines=10&amp;font=24&amp;fade=0&amp;fadeAfter=20&amp;badges=0&amp;icons=0&amp;platforms=kick,rumble&amp;tts=0|1|only&amp;debug=1</code>. These URLs use your overlay token: regenerating it in Settings changes them too.</small>
</section>

<section class="card" id="platforms"><h2>Platforms</h2>
<p class="muted">Rumble, Kick, X and AntiSlave accounts are linked under <a href="/settings#accounts">Settings &rarr; Connected accounts</a>.
Status: ${['rumble', 'kick', 'x', 'antislave'].map((p) => `${esc({ rumble: 'Rumble', kick: 'Kick', x: 'X', antislave: 'AntiSlave' }[p])} ${pill(status.adapters[p] ? status.adapters[p].state : 'not_configured')}`).join(' &middot; ')}</p></section>

<section class="card"><h2>Chat text-to-speech</h2>

<form method="post" action="/settings/chat">${hidden}<input type="hidden" name="section" value="tts">
<label>Mode${sel('mode', t.mode, [['off', 'Off'], ['command', 'Only messages starting with the command'], ['all', 'All chat messages'], ['subs_donors', 'Subscribers and donors only']])}</label>
<label>Command<input name="command" maxlength="21" value="${esc(t.command)}"></label>
<div class="grid">${chk('platform_rumble', t.platforms.rumble, 'Rumble')}${chk('platform_kick', t.platforms.kick, 'Kick')}${chk('platform_x', t.platforms.x, 'X')}${chk('platform_test', t.platforms.test, 'Dashboard test messages')}</div>
${chk('read_username', t.readUsername, 'Read the username ("name says: ...")')}
<label>Ignored users (bots), comma or space separated<textarea name="ignored_users" rows="2">${esc(t.ignoredUsers.join(', '))}</textarea></label>
<label>Extra blocked words<textarea name="blocked_words" rows="2">${esc(t.blockedWords.join(', '))}</textarea></label>
<div class="grid">
<label>Max spoken messages per minute (all viewers)${num('per_minute', t.perMinute, 1, 60)}</label>
<label>Per-viewer cooldown (seconds)${num('user_cooldown_sec', t.userCooldownSec, 0, 3600)}</label>
<label>Queue length (oldest dropped)${num('max_queue', t.maxQueue, 1, 50)}</label>
<label>Max characters read${num('max_chars', t.maxChars, 10, 500)}</label>
<label>Profanity${sel('profanity', t.profanity, [['mask', 'Replace with "beep"'], ['skip', 'Skip the message'], ['off', 'Off']])}</label>
<label>Links${sel('links', t.links, [['replace', 'Say "link"'], ['remove', 'Remove'], ['skip', 'Skip the message']])}</label>
<label>Emotes${sel('emotes', t.emotes, [['strip', 'Do not read'], ['read', 'Read emote names']])}</label>
</div>
<h3>Engine</h3>
<label>Speech engine${sel('engine', t.engine, [['browser', 'Browser speechSynthesis in the overlay (default)'], ['server', 'Server-generated audio']])}</label>
<label>Server engine (used for "server" and for the fallback)${sel('server_engine', t.serverEngine, status.engines.map((x) => [x.id, x.label + (x.available ? '' : ' (not available)')]))}</label>
${chk('auto_fallback', t.autoFallback, 'Use server audio automatically when the overlay has no speech voices (OBS)')}
<ul class="muted">${engineList}</ul>
<div class="grid">
<label>Voice (browser: part of the voice name; espeak-ng: e.g. <code>en-us</code>; Google: e.g. <code>en-US-Standard-C</code>)<input name="voice" maxlength="64" value="${esc(t.voice)}"></label>
<label>Rate (0.5-2)${num('rate', t.rate, 0.5, 2, 0.1)}</label>
<label>Volume (0-1)${num('volume', t.volume, 0, 1, 0.05)}</label>
</div>
<button type="submit">Save chat TTS</button></form>
<p class="muted">Tip alerts always win: while a tip alert plays, chat TTS waits, and a chat message being read is cut off and re-queued. Skip / clear-queue controls are on the <a href="/dashboard/chat">chat dashboard</a>.</p>
</section>

<section class="card"><h2>Chat overlay &amp; emote wall</h2>
<form method="post" action="/settings/chat">${hidden}<input type="hidden" name="section" value="overlay">
<div class="grid">
<label>Max lines${num('max_lines', o.maxLines, 1, 100)}</label>
<label>Font size (px)${num('font_size', o.fontSize, 8, 96)}</label>
<label>Fade out after (seconds)${num('fade_after_sec', o.fadeAfterSec, 1, 3600)}</label>
</div>
${chk('fade', o.fade, 'Fade out old messages')}${chk('show_badges', o.showBadges, 'Show badges')}${chk('show_icons', o.showIcons, 'Show platform icons')}${chk('hide_commands', o.hideCommands, 'Hide "!command" messages')}
<h3>Emote wall</h3><div class="grid">
<label>Max emotes on screen${num('emote_max', e.maxOnScreen, 1, 200)}</label>
<label>Size (px)${num('emote_size', e.size, 16, 256)}</label>
<label>Duration (seconds)${num('emote_duration', e.durationSec, 2, 60)}</label>
<label>Style${sel('emote_style', e.style, [['float', 'Float up'], ['bounce', 'Bounce around']])}</label>
</div>
<button type="submit">Save overlay settings</button></form>
<p class="muted">Which Kick events (follows, subs, gifted subs, KICKs) pop up as alerts is set on the <a href="/alerts#types">Alerts</a> tab.</p></section>`;
  return chatLayout({ title: 'Chat & TTS', user, csrf, body, flash, scripts: ['dashboard.js'] });
}

function chatPanelPage({ user, csrf, base, token, tts }) {
  const body = `<section class="card"><h1>Live chat</h1>
<div id="chat-status" class="grid cards4"></div>
<p class="muted">Viewers: <b id="viewers-total">0</b> <span id="viewers-detail"></span></p>
</section>
${ttsControls(tts)}
<section class="card"><h2>Test message</h2>
<form id="test-msg" class="row"><input name="text" maxlength="300" value="!tts hello from the dashboard test" aria-label="Test message"><button type="submit" class="secondary">Send test chat message</button></form>
<small class="muted">The test message goes through the same filters, rate limits and queue as real chat (platform "test"). TTS plays in a connected chat overlay (<a href="${esc(base)}/chat/${esc(token)}" target="_blank" rel="noopener noreferrer">open it in a tab</a> to hear it here).</small>
</section>
<section class="card"><h2>Messages</h2><div id="chat-log" class="chat-log" aria-live="polite"></div></section>`;
  return chatLayout({ title: 'Chat', user, csrf, body, scripts: ['dashboard.js', 'chat-common.js', 'chat-dashboard.js', 'tts-controls.js'] });
}

function linksPage({ user, csrf, links, q, total, flash }) {
  const body = `<section class="card"><h1>Links <small class="muted">${total} caught &middot; newest ${links.length}${q ? ` matching &ldquo;${esc(q)}&rdquo;` : ''}</small></h1>
<p class="muted">Every http/https link posted in chat (any platform) or in a tip message. Links are never opened automatically &mdash; check the domain before you open one. The newest 500 are kept.</p>
<form method="get" action="/dashboard/links" class="row" role="search"><input type="search" name="q" value="${esc(q)}" maxlength="100" placeholder="Search URL, domain, sender or platform" aria-label="Search links"><button type="submit" class="secondary">Search</button>${q ? ' <a href="/dashboard/links">Show all</a>' : ''}</form>
${links.length ? `<ul class="links" id="links-list" data-live="${q ? 0 : 1}">${links.map((l) => linkRow(l, csrf, q)).join('')}</ul>` : `<p class="muted" id="links-empty">${q ? 'No links match.' : 'No links yet.'}</p><ul class="links" id="links-list" data-live="${q ? 0 : 1}"></ul>`}
${total ? `<form method="post" action="/settings/links/clear" data-confirm="Remove all ${total} caught links?"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button type="submit" class="danger">Clear all links</button></form>` : ''}
</section>`;
  return chatLayout({ title: 'Links', user, csrf, body, flash, scripts: ['dashboard.js', 'links.js'] });
}

module.exports = { overlayHtml, chatSettingsPage, kickAccountHtml, chatPanelPage, linksPage, chatLayout, OVERLAY_CSP, PAGE_CSP };
