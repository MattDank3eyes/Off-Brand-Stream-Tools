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
<fieldset><legend>TikTok</legend><label class="check"><input type="checkbox" name="audience_tiktok_followers" value="1"${checked(on('tiktok', 'followers'))}>Followers</label><label class="check"><input type="checkbox" name="audience_tiktok_likes" value="1"${checked(on('tiktok', 'likes'))}>Likes</label></fieldset>
</div>
<small class="muted">Numbers come from your Rumble Live Stream API connection your connected Kick channel and your connected TikTok account (reconnect Kick once if subscriber counts do not appear). They refresh at most every 10 minutes. A count is only shown when the platform provides it.</small>`;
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
const METRIC = { followers: ['follower', 'followers'], subs: ['sub', 'subs'], likes: ['like', 'likes'] };
const PLATFORM_MARK = { rumble: 'R', kick: 'K', x: 'X', antislave: 'A', twitch: 'T', youtube: '\u25B6', tiktok: '\u266A' };
const plural = (m, v) => (METRIC[m] ? METRIC[m][v === 1 ? 0 : 1] : m);

function tipPage({ goal = null, voices = [], viewer = null, u, p, csrf, platforms, recent, top, pay, flash, error, values = {}, maxMessageLen, audience = null, embed = null, offline = null, chatPlatforms = [] }) {
  const name = p.display_name || u.username;
  const cs = require('./validate').cardSafety(p);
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
    `<li class="chip p-${esc(x.key)}${x.live ? ' is-live' : ''}"><a href="${esc(x.url)}" rel="noopener noreferrer me" target="_blank"${x.title ? ` title="${esc(x.title)}"` : ''}><span class="mark" aria-hidden="true">${PLATFORM_MARK[x.key] || '•'}</span><span class="pname">${esc(x.label)}</span>${counts(x.key)}</a>${x.live ? '<span class="badge live"><i class="dot" aria-hidden="true"></i>LIVE</span>' : x.tracked === false ? '' : '<span class="badge off">offline</span>'}</li>`).join('')}</ul>` : '';
  const socials = p.socials.length ? `<ul class="socials">${p.socials.map((s) => `<li><a href="${esc(s.url)}" rel="noopener noreferrer me" target="_blank">${esc(s.label)}</a></li>`).join('')}</ul>` : '';
  const player = embed ? `<section class="card player reveal" aria-label="${esc(embed.label)} live stream">
<div class="player-head"><span class="badge ${embed.live ? 'live' : 'off'}">${embed.live ? '<i class="dot" aria-hidden="true"></i>LIVE' : 'offline'}</span><span>${embed.live ? 'Live now on' : 'Watch on'} <b>${esc(embed.label)}</b></span></div>
<div class="frame"><iframe src="${esc(embed.src)}" title="${esc(name)} on ${esc(embed.label)}" loading="lazy" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox" referrerpolicy="strict-origin-when-cross-origin"></iframe></div></section>` : '';
  const offlineHtml = !embed && offline ? `<section class="card player offline reveal" aria-label="Stream offline">
<div class="off-art${p.banner_media ? ' has-banner' : ''}">${p.banner_media ? `<img src="/media/${esc(p.banner_media)}" alt="">` : '<div class="mesh"></div>'}<div class="off-body"><span class="badge off">OFFLINE</span>
<h2>${esc(name)} is offline right now</h2><p>The player shows up here automatically when the stream goes live.</p>
${offline.links.length ? `<div class="off-links">${offline.links.map((l) => `<a class="btn secondary" href="${esc(l.url)}" rel="noopener noreferrer" target="_blank">Follow on ${esc(l.label)}</a>`).join('')}</div>` : ''}</div></div></section>` : '';
  const PNAME = { rumble: 'Rumble', kick: 'Kick', twitch: 'Twitch', youtube: 'YouTube', x: 'X', antislave: 'AntiSlave', tiktok: 'TikTok' };
  const chatHtml = chatPlatforms.length ? `<section class="card chat-card reveal" id="live-chat" aria-label="Live chat"><div class="chat-head"><h2>Live chat</h2><button type="button" class="chat-toggle" aria-expanded="true" aria-controls="pub-chat" aria-label="Collapse chat"><i aria-hidden="true"></i></button><span class="chat-plats">${chatPlatforms.map((k) => `<span class="cp p-${esc(k)}" title="${esc(PNAME[k] || k)}">${PLATFORM_MARK[k] || '•'}</span>`).join('')}</span></div>
<ol class="pub-chat" id="pub-chat" aria-live="polite" data-src="/tip/${esc(u.username)}/chat.json"><li class="pc-empty muted">Chat messages from ${chatPlatforms.map((k) => esc(PNAME[k] || k)).join(', ')} show up here.</li></ol><p class="muted small chat-note">Read-only &middot; combined chat from all connected platforms</p></section>` : '';
  const recentHtml = recent ? `<section class="card reveal" id="recent"><h2>Recent supporters</h2>${recent.length ? `<ol class="supporters">${recent.map((t) =>
    `<li><div class="row1"><span class="who">${esc(t.donor)}</span><span class="amt">${money(t.amount, t.currency)}</span></div><span class="when">${esc(ago(t.ts))}</span>${p.show_messages && t.message ? `<div class="msg">${esc(t.message)}</div>` : ''}</li>`).join('')}</ol>` : '<p class="muted">Be the first!</p>'}</section>` : '';
  const topHtml = top ? `<section class="card reveal" id="top"><h2>Top supporters</h2>${top.length ? `<ol class="supporters top">${top.map((t, i) =>
    `<li class="rank-${i + 1}"><div class="row1"><span class="who">${esc(t.donor)}</span><span class="amt">${money(t.total, t.currency)}</span></div></li>`).join('')}</ol>` : '<p class="muted">No supporters yet.</p>'}</section>` : '';
  const vc = require('./voices').voiceCfg(p);
  const ttsOn = !!vc.tts_tips && voices.length > 0, mediaOn = !!vc.media;
  const cur = values.tip_type || 'alert';
  const ttype = (val, label, sub, on, art) => `<label class="ttype${cur === val ? ' on' : ''}${on ? '' : ' soon'}"${on ? '' : ' aria-disabled="true"'}><input type="radio" name="tip_type" value="${val}"${cur === val ? ' checked' : ''}${on ? '' : ' disabled'}><span class="tt-art ${art}" aria-hidden="true"></span><b>${label}</b><small>${sub}</small></label>`;
  const typePicker = `<div class="tip-types" role="radiogroup" aria-label="Tip type">
${ttype('alert', 'Alert', `Name, message${gifs ? ' &amp; GIF' : ''} on stream`, true, 'tt-alert')}
${ttype('tts', 'AI voice', ttsOn ? `Read aloud &middot; from ${money(vc.tts_min, p.currency)}` : 'Not enabled', ttsOn, 'tt-tts')}
${ttype('media', 'Media share', mediaOn ? `Video plays on stream &middot; from ${money(vc.media_min, p.currency)}` : 'Not enabled', mediaOn, 'tt-media')}</div>
${ttsOn ? `<fieldset class="tt-panel" data-for="tts"><legend>Voice</legend><div class="voice-grid">${voices.map((v, i) => `<label class="voice${(values.voice || (i === 0 ? v.id : '')) === v.id ? ' on' : ''}"><input type="radio" name="voice" value="${esc(v.id)}"${(values.voice || voices[0].id) === v.id ? ' checked' : ''}><span class="v-ava" aria-hidden="true">${esc(v.label.slice(0, 1))}</span><span class="v-txt"><b>${esc(v.label)}</b><small>${esc(v.blurb || '')}</small></span><button type="button" class="listen" data-sample="${esc(v.premium ? v.preview : '/voice-sample/' + v.id)}"${v.premium && !v.preview ? ' disabled' : ''} aria-label="Listen to ${esc(v.label)}">&#9654; Listen</button></label>`).join('')}</div>
<small class="muted">Your message is read aloud on stream in this voice.</small></fieldset>` : ''}
${mediaOn ? `<fieldset class="tt-panel" data-for="media"><legend>Media</legend><label>YouTube or Twitch clip link<input name="media_url" maxlength="300" inputmode="url" value="${esc(values.media_url || '')}" placeholder="https://youtu.be/..."></label>
<label>Start at (seconds)<input name="media_start" inputmode="numeric" pattern="\\d{0,5}" value="${esc(values.media_start || '')}" placeholder="0"></label>
<div class="media-peek" id="media-peek" hidden aria-live="polite"><img alt="" id="mp-thumb" hidden><div><b id="mp-title"></b><small class="muted" id="mp-author"></small></div></div>
<small class="muted">Plays up to ${Number(vc.media_max_sec)} seconds. ${vc.media_approval ? `${esc(name)} reviews every video before it plays; rejected videos still show your alert without the video (no automatic refund).` : 'Plays right after your tip if it follows the channel rules.'}</small></fieldset>` : ''}`;
  const verifiedBox = viewer ? `<label class="check verified"><input type="checkbox" name="verified" value="1"${values.verified ? ' checked' : ''}>Tip as <b>@${esc(viewer.username)}</b> <span class="vbadge" title="Verified">&#10003;</span> (verified name instead of the name above)</label>`
    : '<p class="muted small signin-tip"><a href="/login">Sign in</a> to tip under a verified name.</p>';
  const preview = `<section class="card preview reveal" aria-label="On-stream preview"><h2>On-stream preview</h2><p class="muted small">Roughly how your tip shows up on the stream.</p>
<div class="pv-stage"><div class="pv-card"><div class="pv-top"><span class="pv-name" id="pv-name">Anonymous</span> tipped <span class="pv-amt" id="pv-amt">${esc(values.amount || presets[1] || presets[0] || p.min_amount)} ${esc(p.currency)}</span></div><div class="pv-msg" id="pv-msg">Your message shows here</div></div></div></section>`;
  const badges = `<div class="pay-badges" aria-label="Accepted payment methods">${pay.stripeCheckout || pay.stripeLink ? '<span class="pb pb-stripe">stripe</span><span class="pb">VISA</span><span class="pb">Mastercard</span><span class="pb">AMEX</span><span class="pb">Apple Pay</span><span class="pb">Google Pay</span>' : ''}${pay.paypal ? '<span class="pb pb-paypal">PayPal</span>' : ''}</div>`;
  const form = canTip ? `<form method="post" action="/tip/${esc(u.username)}/checkout" id="tip-form" autocomplete="off">${hidden(csrf)}
${typePicker}
<div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
<label>Amount (${esc(p.currency)})<input name="amount" id="amount" inputmode="decimal" required pattern="\\d{1,5}([.,]\\d{1,2})?" value="${esc(values.amount || presets[1] || presets[0] || '')}" aria-describedby="amount-help"></label>
${presets.length ? `<div class="presets" role="group" aria-label="Amount presets">${presets.map((a) => `<button type="button" class="preset" data-amount="${esc(a)}">${esc(a)}</button>`).join('')}</div>` : ''}
<small id="amount-help" class="muted">${money(p.min_amount, p.currency)} to ${money(p.max_amount, p.currency)}</small>
<label>Your name (shown on stream)<input name="donor" maxlength="40" value="${esc(values.donor || '')}" placeholder="Anonymous"></label>
${verifiedBox}
<label>Message<textarea name="message" id="message" maxlength="${maxMessageLen}" rows="3" placeholder="Say something nice">${esc(values.message || '')}</textarea><small class="muted"><span id="msg-count">0</span>/${maxMessageLen}</small></label>
${gifs ? `<input type="hidden" name="gif_id" id="gif-id" value="">${giphyPicker({ key: p.giphy_key, rating: p.giphy_rating, target: 'gif-id' })}` : ''}
${pay.stripeCheckout && cs.holdMode !== 'off' ? `<p class="hold-note muted small">Card tips${cs.holdMode === 'over' ? ` over ${money(cs.holdOver, p.currency)}` : ''}: your card is only charged after ${esc(name)} approves the tip. Declined tips are not charged.</p>` : ''}
${pay.stripeCheckout && pay.feePct > 0 ? `<div class="fee-box" id="fee-box" data-pct="${esc(pay.feePct)}" data-currency="${esc(p.currency)}">
<label class="check"><input type="checkbox" name="cover_fee" value="1" id="cover-fee"${values.cover_fee ? ' checked' : ''}><span>Cover the ${esc(pay.feePct)}% service fee so ${esc(name)} gets the full tip <small class="muted">(card tips)</small></span></label>
<dl class="fee-break" aria-live="polite"><div><dt>Tip</dt><dd id="fb-tip">-</dd></div><div><dt>Service fee (${esc(pay.feePct)}%)</dt><dd id="fb-fee">-</dd></div><div class="fb-total"><dt>You pay</dt><dd id="fb-total">-</dd></div></dl>
<small class="muted" id="fb-note">The fee keeps Off-Brand Stream Tools running. Without it covered, it comes out of the tip.</small></div>` : ''}
<label class="check agree"><input type="checkbox" name="agree" value="1" required${values.agree ? ' checked' : ''}><span>I understand this tip to ${esc(name)} is a voluntary gift and is <b>non-refundable</b>, that it may not be shown on stream, and I agree to the <a href="/refund-policy" target="_blank" rel="noopener">refund policy</a>.</span></label>
<p class="gift-line"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg><span>Tips are voluntary gifts and non-refundable. <a href="/refund-policy" target="_blank" rel="noopener">Refund policy</a></span></p>
<div class="paybuttons">${pay.paypal ? '<button type="submit" name="provider" value="paypal" class="pay paypal">Tip with PayPal</button>' : ''}${pay.stripeCheckout ? '<button type="submit" name="provider" value="stripe" class="pay stripe">Tip with card</button>' : ''}</div>
<small class="muted">You are redirected to ${[pay.paypal && 'PayPal', pay.stripeCheckout && 'Stripe'].filter(Boolean).join(' / ')} to pay. Your name, message${gifs ? ' and GIF' : ''} appear on stream after the payment completes.</small>
${badges}
</form>` : '';
  const link = pay.stripeLink ? `<p class="altpay"><a class="btn pay stripe" href="${esc(pay.stripeLink)}" rel="noopener noreferrer">Tip via Stripe</a><small class="muted">Secure checkout on Stripe. Add your name and message there.</small></p>` : '';
  const none = !canTip && !pay.stripeLink ? '<p class="muted">Tipping is not set up yet.</p>' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="same-origin"><meta name="theme-color" content="#0b0d12"><title>Tip ${esc(name)}</title>
