'use strict';
// HTML for the chat pages. Same rules as src/views.js: everything interpolated goes through esc(), no inline
// scripts or styles (strict CSP).
const { esc, layout, ttsControls, linkRow } = require('../views');

// Cache-bust overlay assets per deploy so OBS (CEF caches hard) never pairs new markup with stale CSS.
const ASSET_V = (process.env.RAILWAY_DEPLOYMENT_ID || String(Date.now())).slice(0, 12).replace(/[^A-Za-z0-9-]/g, '');
const OVERLAY_CSP = "default-src 'self'; img-src 'self' data: https://files.kick.com; media-src 'self'; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const PAGE_CSP = "default-src 'self'; img-src 'self' data: https://files.kick.com; media-src 'self'; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self' https://id.kick.com; frame-ancestors 'none'";

function overlayHtml(kind, vw) {
  const scripts = { chat: 'chat-overlay.js', viewers: 'chat-viewers.js', emotes: 'chat-emotes.js' };
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(kind)} overlay</title>
<link rel="stylesheet" href="/static/chat-overlay.css?v=${ASSET_V}">${kind === 'viewers' ? '<link rel="stylesheet" href="/static/viewer-widget.css?v=${ASSET_V}">' : ''}</head>
<body class="ov-${esc(kind)}"${vw ? ` data-vw="${esc(JSON.stringify(vw))}"` : ''}><div id="root"></div><div id="debug"></div>
<script src="/static/chat-common.js?v=${ASSET_V}"></script><script src="/static/${scripts[kind]}?v=${ASSET_V}"></script></body></html>`;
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
    : local && k.account
      ? `<p>Connected as <b>${esc(k.account.username)}</b> ${pill('connected', 'connected')}</p><p><button type="button" class="btn secondary small refresh-conn" data-refresh-connection="kick">Refresh connection</button> <span class="fine" data-connection-status="kick"></span></p>`
      : local
      ? `<a class="btn connect-link" href="/auth/desktop/begin?platform=kick" data-desktop-connect="kick">Connect Kick</a>
<button type="button" class="secondary small" data-desktop-connect="kick" data-desktop-browser="1">Open Kick in the browser</button>
<p class="muted small">Opens inside this app. If Kick blocks that window, use Open Kick in the browser. This computer does not need a Kick app key. Events come back through the website relay.</p>`
      : !kickApp.enabled
      ? `<div class="notice warn" id="kick-not-configured" role="note"><b>Kick isn't set up on this server yet.</b>
<p>Linking a Kick account needs a Kick developer app registered by whoever runs this server. Until then there is nothing to connect, so the button stays off.</p></div>
<button type="button" disabled aria-describedby="kick-not-configured">Connect Kick</button>
<details class="help"><summary>For the server admin</summary><p class="muted">Register an app at <a href="https://kick.com/settings/developer" target="_blank" rel="noopener noreferrer">kick.com/settings/developer</a> with the redirect URL <code>${esc((base || '') + '/auth/kick/callback')}</code> and the webhook URL <code>${esc((base || '') + '/webhook/kick')}</code>, then set <code>KICK_CLIENT_ID</code> and <code>KICK_CLIENT_SECRET</code> on the server and restart it (README &rarr; "Kick").</p></details>`
      : k.account
        ? `<p>Connected as <b>${esc(k.account.username)}</b> (broadcaster id ${esc(k.account.broadcasterUserId)}) ${pill(k.state)}</p>
<p class="muted">Scopes: <code>${esc(k.account.scopes || '-')}</code>${k.lastError ? `<br>Last error: ${esc(k.lastError)}` : ''}${k.subscriptions && k.subscriptions.errors.length ? `<br>Subscription errors: ${esc(k.subscriptions.errors.join('; '))}` : ''}</p>
<form method="post" action="/settings/kick/disconnect" data-confirm="Disconnect Kick? Event subscriptions are removed and the token revoked.">${hidden}<button type="submit" class="danger">Disconnect Kick</button></form>`
        : `<form method="get" action="/settings/kick/connect">
<p class="muted">Always requested: <code>user:read</code> (your channel id) and <code>events:subscribe</code> (chat, follows, subs, KICKs, live status).</p>
${chk('mod_delete', true, 'Allow deleting chat messages from the dashboard (<code>moderation:chat_message:manage</code>)')}
${chk('mod_ban', true, 'Allow banning / timing out users from the dashboard (<code>moderation:ban</code>)')}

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


