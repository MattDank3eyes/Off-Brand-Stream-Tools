'use strict';
// Settings -> Alerts: custom alert rules list + editor. Escaped output, no inline scripts/styles.
const { esc, layout } = require('./views');
const { giphyPicker, hidden, checked } = require('./views-tips');
const { EVENT_LABELS, FONTS } = require('./rules');
const { EVENT_TYPES } = require('./events');
const { KINDS, MAX_VIDEO_MS } = require('./media');
const { mediaLabel, previewFor } = require('./views-media');

// ---------------- settings: custom alerts ----------------
function alertsPage({ user, csrf, rules, edit, giphy, library = [], error, flash, overlays }) {
  const h = hidden(csrf);
  const r = edit || { event_type: 'tip', min_amount: 0, name: '', template: '{donor} tipped {amount}!', tts: 1, voice: '', duration_ms: 6000, text_color: '#ffffff', bg_color: '#14141e', accent_color: '#53fc18', font: 'system', sound_media: null, image_media: null, giphy_id: '', video_sound: 0, enabled: 1 };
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
<td class="actions"><a href="/settings/alerts?edit=${x.id}">Edit</a>
<button type="button" class="secondary small" data-preview="${x.id}">Preview on overlay</button>
<form method="post" action="/settings/alerts/delete" class="inline" data-confirm="Delete this alert rule?">${h}<input type="hidden" name="id" value="${x.id}"><button class="danger small" type="submit">Delete</button></form></td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No custom alerts yet: every event uses the default card. Create a rule below.</p>';
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<section class="card"><h1>Custom alerts</h1>
<p class="muted">For each event, the overlay uses the enabled rule with the <b>highest minimum amount</b> that the event reaches. Overlays connected: <b>${overlays}</b>. <span id="preview-result"></span></p>
${list}</section>
<section class="card"><h2>${edit ? 'Edit rule' : 'New rule'}</h2>
<form method="post" action="/settings/alerts" id="rule-form">${h}${edit ? `<input type="hidden" name="id" value="${edit.id}">` : ''}
<div class="grid3"><label>Event<select name="event_type">${EVENT_TYPES.map((t) => opt(t, r.event_type, EVENT_LABELS[t])).join('')}</select></label>
<label>Minimum amount<input type="number" name="min_amount" min="0" max="100000" step="0.01" value="${esc(r.min_amount)}"><small>Tips and rants: money. Kick KICKs: number of KICKs. Gifted subs: number of subs. Follows and subs: leave 0.</small></label>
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
${giphy ? '' : `<p class="muted small">GIPHY GIFs are hidden because you have no GIPHY key. Add your own free key under <a href="/settings/profile#giphy">Profile &rarr; GIPHY</a>.${r.giphy_id ? ' This rule still has a GIF id saved; it is dropped when you save.' : ''}</p>`}
<input type="hidden" name="image_media" id="image-media" value="${esc(r.image_media || '')}">
<div class="media-row"><span id="image-current">${previewFor(byId[r.image_media], r.image_media)}</span>
${libSelect('image', 'image-media', r.image_media, 'From library')}
<input type="file" accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,.mp4,.webm" data-upload="image" data-target="image-media" aria-label="Upload image or video">
<small class="muted">PNG, JPEG, GIF or WEBP up to ${KINDS.image.maxByGroup.image / 1048576} MB, or an MP4/WebM video up to ${KINDS.image.maxByGroup.video / 1048576} MB and ${MAX_VIDEO_MS / 1000} s. Manage files in <a href="/settings/media">Media</a>.</small><span class="upload-status muted" data-status-for="image"></span></div>
<label class="check"><input type="checkbox" name="video_sound" value="1"${checked(r.video_sound)}>Play the video's own sound (otherwise muted; muted videos loop, videos with sound play once)</label>
${giphy ? `<input type="hidden" name="giphy_id" id="giphy-id" value="${esc(r.giphy_id)}">${giphyPicker({ key: giphy.key, rating: giphy.rating, target: 'giphy-id', initial: r.giphy_id, label: 'Choose GIF' })}` : ''}
<label class="check"><input type="checkbox" name="enabled" value="1"${checked(r.enabled)}>Enabled</label>
<button type="submit">${edit ? 'Save rule' : 'Create rule'}</button>${edit ? ' <a href="/settings/alerts">Cancel</a>' : ''}</form></section>`;
  return layout({ title: 'Alerts', user, csrf, body, flash, scripts: ['dashboard.js', 'uploads.js', 'giphy-picker.js'] });
}

module.exports = { alertsPage };
