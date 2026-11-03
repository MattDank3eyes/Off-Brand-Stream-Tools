'use strict';
// Alerts tab (/alerts): everything about the alert overlay in one place - overlay URL, which event types pop up (with a
// test button per type), default card + TTS, GIPHY, and the custom alert rules (media, sound, TTS, duration per type).
// Escaped output, no inline scripts/styles. Behaviour: public/static/alerts-page.js, uploads.js, giphy-picker.js.
const { esc, layout, copyRow } = require('./views');
const { giphyPicker, hidden, checked } = require('./views-tips');
const { GIPHY_RATINGS } = require('./validate');
const { EVENT_LABELS, FONTS } = require('./rules');
const { EVENT_TYPES } = require('./events');
const { KINDS, MAX_VIDEO_MS } = require('./media');
const { mediaLabel, previewFor } = require('./views-media');

// ---------------- settings: custom alerts ----------------
// Alert types: tips, rants, Super Chats and bits always alert; follow/sub/gift/KICKs/raid events can be switched off (they are still recorded for the dashboard).
const TYPES = [
  { type: 'tip', label: 'Tips', from: 'Stripe, PayPal, test tips', always: true },
  { type: 'rant', label: 'Rants', from: 'Rumble', always: true },
  { type: 'follow', label: 'Follows / subscribers', from: 'Kick, Twitch, YouTube' },
  { type: 'kicks', label: 'KICKs', from: 'Kick' },
  { type: 'raid', label: 'Raids', from: 'Twitch' },
  { type: 'sub', label: 'Subscriptions / members', from: 'Kick, Twitch, YouTube' },
  { type: 'gift_sub', label: 'Gifted subs / memberships', from: 'Kick, Twitch, YouTube' },
];
const sw = (name, on, label, extra = '') => `<label class="switch"><input type="checkbox" role="switch" name="${esc(name)}" value="1"${on ? ' checked' : ''}${extra}><span class="track" aria-hidden="true"></span><span class="switch-label">${label}</span></label>`;

function typesCard({ csrf, rules, kickAlerts }) {
  const h = hidden(csrf);
  const nRules = (t) => rules.filter((r) => r.event_type === t && r.enabled).length;
  const rows = TYPES.map((t) => {
    const n = nRules(t.type);
    const state = t.always
      ? '<span class="pill ok">always on</span>'
      : kickAlerts ? sw(`kick_alert_${t.type}`, kickAlerts[t.type], 'Show on overlay', ' form="types-form"') : '<span class="pill soon">chat module off</span>';
    return `<li class="type-row" data-type="${esc(t.type)}"><div class="type-main"><b>${esc(t.label)}</b><small class="muted">${esc(t.from)} &middot; ${n ? `${n} custom rule${n === 1 ? '' : 's'}` : 'default card'}</small></div>
<div class="type-state">${state}</div><button type="button" class="secondary small" data-test-alert="${esc(t.type)}" aria-label="Send a test ${esc(t.label.toLowerCase())} alert">${'Test'}</button></li>`;
  }).join('');
  return `<section class="card" id="types"><div class="card-head"><h2>Alert types</h2><span class="muted inline" id="test-alert-result" role="status" aria-live="polite"></span></div>
<p class="muted">Test buttons send a sample event to your connected overlays only: nothing is saved or counted. Events that are switched off are still recorded for the Dashboard.</p>
<ul class="types">${rows}</ul>
${kickAlerts ? `<form method="post" action="/settings/chat" id="types-form">${h}<input type="hidden" name="section" value="alerts"><button type="submit">Save alert types</button></form>` : ''}</section>`;
}

