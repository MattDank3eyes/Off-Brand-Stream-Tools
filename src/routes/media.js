'use strict';
// Uploaded media: raw-body upload API, public serving (/media/<id>, with HTTP Range for video), and the media library
// (Settings -> Media: list, preview, see where a file is used, delete unused files).
const fs = require('fs');
const H = require('../http');
const { checkUpload, KINDS, QUOTA } = require('../media');
const { mediaLibraryPage } = require('../views-media');
const { errorPage } = require('../views');

const MIN = 60e3;
const MAX_PARALLEL_UPLOADS = 4;   // bodies are buffered in memory (max 20 MB each) for sniffing/duration parsing
const FLASH = { deleted: 'File deleted.' };

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') { const n = Number(m[2]); if (!n) return 'invalid'; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (!(start <= end) || start >= size) return 'invalid';
  return { start, end };
}
const cleanName = (raw) => {
  let s = ''; try { s = decodeURIComponent(String(raw || '')); } catch { s = ''; }
  return s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069/\\]/g, '').trim().slice(0, 120);
};

module.exports = function mediaRoutes(ctx) {
  const { store, auth, limits, log, mediaFiles } = ctx;
  let uploading = 0;

  // delete row + file (callers check ownership/usage first)
  ctx.removeMedia = (userId, id) => {
    if (!id) return false;
    const ok = store.deleteMedia(userId, id);
    if (ok) mediaFiles.remove(userId, id);
    return ok;
  };

  // GET /media/<id>: public (unguessable id), type sniffed at upload. Streams the file; single byte ranges for <video>.
  ctx.addDynamic('GET', /^\/media\/([A-Za-z0-9_-]{16,64})$/, (req, res, m) => {
    const md = store.getMedia(m[1]);
    const st = md && mediaFiles.stat(md.user_id, md.id);
    if (!st) return H.json(res, 404, { error: 'not found' });
    const base = {
      ...H.SECURITY_HEADERS, 'Content-Type': md.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400',
      'Content-Disposition': 'inline', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox",
    };
    if (res._hsts) base['Strict-Transport-Security'] = 'max-age=31536000';
    const range = req.headers.range ? parseRange(req.headers.range, st.size) : null;
    if (range === 'invalid') { res.writeHead(416, { ...base, 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    const { start, end } = range || { start: 0, end: st.size - 1 };
    res.writeHead(range ? 206 : 200, { ...base, 'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}) });
    if (st.size === 0) return res.end();
    const stream = fs.createReadStream(mediaFiles.fileFor(md.user_id, md.id), { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });

  const back = (res, code) => H.redirect(res, `/settings/media?saved=${code}`);
  function renderLibrary(req, res, u, { status = 200, error, flash } = {}) {
    const items = store.listMedia(u.id), refs = store.mediaRefs(u.id), usage = store.mediaUsage(u.id);
    H.html(res, status, mediaLibraryPage({ user: u, csrf: auth.csrfToken(req, res), items, refs, usage, quota: QUOTA, error, flash }));
  }

  return {
    // Raw-body upload (no multipart parser): POST /api/media?kind=avatar|banner|sound|image, X-CSRF-Token,
    // optional X-File-Name (URL-encoded, display only). kind=image accepts pictures and short videos.
    async 'POST /api/media'(req, res) {
      const u = ctx.jsonGuard(req, res); if (!u) return;
      const kind = req.query.get('kind');
      const k = KINDS[kind];
      if (!k) return H.json(res, 400, { error: 'unknown media kind' });
      const r = limits.upload.hit('u' + u.id, 30, 10 * MIN);
      if (!r.ok) return H.json(res, 429, { error: 'too many uploads' }, { 'Retry-After': String(r.retryAfter) });
      const tooBig = () => H.json(res, 413, { error: `${k.label} too large (max ${Math.round(k.max / 1048576 * 10) / 10} MB)` });
      if (Number(req.headers['content-length']) > k.max) return tooBig();
      if (uploading >= MAX_PARALLEL_UPLOADS) return H.json(res, 503, { error: 'server busy, try again' }, { 'Retry-After': '5' });
      uploading++;
      let data;
      try { data = await H.readRaw(req, k.max); } catch (e) {
        if (e.status === 413) return tooBig();
        throw e;
      } finally { uploading--; }
      const prof = store.getProfile(u.id);
      const usage = store.mediaUsage(u.id);
      const replacing = PROFILE_KINDS.has(kind) && prof[`${kind}_media`] ? store.mediaMeta(prof[`${kind}_media`]) : null;
      if (replacing) { usage.n -= 1; usage.bytes -= replacing.size; }
      const c = checkUpload(kind, data, usage);
      if (c.error) return H.json(res, c.status, { error: c.error });
      const name = cleanName(req.headers['x-file-name']);
      const id = store.addMedia(u.id, { kind, mime: c.mime, size: data.length, durationMs: c.durationMs, name });
      try { mediaFiles.write(u.id, id, data); } catch (e) {
        store.deleteMedia(u.id, id);
        log.error(`[media] user ${u.id} write failed: ${e.code || e.message}`);
        return H.json(res, 500, { error: 'could not store the file' });
      }
      if (PROFILE_KINDS.has(kind)) {
        store.updateProfile(u.id, { [`${kind}_media`]: id });
        if (replacing) ctx.removeMedia(u.id, replacing.id);
      }
      H.json(res, 200, { ok: true, id, url: `/media/${id}`, mime: c.mime, size: data.length, duration_ms: c.durationMs, name });
    },

    // JSON list for the rule editor's "choose from library"
    'GET /api/media'(req, res) {
      const u = auth.currentUser(req);
      if (!u) return H.json(res, 401, { error: 'not logged in' });
      const kind = req.query.get('kind');
      const items = store.listMedia(u.id).filter((x) => !kind || x.kind === kind)
        .map((x) => ({ id: x.id, kind: x.kind, mime: x.mime, size: x.size, duration_ms: x.duration_ms, name: x.name, url: `/media/${x.id}` }));
      H.json(res, 200, { items });
    },

    'GET /settings/media'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      const c = req.query.get('saved');
      renderLibrary(req, res, u, { flash: FLASH[c] ? { text: FLASH[c] } : null });
    },
    async 'POST /settings/media/delete'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const md = store.mediaMeta(String(p.f.id || ''));
      if (!md || md.user_id !== p.u.id) return H.html(res, 404, errorPage(404, 'File not found.', p.u, auth.csrfToken(req, res)));
      const used = store.mediaRefs(p.u.id)[md.id];
      if (used) return renderLibrary(req, res, p.u, { status: 409, error: `This file is in use (${used.join(', ')}). Change those first.` });
      ctx.removeMedia(p.u.id, md.id);
      back(res, 'deleted');
    },
  };
};
const PROFILE_KINDS = new Set(['avatar', 'banner', 'bg']);
module.exports.parseRange = parseRange;