<link rel="stylesheet" href="/static/tip.css"><link rel="stylesheet" href="/static/goal-bar.css"><link rel="stylesheet" href="/tip/${esc(u.username)}/theme.css"></head>
<body class="tip-page">
<div class="grid-bg" aria-hidden="true"></div>
<nav class="tipbar"><a class="tb-brand" href="/"><span class="tb-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg></span><span>Off-Brand <b>Stream Tools</b></span></a><a class="tb-btn" href="/signup">Get your own tip page</a></nav>
<main class="profile">
<header class="card head reveal${p.banner_media ? ' has-banner' : ''}">${p.banner_media ? `<div class="head-banner" aria-hidden="true"><img src="/media/${esc(p.banner_media)}" alt=""></div>` : ''}
<div class="avatar-wrap${anyLive ? ' is-live' : ''}"><div class="avatar">${p.avatar_media ? `<img src="/media/${esc(p.avatar_media)}" alt="${esc(name)}">` : `<span>${initials(name)}</span>`}</div>${anyLive ? '<span class="live-tag">LIVE</span>' : ''}</div>
<div class="ident"><h1><span class="h-pre">Tip</span> ${esc(name)}</h1><div class="handle">@${esc(u.username)}</div>
${p.bio ? `<p class="bio">${esc(p.bio)}</p>` : ''}</div>
${platformList || socials ? `<div class="links">${platformList}${socials}</div>` : ''}
</header>
${flash ? `<div class="flash ${esc(flash.kind || 'ok')}" role="status">${esc(flash.text)}</div>` : ''}
${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<div class="layout">
<div class="main-col">${player}${offlineHtml}
${goal ? `<section class="card tip-goal reveal" id="goal" aria-label="Tip goal"><div class="goal-host" id="tip-goal" data-goal="${esc(JSON.stringify({ title: goal.title, target: goal.target, current: goal.current, currency: goal.currency, pct: goal.pct, ends: goal.ends, style: goal.style, fill: goal.fill, track: goal.track, text: goal.text, show: goal.show }))}"><b>${esc(goal.title || 'Tip goal')}</b>: ${esc(goal.current)} / ${esc(goal.target)} ${esc(goal.currency)}</div></section>` : ''}
<section class="card tipbox reveal${error || values.amount ? ' force-open' : ''}" id="tip"><h2 class="tip-h">Send a tip</h2><button type="button" class="tip-toggle" aria-expanded="true" aria-controls="tip-body"><span>Send a tip</span><i aria-hidden="true"></i></button><div class="collapse" id="tip-body"><div class="collapse-in">${form}${link}${none}</div></div></section>${canTip ? preview : ''}</div>
<aside class="side-col">${chatHtml}${recentHtml}${topHtml}</aside>
</div>
<footer class="muted">Tips go straight to ${esc(name)}'s own PayPal / Stripe account. <a href="/privacy">Privacy</a> &middot; <a href="/terms">Terms</a>
<div class="powered">Powered by <a href="/">Off-Brand Stream Tools</a> &middot; <a href="/support">Support the project</a></div></footer>
</main>
${gifs && canTip ? '<script src="/static/giphy-picker.js" defer></script>' : ''}${goal ? '<script src="/static/goal-bar.js" defer></script>' : ''}<script src="/static/tip.js" defer></script>
</body></html>`;
}

function refundPolicyPage(feePct = 0) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Tip refund policy</title><link rel="stylesheet" href="/static/tip.css"></head>
<body class="tip-page"><main class="profile narrow"><section class="card policy"><h1>Tip refund policy</h1>
<p class="muted small">Applies to every tip sent through an Off-Brand Stream Tools tip page.</p>
<p>Tips are <b>voluntary gifts</b> paid directly to the streamer's own Stripe or PayPal account. You receive no goods or services in exchange. Off-Brand Stream Tools does not hold or receive the money.</p>
${feePct > 0 ? `<h2>Service fee</h2><p>Card tips made through <b>Connect with Stripe</b> carry a platform service fee of ${Number(feePct)}% of the tip amount, which goes to Off-Brand Stream Tools to run the service. The tipper may choose to cover it so the streamer receives the full tip; otherwise it is deducted from the tip. The fee is not refunded when a streamer refunds a tip. Tips via PayPal, a streamer's own Stripe keys or external payment links carry no platform fee.</p>` : ''}
<h2>Tips are non-refundable</h2><p>By sending a tip you confirm it is a voluntary gift and agree that it is non-refundable. A streamer may still choose to refund a tip from their own Stripe or PayPal account at their discretion.</p>
<h2>No guaranteed outcome</h2><p>Streamers have full discretion over tips. A tip, its name, message or GIF may not be shown, read or played on stream, for example because of moderation, technical problems or the stream being offline. This is not a reason for a refund.</p>
<h2>Card verification (3D Secure)</h2><p>To protect cardholders and streamers from stolen-card payments, your bank may ask you to verify a card tip (for example in your banking app). Streamers can also set a maximum tip amount.</p>
<h2>Tips held for approval</h2><p>Some streamers approve card tips (or tips over a set amount) before they are charged. Until approval your card is only authorised. If the streamer declines the tip or does not approve it in time (about 7 days), the hold is released and you are not charged.</p>
<h2>What we record</h2><p>For each card tip the payment records your email (collected by Stripe), the name and message you entered, the streamer's username, the time, and your agreement to this policy. The streamer may use it to respond to a payment dispute.</p>
<h2>Disputes and unauthorised payments</h2><p>Disputes and chargebacks are handled by the streamer who received the tip, through their own payment account. If your card or account was used without your permission, contact your card issuer or PayPal. For any other question, contact the streamer through their channel before filing a dispute.</p>
<p class="muted small">Last updated October 2026.</p>
<p>Close this tab to go back to the tip page.</p></section></main></body></html>`;
}

function tipResultPage({ u, p, title, text, kind = 'ok' }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title><link rel="stylesheet" href="/static/tip.css"><link rel="stylesheet" href="/tip/${esc(u.username)}/theme.css"></head>
<body class="tip-page"><main class="profile narrow"><section class="panel"><h1>${esc(title)}</h1><div class="flash ${esc(kind)}">${esc(text)}</div>
<p><a href="/tip/${esc(u.username)}">Back to ${esc(p.display_name || u.username)}</a></p></section></main></body></html>`;
}