// ONE overlay URL (/studio/<token>); the old single-purpose URLs keep working, tucked under "Legacy links"
function overlayCard({ csrf, overlayUrl, overlays }) {
  const h = hidden(csrf);
  const one = overlayUrl.replace('/overlay/', '/studio/');
  return `<section class="card" id="overlay"><div class="card-head"><h2>Your overlay URL</h2><span class="pill ${overlays ? 'ok' : 'warn'}">${overlays ? `${overlays} connected` : 'not connected'}</span></div>
<p class="muted">One browser source for everything. OBS: Sources &rarr; + &rarr; Browser, paste the URL, width <b>1920</b>, height <b>1080</b>. Arrange the widgets below. Keep it private.</p>
${copyRow('overlay-url', one, 'Overlay URL')}
<div class="row wrap"><a class="btn secondary small" href="${esc(one)}" target="_blank" rel="noopener noreferrer">Open in a new tab</a>
<form method="post" action="/settings/regenerate" class="inline" data-confirm="Create a new overlay URL? The current one stops working immediately (all overlay and widget URLs change).">${h}<input type="hidden" name="which" value="overlay"><button class="ghost small" type="submit">Regenerate URL</button></form>
<span class="muted small">Connected now: <b id="overlay-count">${overlays}</b></span></div>
<details class="more-ov legacy"><summary>Legacy links</summary><p class="muted small">Separate sources from before the one overlay. They still work.</p>
${copyRow('alert-ov-url', overlayUrl, 'Alert-only overlay URL')}<small class="muted">Alerts only, 1280&times;400</small>
${copyRow('chat-ov-url', overlayUrl.replace('/overlay/', '/chat/'), 'Chat overlay URL')}<small class="muted">Chat overlay (also reads chat aloud), 500&times;800. Options: <code>?platforms=kick,rumble</code>, <code>&amp;timestamps=1</code></small>
${copyRow('viewers-ov-url', overlayUrl.replace('/overlay/', '/widget/viewers/'), 'Viewer count URL')}<small class="muted">Viewer count</small>
${copyRow('emotes-ov-url', overlayUrl.replace('/overlay/', '/widget/emotes/'), 'Emote wall URL')}<small class="muted">Emote wall</small></details></section>`;
}

// "Widget settings": one panel per overlay widget (same order as the layout editor). Selecting a widget in the layout
// editor (or a tab here) shows its panel (public/static/widget-panels.js); without JS every panel is listed.
function widgetsCard(panels) {
  const S = require('./studio');
  const tabs = Object.entries(S.WIDGETS).map(([k, l], i) => `<button type="button" class="wp-tab le-c-${k}" role="tab" data-wp="${k}" aria-controls="w-${k}" aria-selected="${i === 0}"><span class="le-dot" aria-hidden="true"></span>${esc(l)}</button>`).join('');
  const body = Object.entries(S.WIDGETS).map(([k, l]) => `<section class="wpanel" id="w-${k}" data-wpanel="${k}" role="tabpanel" aria-label="${esc(l)}"><h3>${esc(l)}</h3>${panels[k] || '<p class="muted">No extra options.</p>'}</section>`).join('');
  return `<section class="card" id="widgets"><div class="card-head"><h2>Widget settings</h2><span class="muted small">Pick a widget here or in the layout above</span></div>
<div class="wp-tabs" role="tablist" aria-label="Overlay widgets">${tabs}</div><div class="wp-panels">${body}</div></section>`;
}

