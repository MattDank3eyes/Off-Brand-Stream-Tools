'use strict';
// Views for the public tip/profile page, Profile + Alerts settings and the statistics page.
// Everything interpolated goes through esc(); no inline scripts or style attributes (strict CSP).
const { esc, layout } = require('./views');
const { PLATFORMS, CURRENCIES, GIPHY_RATINGS } = require('./validate');
const { KINDS } = require('./media');

const money = (a, c) => `${Number(a).toFixed(2)} ${esc(c)}`;
const ago = (ts, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const checked = (v) => (v ? ' checked' : '');
const hidden = (csrf) => `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
const initials = (s) => esc(String(s || '?').trim().slice(0, 1).toUpperCase() || '?');

function giphyPicker({ key, rating, target, initial = '', label = 'Add a GIF' }) {
  return `<div class="giphy-picker" data-giphy-picker data-key="${esc(key)}" data-rating="${esc(rating)}" data-target="${esc(target)}" data-initial="${esc(initial)}" data-label="${esc(label)}"></div>`;
}

// ---------------- profile settings: counts + live player ----------------
function audienceSettings(a) {
  const on = (k, m) => !!(a[k] && a[k][m]);
  return `<h3>Follower &amp; sub counts</h3>
<label class="check"><input type="checkbox" name="audience_enabled" value="1"${checked(a.enabled)}>Show counts on my tip page</label>
<div class="grid">
<fieldset><legend>Rumble</legend><label class="check"><input type="checkbox" name="audience_rumble_followers" value="1"${checked(on('rumble', 'followers'))}>Followers</label><label class="check"><input type="checkbox" name="audience_rumble_subs" value="1"${checked(on('rumble', 'subs'))}>Subscribers</label></fieldset>
<fieldset><legend>Kick</legend><label class="check"><input type="checkbox" name="audience_kick_subs" value="1"${checked(on('kick', 'subs'))}>Subscribers</label></fieldset>
</div>
<small class="muted">Numbers come from your Rumble Live Stream API connection and your connected Kick channel (reconnect Kick once if subscriber counts do not appear). They refresh at most every 10 minutes. A count is only shown when the platform provides it.</small>`;
}
function embedSettings(e) {
  return `<h3>Live player</h3>
<label class="check"><input type="checkbox" name="embed_enabled" value="1"${checked(e.enabled)}>Show a live stream player on my tip page</label>
<div class="grid">
<label>Player<select name="embed_platform"><option value="auto"${e.platform !== 'kick' && e.platform !== 'rumble' ? ' selected' : ''}>Automatic: whichever platform is live (recommended)</option><option value="kick"${e.platform === 'kick' ? ' selected' : ''}>Prefer Kick</option><option value="rumble"${e.platform === 'rumble' ? ' selected' : ''}>Prefer Rumble</option></select><small class="muted">Kick plays from your Kick link, linked Kick login or Kick username in Settings &rarr; Connected accounts. Rumble plays from the embed URL below, or automatically from your Rumble channel username while you are live.</small></label>
<label>Show it<select name="embed_show"><option value="live"${e.show !== 'always' ? ' selected' : ''}>Only while I am live</option><option value="always"${e.show === 'always' ? ' selected' : ''}>Always</option></select></label>
</div>
<label>Rumble embed URL<input name="embed_rumble_url" maxlength="1000" value="${esc(e.rumbleUrl || '')}" placeholder="https://rumble.com/embed/v1abcde/"><small class="muted">On Rumble, open your live stream &rarr; Embed &rarr; copy the "Embed IFRAME URL" (or paste the whole iframe code). Only rumble.com/embed/ URLs are accepted.</small></label>`;
}

// ---------------- public tip page ----------------
const compact = (n) => {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1e6) return `${(v / 1e3).toFixed(v < 1e4 ? 1 : 0).replace(/\.0$/, '')}K`;
  return `${(v / 1e6).toFixed(v < 1e7 ? 1 : 0).replace(/\.0$/, '')}M`;
};
const METRIC = { followers: ['follower', 'followers'], subs: ['sub', 'subs'] };
const PLATFORM_MARK = { rumble: 'R', kick: 'K', x: 'X', antislave: 'A' };
const plural = (m, v) => (METRIC[m] ? METRIC[m][v === 1 ? 0 : 1] : m);

function tipPage({ u, p, csrf, platforms, recent, top, pay, flash, error, values = {}, maxMessageLen, audience = null, embed = null, offline = null }) {
  const name = p.display_name || u.username;
  const presets = String(p.presets || '').split(',').filter(Boolean);
  const gifs = !!(p.gifs_enabled && p.giphy_key);
  const canTip = pay.paypal || pay.stripeCheckout;
  const anyLive = platforms.some((x) => x.live);
  const counts = (k) => {
    const a = audience && audience[k];
    if (!a) return '';
    return `<span class="counts">${Object.entries(a).map(([m, v]) => `<span class="count" title="${Number(v).toLocaleString('en-US')} ${plural(m, v)}"><b>${compact(v)}</b> ${plural(m, v)}</span>`).join('')}</span>`;
  };
  const platformList = platforms.length ? `<ul class="platforms">${platforms.map((x) =>
    `<li class="chip p-${esc(x.key)}${x.live ? ' is-live' : ''}"><a href="${esc(x.url)}" rel="noopener noreferrer me" target="_blank"><span class="mark" aria-hidden="true">${PLATFORM_MARK[x.key] || '•'}</span><span class="pname">${esc(x.label)}</span>${counts(x.key)}</a><span class="badge ${x.live ? 'live' : 'off'}">${x.live ? '<i class="dot" aria-hidden="true"></i>LIVE' : 'offline'}</span></li>`).join('')}</ul>` : '';
  const socials = p.socials.length ? `<ul class="socials">${p.socials.map((s) => `<li><a href="${esc(s.url)}" rel="noopener noreferrer me" target="_blank">${esc(s.label)}</a></li>`).join('')}</ul>` : '';
  const player = embed ? `<section class="card player reveal" aria-label="${esc(embed.label)} live stream">
<div class="player-head"><span class="badge ${embed.live ? 'live' : 'off'}">${embed.live ? '<i class="dot" aria-hidden="true"></i>LIVE' : 'offline'}</span><span>${embed.live ? 'Live now on' : 'Watch on'} <b>${esc(embed.label)}</b></span></div>
<div class="frame"><iframe src="${esc(embed.src)}" title="${esc(name)} on ${esc(embed.label)}" loading="lazy" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox" referrerpolicy="strict-origin-when-cross-origin"></iframe></div></section>` : '';
  const offlineHtml = !embed && offline ? `<section class="card player offline reveal" aria-label="Stream offline">
<div class="off-art${p.banner_media ? ' has-banner' : ''}">${p.banner_media ? `<img src="/media/${esc(p.banner_media)}" alt="">` : '<div class="mesh"></div>'}<div class="off-body"><span class="badge off">OFFLINE</span>
<h2>${esc(name)} is offline right now</h2><p>The player shows up here automatically when the stream goes live.</p>
${offline.links.length ? `<div class="off-links">${offline.links.map((l) => `<a class="btn secondary" href="${esc(l.url)}" rel="noopener noreferrer" target="_blank">Follow on ${esc(l.label)}</a>`).join('')}</div>` : ''}</div></div></section>` : '';
  const recentHtml = recent ? `<section class="card reveal" id="recent"><h2>Recent supporters</h2>${recent.length ? `<ol class="supporters">${recent.map((t) =>
    `<li><div class="row1"><span class="who">${esc(t.donor)}</span><span class="amt">${money(t.amount, t.currency)}</span></div><span class="when">${esc(ago(t.ts))}</span>${p.show_messages && t.message ? `<div class="msg">${esc(t.message)}</div>` : ''}</li>`).join('')}</ol>` : '<p class="muted">Be the first!</p>'}</section>` : '';
  const topHtml = top ? `<section class="card reveal" id="top"><h2>Top supporters</h2>${top.length ? `<ol class="supporters top">${top.map((t, i) =>
    `<li class="rank-${i + 1}"><div class="row1"><span class="who">${esc(t.donor)}</span><span class="amt">${money(t.total, t.currency)}</span></div></li>`).join('')}</ol>` : '<p class="muted">No supporters yet.</p>'}</section>` : '';
  const form = canTip ? `<form method="post" action="/tip/${esc(u.username)}/checkout" id="tip-form" autocomplete="off">${hidden(csrf)}
<div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
<label>Amount (${esc(p.currency)})<input name="amount" id="amount" inputmode="decimal" required pattern="\\d{1,5}([.,]\\d{1,2})?" value="${esc(values.amount || presets[1] || presets[0] || '')}" aria-describedby="amount-help"></label>
${presets.length ? `<div class="presets" role="group" aria-label="Amount presets">${presets.map((a) => `<button type="button" class="preset" data-amount="${esc(a)}">${esc(a)}</button>`).join('')}</div>` : ''}
<small id="amount-help" class="muted">${money(p.min_amount, p.currency)} to ${money(p.max_amount, p.currency)}</small>
<label>Your name (shown on stream)<input name="donor" maxlength="40" value="${esc(values.donor || '')}" placeholder="Anonymous"></label>
<label>Message<textarea name="message" id="message" maxlength="${maxMessageLen}" rows="3" placeholder="Say something nice">${esc(values.message || '')}</textarea><small class="muted"><span id="msg-count">0</span>/${maxMessageLen}</small></label>
${gifs ? `<input type="hidden" name="gif_id" id="gif-id" value="">${giphyPicker({ key: p.giphy_key, rating: p.giphy_rating, target: 'gif-id' })}` : ''}
<div class="paybuttons">${pay.paypal ? '<button type="submit" name="provider" value="paypal" class="pay paypal">Tip with PayPal</button>' : ''}${pay.stripeCheckout ? '<button type="submit" name="provider" value="stripe" class="pay stripe">Tip with card</button>' : ''}</div>
<small class="muted">You are redirected to ${[pay.paypal && 'PayPal', pay.stripeCheckout && 'Stripe'].filter(Boolean).join(' / ')} to pay. Your name, message${gifs ? ' and GIF' : ''} appear on stream after the payment completes.</small>
</form>` : '';
  const link = pay.stripeLink ? `<p class="altpay"><a class="btn pay stripe" href="${esc(pay.stripeLink)}" rel="noopener noreferrer">Tip via Stripe</a><small class="muted">Secure checkout on Stripe. Add your name and message there.</small></p>` : '';
  const none = !canTip && !pay.stripeLink ? '<p class="muted">Tipping is not set up yet.</p>' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="same-origin"><meta name="theme-color" content="#0b0d12"><title>Tip ${esc(name)}</title>
<link rel="stylesheet" href="/static/tip.css"><link rel="stylesheet" href="/tip/${esc(u.username)}/theme.css"></head>
<body class="tip-page">
<div class="hero${p.banner_media ? '' : ' empty'}" aria-hidden="true">${p.banner_media ? `<img src="/media/${esc(p.banner_media)}" alt="">` : '<div class="mesh"></div>'}<div class="fade"></div></div>
<main class="profile">
<header class="card head reveal">
<div class="avatar-wrap${anyLive ? ' is-live' : ''}"><div class="avatar">${p.avatar_media ? `<img src="/media/${esc(p.avatar_media)}" alt="${esc(name)}">` : `<span>${initials(name)}</span>`}</div>${anyLive ? '<span class="live-tag">LIVE</span>' : ''}</div>
<div class="ident"><h1>${esc(name)}</h1><div class="handle">@${esc(u.username)}</div>
${p.bio ? `<p class="bio">${esc(p.bio)}</p>` : ''}</div>
${platformList || socials ? `<div class="links">${platformList}${socials}</div>` : ''}
</header>
${flash ? `<div class="flash ${esc(flash.kind || 'ok')}" role="status">${esc(flash.text)}</div>` : ''}
${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<div class="layout">
<div class="main-col">${player}${offlineHtml}
<section class="card tipbox reveal" id="tip"><h2>Send a tip</h2>${form}${link}${none}</section></div>
<aside class="side-col">${recentHtml}${topHtml}</aside>
</div>
<footer class="muted">Tips go straight to ${esc(name)}'s own PayPal / Stripe account.</footer>
</main>
${gifs && canTip ? '<script src="/static/giphy-picker.js" defer></script>' : ''}<script src="/static/tip.js" defer></script>
</body></html>`;
}

function tipResultPage({ u, p, title, text, kind = 'ok' }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="/static/tip.css"><link rel="stylesheet" href="/tip/${esc(u.username)}/theme.css"></head>
<body class="tip-page"><main class="profile narrow"><section class="panel"><h1>${esc(title)}</h1><div class="flash ${esc(kind)}">${esc(text)}</div>
<p><a href="/tip/${esc(u.username)}">Back to ${esc(p.display_name || u.username)}</a></p></section></main></body></html>`;
}

// ---------------- settings: profile, tip page, payments ----------------
function profileSettingsPage({ user, csrf, p, tipUrl, paypalWebhookUrl, paypalHint, stripeKeyHint, stripeWebhookConfigured, error, errorAt, flash, payReady = true }) {
  const h = hidden(csrf);
  const plat = Object.entries(PLATFORMS).map(([k, x]) => `<div class="grid2">
<label>${esc(x.label)} URL<input name="link_${k}" maxlength="300" value="${esc(p.links[k] || '')}" placeholder="https://${x.hosts ? esc(x.hosts[0]) : ''}/..."></label>
<label class="check"><input type="checkbox" name="live_${k}" value="1"${checked(p.live_manual[k])}>Show "LIVE" now${k === 'rumble' ? ' (also automatic when your Rumble connection reports live)' : k === 'kick' ? ' (also automatic when your connected Kick channel is live)' : ''}</label></div>`).join('');
  const media = (kind) => {
    const id = p[`${kind}_media`];
    return `<div class="media-row"><div class="media-preview ${kind}">${id ? `<img src="/media/${esc(id)}" alt="">` : '<span class="muted">none</span>'}</div>
<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-upload="${kind}" aria-label="Upload ${kind}">
<small class="muted">PNG, JPEG, GIF or WEBP, max ${Math.round(KINDS[kind].max / 1024)} KB${kind === 'banner' ? ' (about 1500x500 looks best)' : ' (square)'}.</small>
${id ? `<form method="post" action="/settings/media/remove" class="inline">${h}<input type="hidden" name="which" value="${kind}"><button class="danger small" type="submit">Remove</button></form>` : ''}
<span class="upload-status muted" data-status-for="${kind}"></span></div>`;
  };
  const errBox = `<div class="flash err" role="alert" id="form-error" tabindex="-1">${esc(error)}</div>`;
  const on = !!p.tip_enabled;
  const visibility = `<div class="visibility" id="visibility">
<form method="post" action="/settings/tip-page/visibility" class="vis-form" id="vis-form">${h}
<label class="switch vis-switch"><input type="checkbox" role="switch" name="enabled" value="1" id="tip-enabled"${on ? ' checked' : ''} aria-describedby="tip-state-text"><span class="switch-label">Public tip page</span></label>
<span class="pill ${on ? 'ok' : 'warn'}" id="tip-state" aria-live="polite"><span id="tip-state-text">${on ? 'Public' : 'Off'}</span></span>
<button type="submit" class="secondary small" id="vis-save">Save</button></form>
<p class="muted vis-help" id="vis-help">${on ? 'Anyone with the link can see your page and tip you.' : 'Turn it on to let viewers open your page and tip you. Nothing else needs saving.'}</p>
<span class="err" id="vis-error" role="alert"></span>
${payReady ? '' : `<div class="notice warn" id="pay-hint" role="note"><b>Tips need Stripe or PayPal.</b>
<p>Your page can go public now, but visitors can only tip after you set up a payment method: <a href="#paypal">PayPal</a> or a <a href="#stripe-tips">Stripe Payment Link</a> below, plus the Stripe webhook in <a href="/settings#stripe">Settings &rarr; Stripe</a> so Stripe tips show as alerts.</p></div>`}</div>`;
  const body = `${error && errorAt !== 'tip' ? errBox : ''}
<section class="card"><h1>Profile &amp; tip page</h1>
${visibility}
<p>Your public page: <a href="${esc(tipUrl)}" target="_blank" rel="noopener">${esc(tipUrl)}</a></p>
<h2>Avatar</h2>${media('avatar')}<h2>Banner</h2>${media('banner')}
<form method="post" action="/settings/profile">${h}
<label>Display name<input name="display_name" maxlength="50" value="${esc(p.display_name)}" placeholder="${esc(user.username)}"></label>
<label>Short bio<textarea name="bio" maxlength="280" rows="3">${esc(p.bio)}</textarea></label>
<label>Accent color<input type="color" name="accent" value="${esc(p.accent)}"></label>
<h3>Platforms</h3>${plat}
<label>Social links (one per line: <code>Label | https://...</code>, up to 6)<textarea name="socials" rows="4">${esc(p.socials.map((s) => `${s.label} | ${s.url}`).join('\n'))}</textarea></label>
${audienceSettings(p.audience || {})}
${embedSettings(p.embed || {})}
<button type="submit">Save profile</button></form></section>

<section class="card" id="tip-box"><h2>Tip box</h2>
${error && errorAt === 'tip' ? errBox : ''}
<form method="post" action="/settings/tip-page">${h}
<p class="muted">Public on/off is the <a href="#visibility">switch at the top</a> of this page.</p>
<div class="grid3"><label>Currency<select name="currency">${CURRENCIES.map((c) => `<option${p.currency === c ? ' selected' : ''}>${c}</option>`).join('')}</select></label>
<label>Minimum tip<input type="number" name="min_amount" min="1" max="1000" step="0.01" value="${esc(p.min_amount)}"></label>
<label>Maximum tip<input type="number" name="max_amount" min="1" max="10000" step="0.01" value="${esc(p.max_amount)}"></label></div>
<label>Amount presets (comma separated, up to 6)<input name="presets" maxlength="60" value="${esc(String(p.presets).split(',').join(', '))}"></label>
<label class="check"><input type="checkbox" name="show_recent" value="1"${checked(p.show_recent)}>Show "recent supporters" (names and amounts)</label>
<label class="check"><input type="checkbox" name="show_messages" value="1"${checked(p.show_messages)}>&hellip; also show their messages</label>
<label class="check"><input type="checkbox" name="show_top" value="1"${checked(p.show_top)}>Show "top supporters"</label>
<p class="muted small" id="giphy">GIFs (your GIPHY key, donor GIFs, content rating) are set on the <a href="/alerts#giphy">Alerts</a> tab.</p>
<button type="submit">Save tip box</button></form></section>

<section class="card" id="paypal"><h2>PayPal (Business account, REST app)</h2>
<ol class="muted"><li>developer.paypal.com &rarr; Apps &amp; Credentials (Sandbox or Live) &rarr; create an app; copy Client ID and Secret.</li>
<li>In the app, add a webhook with this URL and the event <code>PAYMENT.CAPTURE.COMPLETED</code>; copy its Webhook ID.</li></ol>
<h3>Your PayPal webhook URL</h3><div class="row"><input id="pp-webhook" type="text" value="${esc(paypalWebhookUrl)}" readonly aria-label="PayPal webhook URL"><button type="button" class="secondary" data-copy="pp-webhook">Copy</button></div>
<p>Stored secret: <span class="secret-hint">${paypalHint ? esc(paypalHint) : 'nothing'}</span></p>
<form method="post" action="/settings/paypal" autocomplete="off">${h}
<label>Client ID<input name="client_id" maxlength="128" value="${esc(p.paypal_client_id)}" spellcheck="false"></label>
<label>Secret (leave empty to keep the stored one)<input type="password" name="secret" maxlength="128" autocomplete="off"></label>
<label>Webhook ID<input name="webhook_id" maxlength="50" value="${esc(p.paypal_webhook_id)}" spellcheck="false"><small>Without it, alerts fire from the capture response when the donor returns to this site (fine for local testing); with it, the verified webhook is the source of truth.</small></label>
<label>Mode<select name="mode"><option value="sandbox"${p.paypal_mode !== 'live' ? ' selected' : ''}>Sandbox (testing)</option><option value="live"${p.paypal_mode === 'live' ? ' selected' : ''}>Live</option></select></label>
<button type="submit" name="action" value="save">Save PayPal</button>${p.paypal_client_id ? ' <button type="submit" class="danger" name="action" value="remove" formnovalidate>Remove</button>' : ''}</form></section>

<section class="card" id="stripe-tips"><h2>Stripe on the tip page</h2>
<form method="post" action="/settings/stripe-checkout" autocomplete="off">${h}
<label>Payment Link URL (shown as a button)<input name="stripe_link" maxlength="500" value="${esc(p.stripe_link)}" placeholder="https://buy.stripe.com/..."></label>
<p>Stored secret key: <span class="secret-hint">${stripeKeyHint ? esc(stripeKeyHint) : 'nothing'}</span></p>
<label>Secret key for Checkout Sessions (optional, leave empty to keep)<input type="password" name="secret_key" maxlength="260" autocomplete="off" placeholder="rk_live_... or sk_test_...">
<small>Lets the tip page create a Checkout Session carrying the donor's name, message and GIF. Prefer a <b>restricted key</b> with write access to Checkout Sessions only. Needs the Stripe webhook (Settings &rarr; Stripe) ${stripeWebhookConfigured ? '<span class="pill ok">configured</span>' : '<span class="pill warn">not configured</span>'}.</small></label>
<button type="submit" name="action" value="save">Save Stripe</button>${stripeKeyHint ? ' <button type="submit" class="danger" name="action" value="remove_key" formnovalidate>Remove key</button>' : ''}</form></section>`;
  return layout({ title: 'Profile', user, csrf, body, flash, scripts: ['dashboard.js', 'uploads.js', 'profile.js'] });
}

module.exports = { tipPage, tipResultPage, profileSettingsPage, giphyPicker, ago, money, hidden, checked };