// ---------------------------------------------------------------- Settings -> Connected accounts
// One card per platform. Each platform is ONE entry that can be connected two ways, which merge:
//   "Channel username" (read-only public monitor, no login)   and/or   full login / API key.
// Everything lands in the same combined chat, TTS, alerts, dashboard and stats.
const n0 = (n) => Number(n || 0).toLocaleString('en-US');
const MON_TEXT = { connecting: ['warn', 'Checking…'], live: ['ok', 'Live'], offline: ['', 'Watching · offline'], blocked: ['err', 'Blocked'], not_found: ['err', 'Channel not found'], error: ['err', 'Error'], limit: ['err', 'Server limit reached'], disabled: ['soon', 'Off on this server'], pending: ['soon', 'Pending API approval'], api: ['ok', 'Via API key · offline'] };
function monPill(m) {
  const [cls, text] = MON_TEXT[m.state] || ['', String(m.state || '').replace(/_/g, ' ')];
  return `<span class="pill ${cls}" data-mstate="${esc(m.state)}">${esc(m.state === 'live' || (m.state === 'api' && m.live) ? `Live · ${n0(m.viewers)} watching` : text)}</span>`;
}
const via = (items) => `<div class="acct-via"><span class="muted">Connected via</span>${items.length ? items.map(([on, label]) => `<span class="chip${on ? ' on' : ''}">${esc(label)}</span>`).join('') : '<span class="chip">not connected yet</span>'}</div>`;
const caps = (list) => `<ul class="acct-caps">${list.map(([ok, text]) => `<li class="${ok ? 'yes' : 'no'}"><span aria-hidden="true">${ok ? '✓' : '–'}</span>${text}</li>`).join('')}</ul>`;