// Visual layout editor for the one overlay: a 16:9 canvas = 1920x1080, drag / resize boxes, snap, presets (public/static/layout-editor.js)
function layoutCard({ layout, goal, viewerWidget = null }) {
  const S = require('./studio');
  const toggles = Object.entries(S.WIDGETS).map(([k, l]) => `<label class="le-tog le-c-${k}"><input type="checkbox" data-w="${k}"${layout.boxes[k].on ? ' checked' : ''}><span class="le-dot" aria-hidden="true"></span><span class="le-name">${esc(l)}</span></label>`).join('');
  return `<section class="card" id="layout"><div class="card-head"><h2>Overlay layout</h2><span class="muted inline" id="le-status" role="status" aria-live="polite"></span></div>
<p class="muted">Drag boxes to move them, drag the corner to resize. Arrow keys nudge the selected box (Shift = 10x). Saving updates OBS live, no refresh.</p>
<div class="le" id="le"${viewerWidget ? ` data-viewer="${esc(JSON.stringify(viewerWidget))}"` : ''} data-layout="${esc(JSON.stringify(layout.boxes))}" data-defaults="${esc(JSON.stringify(S.DEFAULT_BOXES))}" data-goal="${esc(JSON.stringify(goal && goal.target ? goal : { title: 'New mic fund', target: 100, current: 60, pct: 60, currency: (goal && goal.currency) || 'USD', style: (goal && goal.style) || 'glow', fill: (goal && goal.fill) || '#8b5cf6', track: (goal && goal.track) || '#1b1f2a', text: (goal && goal.text) || '#ffffff', show: (goal && goal.show) || 'both' }))}">
<div class="le-side"><span class="field-label">Widgets</span><div class="le-togs">${toggles}</div>
<span class="field-label">Presets</span><div class="le-presets"><button type="button" class="secondary small" data-preset="chat-right">Chat right</button><button type="button" class="secondary small" data-preset="chat-left">Chat left</button><button type="button" class="secondary small" data-preset="alerts-top">Alerts top center</button><button type="button" class="secondary small" data-preset="minimal">Alerts only</button></div>
<label class="check"><input type="checkbox" id="le-snap" checked>Snap to grid (20 px)</label>
<div class="le-sel" id="le-sel"><span class="muted">Select a box to see its size.</span></div>
<div class="row-actions"><button type="button" id="le-save">Save layout</button><button type="button" class="ghost small" id="le-reset">Reset</button></div></div>
<div class="le-canvas-wrap"><div class="le-canvas" id="le-canvas" tabindex="0" aria-label="Overlay canvas 1920 by 1080"></div><small class="muted">Preview at ${'1920&times;1080'} &middot; sample content</small></div></div></section>`;
}

function defaultsCard({ csrf, s, maxLen }) {
  const h = hidden(csrf);
  return `<section class="card" id="defaults"><h2>Default alert card &amp; voice</h2>
<p class="muted">Used by every event without a matching custom rule; a rule's own duration, TTS and voice win.</p>
<form method="post" action="/settings/overlay">${h}
${sw('tts_enabled', s.tts_enabled, 'Read alerts aloud (browser text-to-speech)')}
<div class="grid3"><label>Hold time (ms)<input type="number" name="hold_ms" min="1000" max="60000" step="500" value="${esc(s.hold_ms)}"><small>How long the card stays up</small></label>
<label>Max message length<input type="number" name="max_length" min="10" max="${esc(maxLen || 300)}" value="${esc(s.max_length)}"><small>Characters shown and spoken</small></label>
<label>Voice<input name="voice" maxlength="64" value="${esc(s.voice)}" placeholder="default"><small>Part of the voice name, e.g. "Zira"</small></label></div>
<button type="submit">Save defaults</button></form>
<p class="muted">Reading viewer <i>chat</i> aloud is set up under <a href="/settings/chat">Chat &amp; TTS</a>.</p></section>`;
}