// ---------------- settings: profile, tip page, payments ----------------
function voiceSettings({ p, csrf, voiceList = [], elevenHint }) {
  const vc = require('./voices').voiceCfg(p); const h = hidden(csrf);
  return `<section class="card" id="voices"><h2>AI voices, media share &amp; chat voice commands</h2>
<form method="post" action="/settings/voices">${h}
<h3>AI voice tips</h3><label class="check"><input type="checkbox" name="tts_tips" value="1"${checked(vc.tts_tips)}>Let viewers pay to have their message read aloud in an AI voice</label>
<label>Minimum for AI voice tips (${esc(p.currency)})<input type="number" name="tts_min" min="1" step="0.01" value="${esc(vc.tts_min)}"></label>
<h3>Voices</h3><p class="muted small">Free voices run on this server at no cost (robotic eSpeak). Add your own ElevenLabs key below for premium voices (billed to your ElevenLabs account).</p>
<div class="voice-pick">${voiceList.map((v) => `<label class="check"><input type="checkbox" name="v_${esc(v.id)}" value="1"${checked(v.enabled)}>${esc(v.label)} <code>${esc(v.command)}</code>${v.premium ? ' <span class="pill">premium</span>' : ''}</label>`).join('')}</div>
<h3>Chat voice commands</h3><label class="check"><input type="checkbox" name="chat_cmds" value="1"${checked(vc.chat_cmds)}>Chat can type <code>!voicename message</code> (e.g. <code>!robot hello</code>) to play it in that voice</label>
<label>Who can use them<select name="chat_perm">${[['everyone', 'Everyone'], ['subs', 'Subs, donors &amp; mods'], ['mods', 'Mods only']].map(([k, l]) => `<option value="${k}"${vc.chat_perm === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
<small class="muted">Works across Kick, Rumble, Twitch and YouTube chat. Plays through the Chat overlay and uses its rate limits.</small>
<h3 id="media-share">Media share</h3><label class="check"><input type="checkbox" name="media" value="1"${checked(vc.media)}>Let viewers pay to play a YouTube video or Twitch clip on stream (YouTube first; Twitch clips too)</label>
<div class="grid"><label>Minimum (${esc(p.currency)})<input type="number" name="media_min" min="1" step="0.01" value="${esc(vc.media_min)}"></label><label>Max play time (seconds)<input type="number" name="media_max_sec" min="5" max="300" value="${esc(vc.media_max_sec)}"></label></div>
<p class="muted small">Allowed sources: YouTube links (videos, Shorts, live) and Twitch clips. Viewers can pick a start time.</p>
<input type="hidden" name="media_approval" value="0"><label class="check"><input type="checkbox" name="media_approval" value="1"${checked(vc.media_approval)}>Require my approval before a video plays (recommended)</label>
<label>Blocked words or channels <small class="muted">(one per line or comma separated; matched against the video title, channel name and link)</small><textarea name="media_block" rows="3" maxlength="1000" placeholder="e.g. jumpscare, @SomeChannel">${esc(vc.media_block || '')}</textarea></label>
<p class="muted small">Denied videos still show the alert without the video. The tip is <b>not</b> refunded automatically; refund it in your Stripe or PayPal dashboard if you want to.</p>
<button type="submit">Save</button></form>
<h3>ElevenLabs (optional premium voices)</h3><form method="post" action="/settings/elevenlabs">${h}<label>ElevenLabs API key${elevenHint ? ` <small class="muted">stored: ${esc(elevenHint)}</small>` : ''}<input name="key" autocomplete="off" maxlength="90" placeholder="sk_..."></label><button type="submit" class="small">Save key</button>${elevenHint ? ' <button type="submit" name="action" value="remove" class="danger small">Remove</button>' : ''}</form>
<small class="muted">Stored encrypted. Premium-voice tips and chat commands use your ElevenLabs characters.</small></section>`;
}

// Settings > Profile: page background (pattern / uploaded image / plain color) + page color + accent, with a live preview
function appearanceCard(p, h, user) {
  const A = require('./appearance');
  const b = A.normalize(p.page_bg);
  const tile = (name, value, label, cls, on) => `<label class="bg-tile${on ? ' on' : ''}"><input type="radio" name="${name}" value="${esc(value)}"${on ? ' checked' : ''}><span class="bg-sw ${cls}" aria-hidden="true"></span><span>${esc(label)}</span></label>`;
  const pats = Object.entries(A.PATTERNS).map(([k, x]) => tile('bg_pattern', k, x.label, 'bgp-' + k, b.kind === 'pattern' && b.pattern === k)).join('');
  const presets = A.PRESETS.map((x) => `<button type="button" class="preset-sw sw-${esc(x.id)}" data-accent="${x.accent}" data-bg="${x.bg}" title="${esc(x.label)}" aria-label="${esc(x.label)} colors"><span></span></button>`).join('');
  const img = p.bg_media;
  return `<section class="card" id="appearance"><div class="card-head"><h2>Page background <span class="pill soon">Shown on desktop</span></h2><a class="btn secondary small" href="/tip/${esc(user.username)}" target="_blank" rel="noopener">View page</a></div>
<p class="muted">Make your tip page yours: a pattern, your own picture, or a plain color. Text always sits on a dark overlay so it stays readable.</p>
<p class="muted small">Shown on desktop screens (1024 px and wider). Phones keep the clean default background and never download your image, so the page loads fast on mobile data. The accent color applies everywhere.</p>
<div class="ap-wrap"><form method="post" action="/settings/appearance" id="ap-form" class="ap-form">${h}
<fieldset class="seg"><legend>Background type</legend>
${[['pattern', 'Pattern'], ['image', 'My image'], ['solid', 'Plain color']].map(([v, l]) => `<label class="seg-opt"><input type="radio" name="bg_kind" value="${v}"${b.kind === v ? ' checked' : ''}><span>${l}</span></label>`).join('')}</fieldset>
<div class="ap-panel" data-kind="pattern"><span class="field-label">Pattern</span><div class="bg-tiles">${pats}</div></div>
<div class="ap-panel" data-kind="image"><span class="field-label">Your image</span>
<div class="media-row"><div class="media-preview bg">${img ? `<img src="/media/${esc(img)}" alt="" id="ap-img" class="ap-pick" data-x="bg_fx" data-y="bg_fy" title="Click to set the focus point">` : '<span class="muted">none yet</span>'}</div>
<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-upload="bg" aria-label="Upload background image">
<small class="muted">PNG, JPEG, GIF or WEBP, max 3 MB. 1920x1080 or larger looks best.</small><span class="upload-status muted" data-status-for="bg"></span></div>
<div class="ap-focus"><span class="field-label">Focus &amp; zoom <small class="muted">click the thumbnail to set the focus point</small></span><label class="ap-range">Left / right<input type="range" name="bg_fx" min="0" max="100" value="${b.fx}" data-unit="%"><output>${b.fx}%</output></label><label class="ap-range">Up / down<input type="range" name="bg_fy" min="0" max="100" value="${b.fy}" data-unit="%"><output>${b.fy}%</output></label><label class="ap-range">Zoom<input type="range" name="bg_zoom" min="100" max="300" value="${b.zoom}" data-unit="%"><output>${b.zoom}%</output></label></div>
<label>Overlay strength (keeps text readable)<select name="bg_scrim">${Object.keys(A.SCRIMS).map((k) => `<option value="${k}"${b.scrim === k ? ' selected' : ''}>${k[0].toUpperCase() + k.slice(1)}</option>`).join('')}</select></label></div>
<fieldset class="seg"><legend>Cards</legend>${[['glass', 'Show background through cards'], ['solid', 'Solid cards (background behind the page only)']].map(([v, l]) => `<label class="seg-opt"><input type="radio" name="bg_cards" value="${v}"${b.cards === v ? ' checked' : ''}><span>${l}</span></label>`).join('')}</fieldset>
<div class="ap-banner"><span class="field-label">Header banner <small class="muted">its own image, shown on every screen size</small></span>
${p.banner_media ? `<div class="ap-ban-thumb"><img src="/media/${esc(p.banner_media)}" alt="" id="ap-ban" class="ap-pick" data-x="ban_fx" data-y="ban_fy" title="Click to set the focus point"></div>
<label>Banner style<select name="ban_style"><option value="full"${b.banner === 'full' ? ' selected' : ''}>Clear image with a dark fade for text</option><option value="subtle"${b.banner === 'subtle' ? ' selected' : ''}>Subtle (faint, blurred)</option></select></label>
<div class="ap-focus"><label class="ap-range">Left / right<input type="range" name="ban_fx" min="0" max="100" value="${b.bfx}" data-unit="%"><output>${b.bfx}%</output></label><label class="ap-range">Up / down<input type="range" name="ban_fy" min="0" max="100" value="${b.bfy}" data-unit="%"><output>${b.bfy}%</output></label><label class="ap-range">Zoom<input type="range" name="ban_zoom" min="100" max="300" value="${b.bzoom}" data-unit="%"><output>${b.bzoom}%</output></label></div>` : '<p class="muted small">No banner yet: upload one under <a href="#media">Avatar &amp; Banner</a> below.</p>'}</div>
<span class="field-label">Color presets</span><div class="preset-row">${presets}</div>
<div class="grid2"><label>Page color<input type="color" name="bg_color" value="${esc(b.color)}" id="ap-bg"></label>
<label>Accent color<input type="color" name="accent" value="${esc(p.accent || '#8b5cf6')}" id="ap-accent"></label></div>
<div class="row-actions"><button type="submit">Save background</button>${img ? '<button type="submit" class="ghost small" form="ap-rm">Remove image</button>' : ''}</div></form>
${img ? `<form method="post" action="/settings/media/remove" id="ap-rm" class="inline">${h}<input type="hidden" name="which" value="bg"></form>` : ''}
<div class="ap-previews"><span class="ap-tag">Desktop</span><div class="ap-preview" id="ap-preview" aria-hidden="true"><div class="ap-bgl ${b.kind === 'pattern' ? 'bgp-' + b.pattern : b.kind === 'solid' ? 'bgp-none' : ''}${b.kind === 'image' ? ' has-img' : ''}" id="ap-layer"></div>
<div class="ap-card ap-head" id="ap-head">${p.banner_media ? `<div class="ap-head-ban"><img src="/media/${esc(p.banner_media)}" alt="" id="ap-ban-prev"></div>` : ''}<div class="ap-ava"></div><div><b>${esc(p.display_name || user.username)}</b><small>Preview</small></div></div><div class="ap-btn">Send a tip</div></div>
<span class="ap-tag">Mobile <small class="muted">(default background)</small></span><div class="ap-phone" aria-hidden="true"><div class="ap-card"><div class="ap-ava"></div><div><b>${esc(p.display_name || user.username)}</b><small>Preview</small></div></div><div class="ap-btn">Send a tip</div></div></div></div></section>`;
}

function profileSettingsPage({ voiceList, elevenHint, user, csrf, p, tipUrl, paypalWebhookUrl, paypalHint, stripeKeyHint, stripeWebhookConfigured, error, errorAt, flash, payReady = true }) {
  const h = hidden(csrf);
  const plat = Object.entries(PLATFORMS).map(([k, x]) => `<div class="grid2">
<label>${esc(x.label)} URL<input name="link_${k}" maxlength="300" value="${esc(p.links[k] || '')}" placeholder="https://${x.hosts ? esc(x.hosts[0]) : ''}/..."></label>
<label class="check"><input type="checkbox" name="live_${k}" value="1"${checked(p.live_manual[k])}>Show "LIVE" now${k === 'rumble' || k === 'kick' ? ' (not needed: LIVE now comes automatically from your real ' + (k === 'rumble' ? 'Rumble' : 'Kick') + ' status)' : ' (saved, but the tip page only shows LIVE from real platform status)'}</label></div>`).join('');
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
<p>Your page can go public now, but visitors can only tip after you set up a payment method: <a href="/settings#paypal">PayPal</a> or a <a href="/settings#stripe">Stripe Payment Link</a> below, plus the Stripe webhook in <a href="/settings#stripe">Settings &rarr; Stripe</a> so Stripe tips show as alerts.</p></div>`}</div>`;
  const body = `${error && errorAt !== 'tip' ? errBox : ''}
<section class="card"><h1>Profile &amp; tip page</h1>
${visibility}
<p>Your public page: <a href="${esc(tipUrl)}" target="_blank" rel="noopener">${esc(tipUrl)}</a></p>
<h2 id="media">Avatar</h2>${media('avatar')}<h2>Banner</h2>${media('banner')}</section>
${appearanceCard(p, h, user)}
<section class="card"><h2>Details</h2>
<form method="post" action="/settings/profile">${h}
<label>Display name<input name="display_name" maxlength="50" value="${esc(p.display_name)}" placeholder="${esc(user.username)}"></label>
<label>Short bio<textarea name="bio" maxlength="280" rows="3">${esc(p.bio)}</textarea></label>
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
<p class="muted small">Maximum tip, 3D Secure and hold-for-approval also live in <a href="/settings#chargebacks">Settings &rarr; Payments &rarr; Chargeback protection</a>.</p>
<p class="muted small" id="giphy">GIFs (your GIPHY key, donor GIFs, content rating) are set on the <a href="/alerts#giphy">Alerts</a> tab.</p>
<button type="submit">Save tip box</button></form></section>

${voiceSettings({ p, csrf, voiceList, elevenHint })}

<section class="card" id="payments-link"><div class="card-head"><h2>Payments</h2><a class="btn small" href="/settings#payments">Set up in Settings</a></div>
<p class="muted">Stripe (secret key, webhook, Payment Link) and PayPal are set up in one place: <a href="/settings#payments">Settings &rarr; Payments</a>.</p></section>`;
  return layout({ title: 'Profile', user, csrf, body, flash, scripts: ['dashboard.js', 'uploads.js', 'profile.js', 'appearance.js'] });
}

module.exports = { refundPolicyPage, tipPage, tipResultPage, profileSettingsPage, giphyPicker, ago, money, hidden, checked };