function monitorForm({ csrf, platform, m, placeholder, label, disabled }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="platform" value="${esc(platform)}">`;
  return `<form method="post" action="/settings/monitor" class="mon-form" autocomplete="off">${hidden}
<label for="mon-${esc(platform)}">${label}</label>
<div class="row"><input id="mon-${esc(platform)}" name="channel" maxlength="120" value="${esc(m ? m.channel : '')}" placeholder="${esc(placeholder)}" spellcheck="false" autocapitalize="off"${disabled ? ' disabled' : ''}>
<button type="submit" name="action" value="save"${disabled ? ' disabled' : ''}>${m ? 'Update' : 'Watch'}</button>${m ? '<button type="submit" class="secondary" name="action" value="remove" formnovalidate>Remove</button>' : ''}</div></form>`;
}
function monLine(m, platform) {
  if (!m) return '';
  const where = `<a href="${esc(m.url || '')}" target="_blank" rel="noopener noreferrer">${esc(m.username || m.channel)}</a>`;
  const chat = platform === 'kick' ? (m.officialChat ? ' · chat comes from your Kick login' : m.chat === 'connected' ? ' · chat connected' : m.chat && m.chat !== 'off' ? ` · chat ${esc(m.chat)}` : '') : '';
  const followers = Number.isFinite(m.followers) && m.followers !== null ? ` · ${n0(m.followers)} followers` : '';
  if (m.state === 'api') return `<p class="mon-status" data-platform="${esc(platform)}">${monPill(m)} <span>${where} · live status, viewers and chat come from your Live Stream API key (channel page not polled)</span></p>`;
  return `<p class="mon-status" data-platform="${esc(platform)}">${monPill(m)} <span>Watching ${where}${followers}${chat}</span></p>${m.lastError ? `<p class="mon-err" role="status">${esc(m.lastError)}</p>` : ''}${m.title && m.live ? `<p class="muted mon-title">“${esc(m.title)}”</p>` : ''}`;
}
function overall(parts) {
  // parts: [{ live, viewers, ok, bad }] -> the card's headline pill
  const live = parts.filter((p) => p && p.live);
  if (live.length) return `<span class="pill ok">Live · ${n0(Math.max(...live.map((p) => p.viewers || 0)))} watching</span>`;
  if (parts.some((p) => p && p.ok)) return '<span class="pill ok">Connected</span>';
  if (parts.some((p) => p && p.bad)) return '<span class="pill err">Needs attention</span>';
  return '<span class="pill">Not connected</span>';
}

function accountsHtml({ csrf, status, local, kickApp, base, relayToken, rumbleHint, rumble = {}, xAuth = null, xUid = 0, ttAuth = null }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const keyNote = local ? '<p class="notice">Connect Kick, Twitch, and YouTube through the website. This computer does not keep those app secrets. X still needs its keys on the website.</p>' : '';
  const mons = status.monitors || {}; const monOff = status.monitorEnabled === false;
  const k = status.adapters.kick; const km = mons.kick, rm = mons.rumble, xm = mons.x;
  const kickLogin = !!(k.account || k.mode === 'relay');
  const kickLoginOk = kickLogin && k.state === 'connected';
  const kickParts = kickAccountHtml({ csrf, status, local, kickApp, base, relayToken });
  const monOk = (m) => m && (m.state === 'live' || m.state === 'offline' || m.state === 'api');
  const monBad = (m) => m && ['blocked', 'not_found', 'error', 'limit'].includes(m.state);

  const kickCard = `<article class="card acct" id="kick" data-platform="kick">
<header class="acct-head"><span class="pi pi-kick"></span><h3>Kick</h3>${overall([km && { live: km.live, viewers: km.viewers, ok: monOk(km), bad: monBad(km) }, kickLogin && { live: k.live === true, viewers: k.viewers ? k.viewers.count : 0, ok: kickLoginOk, bad: !kickLoginOk && k.state !== 'connecting' }])}</header>
${via([km && [monOk(km), `Username: ${km.channel}`], kickLogin && [kickLoginOk, k.mode === 'relay' ? 'Relay' : `Kick login${k.account ? ': ' + k.account.username : ''}`]].filter(Boolean))}
${caps([[!!(km || kickLogin), 'Chat in your combined chat, TTS and link catcher'], [!!(km || kickLogin), 'Live status and viewer count'], [kickLogin, 'Follow, sub, gifted sub and KICKs alerts <small>(Kick login)</small>'], [kickLogin && k.capabilities && (k.capabilities.deleteMessage || k.capabilities.ban), 'Delete messages / ban from the dashboard <small>(Kick login)</small>']])}
<div class="acct-sec"><h4><span class="step">1</span>Channel username <small>read-only, no login</small></h4>
${monLine(km, 'kick')}
${monitorForm({ csrf, platform: 'kick', m: km, placeholder: 'yourname or kick.com/yourname', label: 'Kick username', disabled: monOff })}
<p class="muted small">Reads your public Kick chat, live status and viewers. Works next to the Kick login: when both are on, chat is taken once (from the login).</p></div>
<div class="acct-sec"><h4><span class="step">2</span>Kick login <small>follows, subs, KICKs, moderation</small></h4>${kickParts.kick}</div>
</article>`;

  const rKey = !!rumbleHint; const rs = rumble.state;
  const rKeyOk = rKey && (rs === 'live' || rs === 'not_live' || rs === 'idle');
  const rumbleCard = `<article class="card acct" id="rumble" data-platform="rumble">
<header class="acct-head"><span class="pi pi-rumble"></span><h3>Rumble</h3>${overall([rm && { live: rm.live, viewers: rm.viewers, ok: monOk(rm), bad: monBad(rm) }, rKey && { live: rs === 'live', viewers: (status.viewers.platforms.rumble || {}).count || 0, ok: rKeyOk, bad: rs === 'error' || rs === 'disabled' }])}</header>
${via([rm && [monOk(rm), `Channel: ${rm.channel.replace(/^(c|user)\//, '')}`], rKey && [rKeyOk, 'Live Stream API key']].filter(Boolean))}
${caps([[!!(rm || rKey), 'Live status and viewer count'], [rKey, 'Chat in your combined chat and TTS <small>(API key)</small>'], [rKey, 'Rants as tip alerts, followers and subs <small>(API key)</small>']])}
<div class="acct-sec"><h4><span class="step">1</span>Channel username <small>read-only, no key</small></h4>
${monLine(rm, 'rumble')}
${monitorForm({ csrf, platform: 'rumble', m: rm && { ...rm, channel: rm.channel }, placeholder: 'YourChannel or rumble.com/c/YourChannel', label: 'Rumble channel', disabled: monOff })}
<p class="notice warn small" id="rumble-chat-note"><b>Chat and Rants need your Rumble Live Stream API key.</b> By username we can only read your public channel page (live status and viewers).</p></div>
<div class="acct-sec"><h4><span class="step">2</span>Live Stream API key <small>chat, rants, followers, subs</small></h4>
<p class="muted small">Rumble has no "Log in with Rumble": your own Live Stream API URL (stored encrypted) is the direct connection.</p>
<p class="muted">Paste your Live Stream API URL, or just the key, from <a href="https://rumble.com/account/livestream-api" rel="noopener noreferrer" target="_blank">rumble.com/account/livestream-api</a> (it contains your private key). Stored encrypted and never shown again in full.</p>
<p>Stored: <span class="secret-hint" id="rumble-hint">${rumbleHint ? esc(rumbleHint) : 'nothing'}</span>${rKey && rs ? ` ${pill(rs === 'not_live' ? 'not_live' : rs, rs === 'not_live' ? 'offline' : undefined)}` : ''}</p>
${rKey ? `<p><button type="button" class="btn secondary small refresh-conn" data-refresh-connection="rumble">Refresh connection</button> <span class="fine" data-connection-status="rumble"></span></p>` : ''}
${rumble.note ? `<p class="notice ${rumble.note.kind === 'ok' ? 'ok' : rumble.note.kind === 'warn' ? 'warn' : 'err'} small rumble-note" role="${rumble.note.kind === 'err' ? 'alert' : 'status'}">${esc(rumble.note.text)}</p>` : rumble.lastError ? `<p class="mon-err">${esc(rumble.lastError)}</p>` : ''}
<form method="post" action="/settings/rumble" autocomplete="off">${hidden}
<label>Live Stream API URL or key<input type="password" name="url" maxlength="1000" required placeholder="https://rumble.com/-livestream-api/get-data?key=... or just the key" autocomplete="off" spellcheck="false"></label>
<div class="row-btns"><button type="submit" name="action" value="save">Save &amp; test key</button>${rKey ? '<button type="submit" class="danger" name="action" value="remove" formnovalidate>Remove</button>' : ''}</div></form></div>
</article>`;

  const xFallback = `<details class="acct-sec"><summary>Fallback: X username only <small>${xm ? '@' + esc(xm.channel) : 'not needed if you connect'}</small></summary>
${monitorForm({ csrf, platform: 'x', m: xm, placeholder: '@yourname', label: 'X username' })}
<p class="muted small">Only used to link your X profile when X isn't connected. Live chat needs Connect X.</p></details>`;
  const xCard = xAuth ? xAuth.card(xUid, csrf, esc, { fallback: xFallback }) : `<article class="card acct" id="x" data-platform="x"><header class="acct-head"><span class="pi pi-x"></span><h3>X</h3></header>${xFallback}</article>`;

  const asCard = `<article class="card acct" id="antislave" data-platform="antislave">
<header class="acct-head"><span class="pi pi-antislave"></span><h3>AntiSlave</h3><span class="pill soon">Not available</span></header>
${caps([[false, 'Not available by username yet: AntiSlave has no public API (no chat, tips or viewer counts)']])}
<p class="muted small">Use AntiSlave's built-in overlay, and add your AntiSlave link (with a manual LIVE badge) to your tip page under <a href="/settings/profile">Profile</a>.</p>
</article>`;

  const ad = ((status || {}).adapters || {});
  const stPill = (k) => pill(ad[k] ? ad[k].state : 'not_configured');
  const twA = status && status.twitchAccount;
  const twH = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const twCard = `<article class="card acct" id="twitch" data-platform="twitch">
<header class="acct-head"><span class="pi pi-twitch"></span><h3>Twitch</h3>${twA ? pill('connected', 'connected') : stPill('twitch')}</header>
${caps([[!!(ad.twitch && ad.twitch.channel), 'Chat, cheers, subs and raids in the combined chat'], [!!twA, 'Follow, sub, gift sub, bits and raid alerts + live status and viewer count <small>(Connect Twitch)</small>']])}
${twitchHealth(twA, status)}
<div class="acct-sec"><h4><span class="step">1</span>Log in with Twitch <small>alerts + viewers</small></h4>
${twA ? `<p class="mon-status">${pill('connected', 'connected')} <span>@${esc(twA.login)}${twA.events && twA.events.events.length ? ` &middot; ${esc(twA.events.events.length)} event types` : ''}</span></p><p><button type="button" class="btn secondary small refresh-conn" data-refresh-connection="twitch">Refresh connection</button> <span class="fine" data-connection-status="twitch"></span></p><form method="post" action="/settings/twitch/disconnect" class="inline">${twH}<button type="submit" class="secondary small">Disconnect Twitch</button></form>`
    : local ? `<a class="btn connect-link" href="/auth/desktop/begin?platform=twitch" data-desktop-connect="twitch">Connect Twitch</a> <button type="button" class="secondary small" data-desktop-connect="twitch" data-desktop-browser="1">Open Twitch in the browser</button><p class="muted small">Opens inside this app. If Twitch blocks that window, use Open Twitch in the browser. This computer does not need a Twitch app key.</p>` : status && status.twitchOAuth ? `<a class="btn connect-link" href="/settings/twitch/connect" rel="nofollow">Log in with Twitch</a>` : '<button type="button" disabled>Connect Twitch (not set up on this server yet)</button>'}</div>
<details class="adv"><summary>Advanced: use my own API keys</summary>
<form method="post" action="/settings/twitch-keys">${twH}<label>Your Twitch app Client ID<input name="client_id" autocomplete="off" maxlength="40"></label><label>User access token for that app <small>(scopes: moderator:read:followers channel:read:subscriptions bits:read; raids need none)</small><input name="token" type="password" autocomplete="off" maxlength="60"></label>
<button type="submit" class="small">Save keys</button>${twA && twA.mode === 'manual' ? ' <button type="submit" name="action" value="remove" class="danger small">Remove</button>' : ''}</form>
<p class="muted small">Stored encrypted. Create an app at dev.twitch.tv/console. Tokens expire; paste a new one when alerts stop.</p></details>
<div class="acct-sec"><h4><span class="step">2</span>Username mode <small>read-only, no login</small></h4>
<p class="muted small">Without connecting, chat is still read from your Twitch link (<code>https://twitch.tv/yourname</code>) under <a href="/settings/profile">Profile</a>.${ad.twitch && ad.twitch.channel ? ` Reading <b>#${esc(ad.twitch.channel)}</b>.` : ''}</p></div></article>`;
  const ytm = ad.youtube && ad.youtube.authMode;
  const yta = ad.youtube || {};
  const ytNotes = [
    ytm === 'oauth' && status && !status.ytCanWrite ? `<p class="notice warn small" role="status">Reconnect YouTube to allow editing your title/category and moderating chat. <a href="/settings/youtube/connect" rel="nofollow">Reconnect YouTube</a></p>` : '',
    yta.quotaExceeded ? `<p class="notice warn small" role="status">YouTube API daily quota used up. Chat and Super Chats resume after midnight Pacific.</p>` : ytm && yta.lastError ? `<p class="mon-err">${esc(yta.lastError)}</p>` : '',
    ytm && yta.state === 'connected' ? `<p class="muted small">${yta.live ? `${pill('connected', 'live')} Reading live chat${yta.nextPollMs ? ` &middot; next check in ${Math.max(1, Math.round(yta.nextPollMs / 1000))} s` : ''}` : 'Waiting for you to go live. Checking every couple of minutes; chat appears within ~2 min of going live.'}</p>` : '',
  ].join('');
  const ytHidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const ytCard = `<article class="card acct" id="youtube" data-platform="youtube">
<header class="acct-head"><span class="pi pi-youtube"></span><h3>YouTube</h3>${stPill('youtube')}</header>
${caps([[!!ytm, 'Live chat, Super Chats, Super Stickers, new members, member milestones and gifted memberships + viewer count'], [ytm === 'oauth', 'New subscriber alerts <small>(public subscriptions only, Log in with YouTube)</small>']])}
${ytNotes}
<p class="muted small">Using: <b>${ytm === 'oauth' ? 'your connected YouTube account' : ytm === 'user_key' ? 'your own API key' : ytm === 'server_key' ? 'the server key (shared quota)' : 'nothing yet'}</b></p>
<div class="acct-sec"><h4><span class="step">1</span>Log in with YouTube <small>recommended</small></h4>
${ytm === 'oauth' ? `<p><button type="button" class="btn secondary small refresh-conn" data-refresh-connection="youtube">Refresh connection</button> <span class="fine" data-connection-status="youtube"></span></p><form method="post" action="/settings/youtube/disconnect" class="inline">${ytHidden}<button type="submit" class="secondary small">Disconnect YouTube</button></form>`
    : local ? `<a class="btn connect-link" href="/auth/desktop/begin?platform=youtube" data-desktop-connect="youtube">Connect YouTube</a> <button type="button" class="secondary small" data-desktop-connect="youtube" data-desktop-browser="1">Open YouTube in the browser</button><p class="muted small">Opens inside this app. If Google blocks that window, use Open YouTube in the browser. This computer does not need a Google app key.</p>` : status && status.ytOAuth ? `<a class="btn connect-link" href="/settings/youtube/connect" rel="nofollow">Log in with YouTube</a><p class="muted small">Reads your live chat and finds your live stream automatically. Also allows editing your broadcast's title and category from the dashboard's Stream info panel.</p>`
    : '<button type="button" disabled>Connect YouTube (not set up on this server yet)</button>'}</div>
<details class="adv"${ytm === 'user_key' ? ' open' : ''}><summary>Advanced: use my own API key</summary><div class="acct-sec">
<form method="post" action="/settings/youtube-key">${ytHidden}<label>YouTube Data API v3 key<input name="key" autocomplete="off" maxlength="60" placeholder="AIza..."></label><button type="submit" class="small">Save key</button>${ytm === 'user_key' ? ' <button type="submit" name="action" value="remove" class="danger small">Remove</button>' : ''}</form>
<p class="muted small">Needs your channel link (<code>https://youtube.com/@yourname</code>) under <a href="/settings/profile">Profile</a>. Google Cloud &rarr; enable "YouTube Data API v3" &rarr; Credentials &rarr; API key.</p></div></details></article>`;
  const ttCard = ttAuth ? ttAuth.card(xUid, csrf, esc) : `<article class="card acct" id="tiktok" data-platform="tiktok">
<header class="acct-head"><span class="pi pi-tiktok"></span><h3>TikTok</h3><span class="pill soon">Link only</span></header>
${caps([[false, 'TikTok LIVE has no official chat API']])}
<p class="muted small">Add your TikTok link under <a href="/settings/profile">Profile</a> to show it on your tip page.</p></article>`;
  return { cards: `${keyNote}<div class="accounts-grid">${asCard}${kickCard}${rumbleCard}${ttCard}${twCard}${xCard}${ytCard}</div>`, relay: kickParts.relay };
}