function giphyCard({ csrf, p }) {
  const h = hidden(csrf);
  return `<section class="card" id="giphy-card"><div class="card-head"><h2>GIFs (GIPHY)</h2>${p.giphy_key ? '<span class="pill ok">key saved</span>' : '<span class="pill warn">no key</span>'}</div>
<form method="post" action="/settings/giphy" autocomplete="off">${h}
<span id="giphy"></span><p class="muted small">GIFs use <b>your own</b> GIPHY API key; the app has no shared key. Until you add one, the GIF picker on your tip page and the GIPHY option in your alert rules stay hidden.</p>
<details class="help"><summary>How to get a free GIPHY key (about 2 minutes)</summary>
<ol class="muted small"><li>Go to <a href="https://developers.giphy.com/dashboard/" target="_blank" rel="noopener noreferrer">developers.giphy.com</a> and sign in or create a free account.</li>
<li>On the Developer Dashboard click <b>Create an API Key</b> (if asked, pick the <b>API</b> option, not SDK) and give it a name, e.g. "My tip page".</li>
<li>Copy the key and paste it below.</li></ol>
<p class="muted small">New keys are beta keys, limited to about 100 requests per hour shared by all your viewers. That is enough for a small stream. Higher limits need "Upgrade to Production" on the same dashboard (reviewed by GIPHY, paid). The key is public by design: GIPHY requires searches and GIF loads to happen in the browser, so viewers of your tip page and overlay can see it. It is never logged.</p></details>
<label class="check"><input type="checkbox" name="gifs_enabled" value="1"${checked(p.gifs_enabled)}>Donors may attach a GIF to their tip (it plays in the alert)</label>
<label>Your GIPHY API key<input name="giphy_key" maxlength="64" value="${esc(p.giphy_key)}" autocomplete="off" spellcheck="false" placeholder="paste your key"></label>
<label>Content rating<select name="giphy_rating">${GIPHY_RATINGS.map((r) => `<option value="${r}"${p.giphy_rating === r ? ' selected' : ''}>${r.toUpperCase()}</option>`).join('')}</select></label>

<button type="submit">Save GIPHY</button></form></section>`;
}

