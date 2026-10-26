'use strict';
// Settings uploads: the file is sent as the raw request body (no multipart) to /api/media?kind=...;
// the server sniffs the type and enforces size/type/duration limits. Avatar/banner and the media library reload the page;
// in the rule editor, uploads (or a pick from the library select) fill a hidden field.
(function () {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  // preview node for an uploaded file (built with DOM APIs, never innerHTML)
  function previewNode(url, mime) {
    let n;
    if (/^video\//.test(mime)) { n = document.createElement('video'); n.muted = true; n.loop = true; n.autoplay = true; n.playsInline = true; n.className = 'thumb'; }
    else if (/^audio\//.test(mime)) { n = document.createElement('audio'); n.controls = true; }
    else { n = document.createElement('img'); n.className = 'thumb'; n.alt = ''; }
    n.src = url; return n;
  }
  function choose(kind, id, url, mime) {
    const target = document.getElementById(kind === 'sound' ? 'sound-media' : 'image-media');
    if (target) target.value = id;
    const cur = document.getElementById(kind === 'sound' ? 'sound-current' : 'image-current');
    if (cur) { if (id) cur.replaceChildren(previewNode(url, mime)); else cur.textContent = 'none'; }
    if (kind === 'image' && id) { const radio = document.querySelector('input[name=image_source][value=upload]'); if (radio) radio.checked = true; }
  }
  document.querySelectorAll('input[type=file][data-upload]').forEach((input) => input.addEventListener('change', async () => {
    const file = input.files && input.files[0]; if (!file) return;
    const kind = input.dataset.upload;
    const status = document.querySelector('[data-status-for="' + kind + '"]');
    const say = (t) => { if (status) status.textContent = t; };
    say('Uploading\u2026');
    try {
      const r = await fetch('/api/media?kind=' + encodeURIComponent(kind), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-CSRF-Token': csrf, 'X-File-Name': encodeURIComponent(file.name || '') }, body: file });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { say('Error: ' + (j.error || r.status)); input.value = ''; return; }
      if (kind === 'avatar' || kind === 'banner' || kind === 'bg' || input.dataset.reload) { location.reload(); return; }
      // add it to the "from library" list and select it
      const sel = document.querySelector('select[data-library="' + kind + '"]');
      if (sel) { const o = document.createElement('option'); o.value = j.id; o.dataset.url = j.url; o.dataset.mime = j.mime; o.textContent = (j.name || j.id.slice(0, 8)) + ' (new)'; sel.appendChild(o); sel.value = j.id; }
      choose(kind, j.id, j.url, j.mime);
      say('Uploaded to your media library. Save the rule to use it.');
    } catch (e) { say('Error: ' + e.message); }
  }));
  document.querySelectorAll('select[data-library]').forEach((sel) => sel.addEventListener('change', () => {
    const o = sel.selectedOptions[0];
    choose(sel.dataset.library, sel.value, o && o.dataset.url, o && o.dataset.mime);
  }));
  document.querySelectorAll('[data-clear]').forEach((b) => b.addEventListener('click', () => {
    const kind = b.dataset.clear === 'sound-media' ? 'sound' : 'image';
    choose(kind, '', '', '');
    const sel = document.querySelector('select[data-library="' + kind + '"]'); if (sel) sel.value = '';
  }));
  // "Preview on overlay"
  const out = document.getElementById('preview-result');
  document.querySelectorAll('[data-preview]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/alerts/preview', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ rule_id: Number(b.dataset.preview) }) });
      const j = await r.json();
      if (out) out.textContent = r.ok ? (j.delivered ? 'Preview sent to your overlay.' : 'No overlay is connected: open your overlay URL in OBS or a browser tab.') : 'Error: ' + (j.error || r.status);
    } catch (e) { if (out) out.textContent = 'Error: ' + e.message; }
  }));
})();