// Twitch card: which alert feeds are live, and a reconnect prompt when the stored grant predates new scopes
function twitchHealth(twA, status) {
  if (!twA) return '';
  const ev = twA.events || {}; const miss = twA.missingScopes || [];
  const out = [];
  if (twA.mode === 'oauth' && (miss.length || ev.needsReconnect)) out.push(`<p class="notice warn small" role="status">Twitch needs new permissions${miss.length ? ` (<code>${esc(miss.join(' '))}</code>)` : ''}. <a href="/settings/twitch/connect" rel="nofollow">Reconnect Twitch</a></p>`);
  const un = (ev.missing || []).filter((x) => x.why === 'unavailable').map((x) => x.label);
  if (un.length) out.push(`<p class="muted small">Not available on this channel: ${esc(un.join(', '))} <small>(subs and bits need Affiliate or Partner)</small></p>`);
  if (ev.lastError && ev.state !== 'connected') out.push(`<p class="mon-err">${esc(ev.lastError)}</p>`);
  return out.join('');
}

// Settings -> Chat & TTS -> "Viewer count widget": separate-logos toggle + layout, with a static preview (sample counts).
const VW_SAMPLE = [['antislave', 12], ['kick', 342], ['rumble', 87], ['tiktok', 1204], ['twitch', 561], ['x', 45], ['youtube', 930]];
const VW_NAMES = { antislave: 'AntiSlave', kick: 'Kick', rumble: 'Rumble', tiktok: 'TikTok', twitch: 'Twitch', x: 'X', youtube: 'YouTube' };
const VW_BRANDS = ['kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube'];   // Simple Icons (CC0) as public/static/brand-*.svg
const { LOGO_VARIANTS } = require('./settings');
function logoFile(w, p) { const opts = LOGO_VARIANTS[p]; if (!opts) return p; const id = (w.logos || {})[p]; const hit = opts.find(([i]) => i === id) || opts[0]; return hit[2]; }
function viewerWidgetPreview(w) {
  const n = (x) => Number(x).toLocaleString('en-US'); const total = VW_SAMPLE.reduce((a, [, c]) => a + c, 0);
  const body = w.separate
    ? VW_SAMPLE.map(([p, c]) => `<span class="vw-item">${VW_BRANDS.includes(p) ? `<img class="vw-brand" src="/static/brand-${esc(logoFile(w, p))}.svg" alt="${esc(VW_NAMES[p])}" title="${esc(VW_NAMES[p])}">` : `<span class="pi pi-${p}" title="${esc(VW_NAMES[p])}"></span>`}<span class="vw-num">${n(c)}</span></span>`).join('') + (w.showTotal ? `<span class="vw-item vw-total"><span class="vw-num">${n(total)}</span><span class="vw-label">total</span></span>` : '')
    : `<span class="vw-item vw-combined"><img class="vw-logo" src="/static/icon-192.png" alt="Off-Brand Stream Tools"><span class="vw-num">${n(total)}</span><span class="vw-label">watching</span></span>`;
  return `<div class="vw-preview" aria-label="Preview with sample counts"><div class="vw vw-${w.layout === 'vertical' ? 'vertical' : 'horizontal'}" data-separate="${w.separate ? 1 : 0}">${body}</div></div>`;
}
function viewerWidgetCard({ hidden, w, base, token }) {
  const u = `${base}/widget/viewers/${token}`;
  return `<section class="card" id="viewer-widget"><div class="card-head"><h2>Viewer count widget</h2><span class="muted small">The &ldquo;Viewer count&rdquo; box in the layout above</span></div>
<form method="post" action="/settings/chat">${hidden}<input type="hidden" name="section" value="viewers">
<div class="vw-toggles">
<label class="check switch vw-big"><input type="checkbox" name="separate" value="1" role="switch"${w.separate ? ' checked' : ''}><span><b>Separate platform logos</b><br><span class="muted small">Off: one combined total next to the Off-Brand logo. On: each platform's logo with its own viewers.</span></span></label>
<label class="check switch vw-big"><input type="checkbox" name="vertical" value="1" role="switch"${w.layout === 'vertical' ? ' checked' : ''}><span><b>Vertical layout</b><br><span class="muted small">Off: horizontal row. On: stacked vertically.</span></span></label>
</div><input type="hidden" name="layout_toggle" value="1">
${chk('show_total', w.showTotal, 'Separate mode: also show a small total')}
${Object.entries(LOGO_VARIANTS).map(([p, opts]) => `<fieldset class="vw-logo-pick"><legend>${esc(VW_NAMES[p])} logo</legend>${opts.map(([id, label, file]) => `<label class="vw-choice"><input type="radio" name="logo_${esc(p)}" value="${esc(id)}"${logoFile(w, p) === file ? ' checked' : ''}><img class="vw-brand" src="/static/brand-${esc(file)}.svg" alt="">${esc(label)}</label>`).join('')}</fieldset>`).join('')}
<button type="submit">Save viewer widget</button></form>
<h3>Preview <span class="muted small">(sample counts; the live widget lists only connected, live platforms A&ndash;Z)</span></h3>
${viewerWidgetPreview(w)}
<h4>OBS browser source</h4>${copyRow('vw-url', u, 'Viewer count URL')}<small class="muted">The switches above control this source; it updates live, no OBS refresh. The all-in-one overlay uses the same settings.</small>
</section>`;
}