// Alert style: theme, animation, duration, sound and amount tiers, with a live preview + "Send test alert"
function styleCard({ csrf, style, library, currency }) {
  const S = require('./alert-style');
  const st = S.normalize(style);
  const sounds = library.filter((m) => m.kind === 'sound');
  const images = library.filter((m) => m.kind === 'image');
  const visOpts = (cur, inherit) => `${inherit ? `<option value=""${!cur ? ' selected' : ''}>Same as default</option>` : ''}<optgroup label="Built-in">${Object.entries(S.VISUALS).map(([k, l]) => `<option value="${esc(k)}" data-url="${k.startsWith('lib:') ? `/static/am-${esc(k.slice(4))}.svg` : ''}"${k === cur ? ' selected' : ''}>${esc(l)}</option>`).join('')}</optgroup>${images.length ? `<optgroup label="Your uploads">${images.map((m) => `<option value="media:${esc(m.id)}" data-url="/media/${esc(m.id)}" data-mime="${esc(m.mime)}"${cur === 'media:' + m.id ? ' selected' : ''}>${esc(mediaLabel(m))}</option>`).join('')}</optgroup>` : ''}`;
  const soundOptsInh = (cur) => `<option value=""${!cur ? ' selected' : ''}>Same as default</option>${soundOpts(cur)}`;
  const opts = (set, cur) => Object.entries(set).map(([k, l]) => `<option value="${esc(k)}"${k === cur ? ' selected' : ''}>${esc(l)}</option>`).join('');
  const soundOpts = (cur) => `<optgroup label="Built-in">${opts(S.SOUNDS, cur)}</optgroup>${sounds.length ? `<optgroup label="Your uploads">${sounds.map((m) => `<option value="media:${esc(m.id)}" data-url="/media/${esc(m.id)}"${cur === 'media:' + m.id ? ' selected' : ''}>${esc(mediaLabel(m))}</option>`).join('')}</optgroup>` : ''}`;
  const themes = Object.entries(S.THEMES).map(([k, l]) => `<label class="th-tile${k === st.theme ? ' on' : ''}"><input type="radio" name="theme" value="${k}"${k === st.theme ? ' checked' : ''}><span class="th-sw ab theme-${k}"><span class="donor">Aa</span> <span class="amount">$5</span></span><span>${esc(l)}</span></label>`).join('');
  const tiers = [];
  for (let i = 0; i < S.MAX_TIERS; i++) {
    const t = st.tiers[i] || { min: '', theme: i === 0 ? 'royal' : 'fire', animation: 'pop', sound: 'fanfare', size: i === 0 ? 'big' : 'huge', duration_ms: null };
    const open = !!st.tiers[i] || (i === 0 && !st.tiers.length);
    tiers.push(`<div class="tier${open ? '' : ' tier-hidden'}" data-tier="${i}"><div class="tier-head"><b>Tier ${i + 1}</b><button type="button" class="ghost small" data-tier-clear="${i}">Clear</button></div>
<div class="tier-grid"><label>Tips from (${esc(currency)})<input type="number" name="tier_min_${i}" min="0.01" step="0.01" value="${esc(t.min)}" placeholder="e.g. ${[10, 25, 50, 100, 250][i]}"></label>
<label>Theme<select name="tier_theme_${i}">${opts(S.THEMES, t.theme)}</select></label>
<label>Animation<select name="tier_animation_${i}">${opts(S.ANIMATIONS, t.animation)}</select></label>
<label>Sound<select name="tier_sound_${i}" data-sound>${soundOpts(t.sound)}</select></label>
<label>GIF / image<select name="tier_visual_${i}" data-visual>${visOpts(t.visual || '', true)}</select></label>
<label>Size<select name="tier_size_${i}">${opts(S.SIZES, t.size)}</select></label>
<label>Seconds<input type="number" name="tier_duration_${i}" min="2" max="30" step="0.5" value="${t.duration_ms ? t.duration_ms / 1000 : ''}" placeholder="same"></label></div></div>`);
  }
  return `<section class="card" id="style"><div class="card-head"><h2>Alert style</h2><span class="muted inline" id="style-result" role="status" aria-live="polite"></span></div>
<p class="muted">How every alert looks and sounds (custom alert rules below still win when they match). Bigger tips can get their own look with tiers.</p>
<div class="st-wrap"><form method="post" action="/settings/alert-style" id="style-form" class="st-form">${hidden(csrf)}
<span class="field-label">Theme</span><div class="th-tiles">${themes}</div>
<div class="grid3"><label>Animation<select name="animation">${opts(S.ANIMATIONS, st.animation)}</select></label>
<label>On screen (seconds)<input type="number" name="duration_s" min="2" max="30" step="0.5" value="${st.duration_ms / 1000}"></label>
<label>Volume<input type="range" name="volume" min="0" max="100" value="${st.volume}"></label></div>
<div class="grid2"><label>Sound<select name="sound" data-sound>${soundOpts(st.sound)}</select></label>
<div><span class="field-label">Upload a sound</span><input type="file" accept="audio/mpeg,audio/ogg,audio/wav" data-upload="sound" data-reload="1" aria-label="Upload alert sound"><small class="muted">MP3, OGG or WAV, max 1 MB. <span class="upload-status" data-status-for="sound"></span></small></div></div>
<div class="grid2"><label>GIF / image<select name="visual" data-visual>${visOpts(st.visual, false)}</select></label>
<div><span class="field-label">Upload a GIF / image / clip</span><input type="file" accept="image/gif,image/png,image/webp,image/jpeg,video/mp4,video/webm" data-upload="image" data-reload="1" aria-label="Upload alert GIF or image"><small class="muted">GIF, PNG, WebP or JPG (max 5 MB), MP4/WebM clip (max 20 MB, 15 s). <span class="upload-status" data-status-for="image"></span></small></div></div>
<details class="adv dtypes"${Object.keys(st.types).length ? ' open' : ''}><summary>Per donation type <small class="muted">${Object.keys(st.types).length ? Object.keys(st.types).length + ' customized' : 'own GIF and sound for Rants, Super Chats, KICKs, Bits'}</small></summary>
<p class="muted">Each donation type can have its own GIF and sound. Amount tiers below still apply on top.</p>
<div class="dt-grid">${Object.entries(S.DON_TYPES).map(([k, l]) => { const t = st.types[k] || {}; return `<div class="dt-row" data-dtype="${k}"><b>${esc(l)}</b><label>GIF / image<select name="type_visual_${k}" data-visual>${visOpts(t.visual || '', true)}</select></label><label>Sound<select name="type_sound_${k}" data-sound>${soundOptsInh(t.sound || '')}</select></label></div>`; }).join('')}</div></details>
<details class="adv tiers"${st.tiers.length ? ' open' : ''}><summary>Amount tiers <small class="muted">${st.tiers.length ? st.tiers.length + ' set' : 'bigger alerts for bigger tips'}</small></summary>
<p class="muted">The highest tier that fits wins. Leave "Tips from" empty to turn a tier off.</p>${tiers.join('')}
<button type="button" class="secondary small" id="tier-add">+ Add tier</button></details>
<div class="row-actions"><button type="submit">Save style</button></div></form>
<div class="st-side"><div class="st-stage" id="st-stage" aria-label="Live preview"><div class="ab" id="st-card"><div class="media st-vis" id="st-vis" hidden></div><div class="head"><span class="donor">TestDonor</span> tipped <span class="amount" id="st-amt">$5.00</span></div><div class="sub">test · preview</div><div class="msg">Great stream, keep it up!</div></div></div>
<div class="st-ctl"><label class="inline-label">Preview as<select id="st-type">${Object.entries(S.DON_TYPES).map(([k, l]) => `<option value="${k}">${esc(l.replace(/ \(.*\)/, ''))}</option>`).join('')}</select></label><label class="inline-label">Preview amount<input type="number" id="st-amount" min="1" step="1" value="5" data-currency="${esc(currency)}"></label>
<button type="button" class="secondary" id="st-play">&#9654; Replay preview</button>
<button type="button" id="st-test">Send test alert</button></div>
<p class="muted small">"Send test alert" shows it on your overlay in OBS (save first).</p></div></div></section>`;
}

