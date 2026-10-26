'use strict';
// Settings -> Media: the user's uploaded files (images, videos, sounds, avatar/banner) with previews, usage and delete.
const { esc, layout } = require('./views');
const { KINDS, EXT, MAX_VIDEO_MS } = require('./media');

const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const typeLabel = (m) => `${(EXT[m.mime] || m.mime).toUpperCase()}${m.duration_ms ? ` ${(m.duration_ms / 1000).toFixed(1)} s` : ''}`;
const mediaLabel = (m) => `${m.name || m.id.slice(0, 8)} (${typeLabel(m)}, ${fmtSize(m.size)})`;
function previewFor(m, id) {
  if (!id) return '';
  const url = `/media/${esc(id)}`;
  if (m && m.mime.startsWith('video/')) return `<video class="thumb" src="${url}" muted loop autoplay playsinline preload="metadata"></video>`;
  if (m && m.mime.startsWith('audio/')) return `<audio controls preload="none" src="${url}"></audio>`;
  return `<img class="thumb" src="${url}" alt="">`;
}
const KIND_LABEL = { avatar: 'Avatar', banner: 'Banner', bg: 'Page background', image: 'Alert image/video', sound: 'Alert sound' };

function mediaLibraryPage({ user, csrf, items, refs, usage, quota, error, flash }) {
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const pct = Math.min(100, Math.round((usage.bytes / quota.bytes) * 100));
  const rows = items.length ? `<table class="media-lib"><thead><tr><th>Preview</th><th>File</th><th>Kind</th><th>Used by</th><th></th></tr></thead><tbody>${items.map((m) => {
    const used = refs[m.id];
    return `<tr><td>${previewFor(m, m.id)}</td><td>${esc(m.name || m.id.slice(0, 8))}<br><small class="muted">${esc(typeLabel(m))} &middot; ${fmtSize(m.size)} &middot; ${new Date(m.created_at).toISOString().slice(0, 10)}</small></td>
<td>${esc(KIND_LABEL[m.kind] || m.kind)}</td><td>${used ? used.map((u) => esc(u)).join('<br>') : '<span class="muted">unused</span>'}</td>
<td class="actions"><a href="/media/${esc(m.id)}" target="_blank" rel="noopener">Open</a>${used ? '' : ` <form method="post" action="/settings/media/delete" class="inline" data-confirm="Delete this file?">${h}<input type="hidden" name="id" value="${esc(m.id)}"><button class="danger small" type="submit">Delete</button></form>`}</td></tr>`;
  }).join('')}</tbody></table>` : '<p class="muted">No files yet.</p>';
  const body = `${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
<section class="card"><h1>Media library</h1>
<p>Using <b>${fmtSize(usage.bytes)}</b> of ${fmtSize(quota.bytes)} (${usage.n} of ${quota.files} files).</p>
<progress class="meter" max="100" value="${pct}" aria-label="${pct}% of your media quota used">${pct}%</progress>
<h2>Upload</h2>
<div class="media-row">
<label class="inline-label">Alert image or video<input type="file" accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,.mp4,.webm" data-upload="image" data-reload="1"></label>
<span class="upload-status muted" data-status-for="image"></span></div>
<div class="media-row">
<label class="inline-label">Alert sound<input type="file" accept="audio/mpeg,audio/ogg,audio/wav,.mp3,.ogg,.wav" data-upload="sound" data-reload="1"></label>
<span class="upload-status muted" data-status-for="sound"></span></div>
<p class="muted small">Images: PNG, JPEG, GIF, WEBP up to ${KINDS.image.maxByGroup.image / 1048576} MB. Videos: MP4 (H.264 recommended) or WebM, up to ${KINDS.image.maxByGroup.video / 1048576} MB and ${MAX_VIDEO_MS / 1000} s.
Sounds: MP3, OGG, WAV up to ${KINDS.sound.max / 1048576} MB. Types are checked from the file contents. Avatar and banner are uploaded under <a href="/settings/profile">Profile</a>.
Files in use by your profile or an alert rule can't be deleted until you change those.</p></section>
<section class="card"><h2>Your files</h2>${rows}</section>`;
  return layout({ title: 'Media', user, csrf, body, flash, scripts: ['dashboard.js', 'uploads.js'] });
}

module.exports = { mediaLibraryPage, mediaLabel, previewFor, fmtSize };