// Alerts page widget panels (chat box, emote wall): same forms/fields as before, separate sections so each saves alone.
function chatOverlayPanel({ hidden, o, base, token }) {
  return `<form method="post" action="/settings/chat">${hidden}<input type="hidden" name="section" value="chat_overlay">
<div class="grid"><label>Max lines${num('max_lines', o.maxLines, 1, 100)}</label><label>Font size (px)${num('font_size', o.fontSize, 8, 96)}</label><label>Fade out after (seconds)${num('fade_after_sec', o.fadeAfterSec, 1, 3600)}</label></div>
${chk('fade', o.fade, 'Fade out old messages')}${chk('show_badges', o.showBadges, 'Show badges')}${chk('show_icons', o.showIcons, 'Show platform icons')}${chk('hide_commands', o.hideCommands, 'Hide "!command" messages')}
<button type="submit">Save chat box</button></form>
<h4>Separate OBS source <span class="muted small">(optional; the one overlay already includes the chat box)</span></h4>
${copyRow('chat-url', `${base}/chat/${token}`, 'Chat overlay URL')}<small class="muted">Transparent; also plays chat TTS unless <code>?tts=0</code>. Options: <code>?lines=10&amp;font=24&amp;fade=0&amp;fadeAfter=20&amp;badges=0&amp;icons=0&amp;platforms=kick,rumble</code></small>`;
}
function emoteWallPanel({ hidden, e, base, token }) {
  return `<form method="post" action="/settings/chat">${hidden}<input type="hidden" name="section" value="emote_wall">
<div class="grid"><label>Max emotes on screen${num('emote_max', e.maxOnScreen, 1, 200)}</label><label>Size (px)${num('emote_size', e.size, 16, 256)}</label><label>Duration (seconds)${num('emote_duration', e.durationSec, 2, 60)}</label>
<label>Style${sel('emote_style', e.style, [['float', 'Float up'], ['bounce', 'Bounce around']])}</label></div>
<button type="submit">Save emote wall</button></form>
<h4>Separate OBS source <span class="muted small">(optional)</span></h4>${copyRow('emotes-url', `${base}/widget/emotes/${token}`, 'Emote wall URL')}`;
}