function alertsPage({ viewerWidget = null, widgetPanels = null, viewerWidgetHtml = '', safetyHtml = '', goal = null, studioLayout, alertStyle, currency = 'USD', user, csrf, rules, edit, giphy, library = [], error, flash, overlays, overlayUrl, settings, kickAlerts, profile, maxLen }) {
  const h = hidden(csrf);
  const r = edit || { event_type: 'tip', min_amount: 0, name: '', template: '{donor} tipped {amount}!', tts: 1, voice: '', duration_ms: 6000, text_color: '#ffffff', bg_color: '#14141e', accent_color: '#8b5cf6', font: 'system', sound_media: null, image_media: null, giphy_id: '', video_sound: 0, enabled: 1 };
  const imageSource = r.image_media ? 'upload' : r.giphy_id && giphy ? 'giphy' : 'none';
  const byId = Object.fromEntries(library.map((m) => [m.id, m]));
  const libSelect = (kind, target, cur, label) => {
    const items = library.filter((m) => m.kind === kind);
    return `<label class="inline-label">${label}<select data-library="${kind}" data-target="${target}"><option value="">-</option>${items.map((m) =>
      `<option value="${esc(m.id)}" data-url="/media/${esc(m.id)}" data-mime="${esc(m.mime)}"${m.id === cur ? ' selected' : ''}>${esc(mediaLabel(m))}</option>`).join('')}</select></label>`;
  };
  const opt = (v, cur, label) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(label)}</option>`;
  const list = rules.length ? `<table class="rules"><thead><tr><th>Event</th><th>From</th><th>Text</th><th>Media</th><th></th></tr></thead><tbody>${rules.map((x) =>
    `<tr${x.enabled ? '' : ' class="disabled"'}><td>${esc(EVENT_LABELS[x.event_type] || x.event_type)}${x.name ? `<br><small class="muted">${esc(x.name)}</small>` : ''}</td><td>${x.event_type === 'kicks' || x.event_type === 'gift_sub' ? Math.round(x.min_amount) : Number(x.min_amount).toFixed(2)}</td><td>${esc(x.template)}</td>
<td>${[x.sound_media && 'sound', x.image_media && (byId[x.image_media] && byId[x.image_media].mime.startsWith('video/') ? 'video' : 'image'), x.giphy_id && 'GIF', x.tts && 'TTS'].filter(Boolean).join(', ') || '-'}</td>
<td class="actions"><a class="btn secondary small" href="/alerts?edit=${x.id}#editor">Edit</a>
<button type="button" class="secondary small" data-preview="${x.id}">Preview on overlay</button>
<form method="post" action="/settings/alerts/delete" class="inline" data-confirm="Delete this alert rule?">${h}<input type="hidden" name="id" value="${x.id}"><button class="danger small" type="submit">Delete</button></form></td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No custom alerts yet: every event uses the default card. Create a rule below.</p>';
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<div class="page-head"><div><h1>Alerts</h1><p class="muted">Everything your alert overlay shows: which events pop up, how they look and sound, and where to test them.</p></div>
<a class="btn" href="#rule-form">${edit ? 'Edit rule' : 'New custom alert'}</a></div>
<div class="alerts-top">${overlayCard({ csrf, overlayUrl, overlays })}${defaultsCard({ csrf, s: settings, maxLen })}</div>
<section class="card" id="ovc"><div class="card-head"><h2>Overlay controls</h2><span class="muted small">Live on stream, no OBS refresh</span></div><div data-ovc data-base="/api/overlay"></div></section>
${layoutCard({ layout: studioLayout, goal, viewerWidget })}
${widgetPanels ? widgetsCard(widgetPanels) : viewerWidgetHtml}
${styleCard({ csrf, style: alertStyle, library, currency })}
${typesCard({ csrf, rules, kickAlerts })}
<section class="card" id="rules"><h2>Custom alerts <small class="muted inline">media, sound, TTS and duration per type</small></h2>
<p class="muted">For each event, the overlay uses the enabled rule with the <b>highest minimum amount</b> that the event reaches. <span id="preview-result"></span></p>
${list}</section>
<section class="card" id="editor"><h2>${edit ? 'Edit rule' : 'New rule'}</h2>
<form method="post" action="/settings/alerts" id="rule-form">${h}${edit ? `<input type="hidden" name="id" value="${edit.id}">` : ''}
<div class="grid3"><label>Event<select name="event_type">${EVENT_TYPES.map((t) => opt(t, r.event_type, EVENT_LABELS[t])).join('')}</select></label>
<label>Minimum amount<input type="number" name="min_amount" min="0" max="100000" step="0.01" value="${esc(r.min_amount)}"><small>Tips and rants: money. Kick KICKs: number of KICKs. Gifted subs: number of subs. Raids: number of viewers. Follows and subs: leave 0.</small></label>
<label>Name (optional)<input name="name" maxlength="40" value="${esc(r.name)}"></label></div>
<label>Text template<input name="template" maxlength="200" required value="${esc(r.template)}"><small>Placeholders: {donor} (or {name}) {amount} {currency} {message} {platform} {source} {type} {count}. {amount} reads "$5.00", "500 KICKs", "5 subs" or "3 months" depending on the event; e.g. "{donor} sent {amount}!" or "{donor} followed!". The donor's message is shown below the text.</small></label>
<div class="grid3"><label class="check"><input type="checkbox" name="tts" value="1"${checked(r.tts)}>Read aloud (TTS)</label>
<label>Voice (part of the name, empty = default)<input name="voice" maxlength="64" value="${esc(r.voice)}"></label>
<label>Duration (ms)<input type="number" name="duration_ms" min="1000" max="60000" step="500" value="${esc(r.duration_ms)}"></label></div>
<div class="grid4"><label>Text color<input type="color" name="text_color" value="${esc(r.text_color)}"></label>
<label>Background<input type="color" name="bg_color" value="${esc(r.bg_color)}"></label>
<label>Accent<input type="color" name="accent_color" value="${esc(r.accent_color)}"></label>
<label>Font<select name="font">${Object.keys(FONTS).map((f) => opt(f, r.font, f)).join('')}</select></label></div>
<h3>Sound</h3>
<input type="hidden" name="sound_media" id="sound-media" value="${esc(r.sound_media || '')}">
<div class="media-row"><span id="sound-current" class="muted">${r.sound_media ? `<audio controls preload="none" src="/media/${esc(r.sound_media)}"></audio>` : 'none'}</span>
${libSelect('sound', 'sound-media', r.sound_media, 'From library')}
<input type="file" accept="audio/mpeg,audio/ogg,audio/wav,.mp3,.ogg,.wav" data-upload="sound" data-target="sound-media" aria-label="Upload sound">
<button type="button" class="secondary small" data-clear="sound-media">No sound</button>
<small class="muted">MP3, OGG or WAV, max ${Math.round(KINDS.sound.max / 1024)} KB.</small><span class="upload-status muted" data-status-for="sound"></span></div>
<h3>Image, video or GIF</h3>
<div class="radios"><label class="check"><input type="radio" name="image_source" value="none"${checked(imageSource === 'none')}>None</label>
<label class="check"><input type="radio" name="image_source" value="upload"${checked(imageSource === 'upload')}>Uploaded image or video</label>
${giphy ? `<label class="check"><input type="radio" name="image_source" value="giphy"${checked(imageSource === 'giphy')}>GIPHY GIF</label>` : ''}</div>
${giphy ? '' : `<p class="muted small">GIPHY GIFs are hidden because you have no GIPHY key. Add your own free key under <a href="#giphy-card">GIFs (GIPHY)</a> below.${r.giphy_id ? ' This rule still has a GIF id saved; it is dropped when you save.' : ''}</p>`}
<input type="hidden" name="image_media" id="image-media" value="${esc(r.image_media || '')}">
<div class="media-row"><span id="image-current">${previewFor(byId[r.image_media], r.image_media)}</span>
${libSelect('image', 'image-media', r.image_media, 'From library')}
<input type="file" accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,.mp4,.webm" data-upload="image" data-target="image-media" aria-label="Upload image or video">
<small class="muted">PNG, JPEG, GIF or WEBP up to ${KINDS.image.maxByGroup.image / 1048576} MB, or an MP4/WebM video up to ${KINDS.image.maxByGroup.video / 1048576} MB and ${MAX_VIDEO_MS / 1000} s. Manage files in <a href="/settings/media">Media</a>.</small><span class="upload-status muted" data-status-for="image"></span></div>
<label class="check"><input type="checkbox" name="video_sound" value="1"${checked(r.video_sound)}>Play the video's own sound (otherwise muted; muted videos loop, videos with sound play once)</label>
${giphy ? `<input type="hidden" name="giphy_id" id="giphy-id" value="${esc(r.giphy_id)}">${giphyPicker({ key: giphy.key, rating: giphy.rating, target: 'giphy-id', initial: r.giphy_id, label: 'Choose GIF' })}` : ''}
<label class="check"><input type="checkbox" name="enabled" value="1"${checked(r.enabled)}>Enabled</label>
<button type="submit">${edit ? 'Save rule' : 'Create rule'}</button>${edit ? ' <a href="/alerts">Cancel</a>' : ''}</form></section>
${giphyCard({ csrf, p: profile || {} })}${safetyHtml}`;
  return layout({ title: 'Alerts', user, csrf, body, flash, wide: true, scripts: ['dashboard.js', 'uploads.js', 'giphy-picker.js', 'alerts-page.js', 'alert-sounds.js', 'alert-style.js', 'goal-bar.js', 'layout-editor.js', 'overlay-controls.js', 'goal-editor.js', 'widget-panels.js'], styles: ['alert-themes.css', 'chat-panel.css', 'viewer-widget.css', 'goal-bar.css', 'overlay-controls.css'] });
}

module.exports = { alertsPage, ALERT_TYPES: TYPES };