function chatSettingsPage({ user, csrf, s, base, token, status, flash, error }) {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const t = s.tts; const o = s.overlay; const e = s.emoteWall;
  const engineList = status.engines.map((x) => `<li><b>${esc(x.label)}</b>: ${x.available ? pill('connected', 'available') : pill('unavailable', 'not available')} <span class="muted inline">${esc(x.note || '')}</span></li>`).join('');
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<section class="card"><h1>Chat &amp; TTS</h1>
<p class="muted">Overlay and OBS widget settings (chat box, viewer count, emote wall, their OBS URLs) are on <a href="/alerts#widgets">Alerts &rarr; Widget settings</a>, next to the overlay layout.</p>
</section>

<section class="card" id="viewer-widget-moved"><h2>Viewer count widget</h2><p class="muted">Viewer count options (separate logos, vertical layout, YouTube logo) moved to <a href="/alerts#viewer-widget">Alerts &rarr; Viewer count widget</a>, next to the overlay layout.</p></section>

<section class="card" id="platforms"><h2>Platforms</h2>
<p class="muted">Rumble, Kick, X and AntiSlave accounts are linked under <a href="/settings#accounts">Settings &rarr; Connected accounts</a>.
Status: ${require('../platforms').ORDER.map((p) => `${esc({ rumble: 'Rumble', kick: 'Kick', twitch: 'Twitch', youtube: 'YouTube', tiktok: 'TikTok', x: 'X', antislave: 'AntiSlave' }[p])} ${pill(status.adapters[p] ? status.adapters[p].state : 'not_configured')}`).join(' &middot; ')}</p></section>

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

<section class="card" id="chat-overlay-moved"><h2>Chat overlay &amp; emote wall</h2><p class="muted">Moved to <a href="/alerts#w-chat">Alerts &rarr; Chat box</a> and <a href="/alerts#w-emotes">Alerts &rarr; Emote wall</a>.</p></section>`;
  return chatLayout({ title: 'Chat & TTS', user, csrf, body, flash, styles: ['viewer-widget.css'], scripts: ['dashboard.js'] });
}

const densityToggle = (d) => `<div class="density" role="group" aria-label="Chat density"><button type="button" data-density="cozy" aria-pressed="${d !== 'compact'}">Cozy</button><button type="button" data-density="compact" aria-pressed="${d === 'compact'}">Compact</button></div>`;
function chatPanelPage({ user, csrf, base, token, tts, chatPlatforms = [], xState = '', density = 'cozy' }) {
  const body = `<div class="chat-page">
<section class="card chat-main"><div class="chat-main-head"><h1>Live chat</h1><span class="muted small">Viewers <b id="viewers-total">0</b> <span id="viewers-detail"></span></span>${densityToggle(density)}<button type="button" class="ghost small side-toggle" data-side-toggle aria-expanded="true" aria-controls="chat-side">Hide panel</button></div>
<div class="mc-bar" id="mc-bar"></div><div id="chat-log" class="chat-log mc-log density-${density === 'compact' ? 'compact' : 'cozy'}" aria-live="polite" data-platforms="${esc(chatPlatforms.join(','))}" data-x-state="${esc(xState)}" data-mc-user="${esc(user.id)}"></div>
<small class="muted chat-foot">Filters and timestamps only change this view; TTS, alerts and stats still get every message.</small></section>
<aside class="chat-side" id="chat-side">
<details class="card fold" open><summary><h2>Platforms</h2></summary><div id="chat-status" class="grid cards-auto"></div></details>
${ttsControls(tts).replace('<h2>Chat TTS</h2>', '').replace('<section class="card', '<details class="card fold" open><summary><h2>Chat TTS</h2></summary><section class="fold-body').replace(/<\/section>\s*$/, '</section></details>')}
<details class="card fold"><summary><h2>Test message</h2></summary>
<form id="test-msg" class="row"><input name="text" maxlength="300" value="!tts hello from the dashboard test" aria-label="Test message"><button type="submit" class="secondary">Send test</button></form>
<small class="muted">Goes through the same filters, rate limits and queue as real chat (platform "test"). TTS plays in a connected chat overlay (<a href="${esc(base)}/chat/${esc(token)}" target="_blank" rel="noopener noreferrer">open it in a tab</a> to hear it here).</small>
</details></aside></div>`;
  return chatLayout({ title: 'Chat', user, csrf, body, wide: true, scripts: ['dashboard.js', 'chat-common.js', 'chip-rail.js', 'multichat.js', 'chat-dashboard.js', 'tts-controls.js', 'tts-kill.js', 'cozy.js'] });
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

module.exports = { viewerWidgetPreview, viewerWidgetCard, chatOverlayPanel, emoteWallPanel, overlayHtml, chatSettingsPage, kickAccountHtml, accountsHtml, chatPanelPage, linksPage, chatLayout, OVERLAY_CSP, PAGE_CSP };
