'use strict';
// Uploaded media: type detection by magic bytes (the client's Content-Type is never trusted), per-kind size/type limits,
// video duration limit (parsed from the MP4 'mvhd' / WebM 'Info' header, no ffmpeg), per-user quota, and on-disk storage
// under DATA_DIR/media/u<userId>/<random id>. No SVG (scriptable) and no image decoding: dimensions are not checked.
const fs = require('fs');
const path = require('path');

const KB = 1024, MB = 1024 * 1024;
const IMAGE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const VIDEO = ['video/mp4', 'video/webm'];
const AUDIO = ['audio/mpeg', 'audio/ogg', 'audio/wav'];
const MAX_VIDEO_MS = 15000;
// "image" = an alert's visual: a picture or a short video clip. Limits per type group.
const KINDS = {
  avatar: { types: IMAGE, max: 1 * MB, label: 'Avatar' },
  banner: { types: IMAGE, max: 2 * MB, label: 'Banner' },
  bg: { types: IMAGE, max: 3 * MB, label: 'Background image' },
  image: { types: [...IMAGE, ...VIDEO], max: 20 * MB, maxByGroup: { image: 5 * MB, video: 20 * MB }, label: 'Alert image/video' },
  sound: { types: AUDIO, max: 1 * MB, label: 'Alert sound' },
};
const QUOTA = { files: 60, bytes: 100 * MB };
const group = (mime) => String(mime).split('/')[0];   // image | video | audio
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };

const ascii = (b, start, end) => b.subarray(start, end).toString('latin1');
// ISO-BMFF brands we accept as MP4 video. QuickTime ('qt  ') and HEIF/AVIF still images are refused.
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'mmp4', 'MSNV']);
const STILL_BRANDS = new Set(['heic', 'heix', 'hevc', 'mif1', 'msf1', 'avif', 'avis', 'qt  ']);

function mp4Brands(b) {
  if (b.length < 16 || ascii(b, 4, 8) !== 'ftyp') return null;
  const size = b.readUInt32BE(0);
  if (size < 16 || size > Math.min(b.length, 4096)) return null;
  const brands = [ascii(b, 8, 12)];
  for (let o = 16; o + 4 <= size; o += 4) brands.push(ascii(b, o, o + 4));
  return brands;
}

function sniff(b) {
  if (!Buffer.isBuffer(b) || b.length < 12) return null;
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(b, 0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(b, 0, 3) === 'ID3') return 'audio/mpeg';
  const brands = mp4Brands(b);
  if (brands) return !STILL_BRANDS.has(brands[0]) && brands.some((x) => MP4_BRANDS.has(x)) ? 'video/mp4' : null;
  if (b.readUInt32BE(0) === 0x1a45dfa3) return webmDocType(b) === 'webm' ? 'video/webm' : null;   // EBML; Matroska (.mkv) refused
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return 'audio/mpeg';   // MPEG audio frame sync, layer != reserved
  return null;
}

// ---- MP4: duration from moov/mvhd (or moov/mvex/mehd for fragmented files) ----
function* boxes(b, start, end) {
  let o = start;
  while (o + 8 <= end) {
    let size = b.readUInt32BE(o); const type = ascii(b, o + 4, o + 8); let hdr = 8;
    if (size === 1) { if (o + 16 > end) return; size = Number(b.readBigUInt64BE(o + 8)); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) { yield { type, start: o + hdr, end, truncated: true }; return; }
    yield { type, start: o + hdr, end: o + size };
    o += size;
  }
}
function mp4DurationMs(b) {
  for (const box of boxes(b, 0, b.length)) {
    if (box.type !== 'moov' || box.truncated) continue;
    let timescale = 0, duration = 0, fragment = 0;
    for (const c of boxes(b, box.start, box.end)) {
      if (c.type === 'mvhd' && c.end - c.start >= 20) {
        const v = b[c.start];
        if (v === 1 && c.end - c.start >= 32) { timescale = b.readUInt32BE(c.start + 20); duration = Number(b.readBigUInt64BE(c.start + 24)); }
        else if (v === 0) { timescale = b.readUInt32BE(c.start + 12); duration = b.readUInt32BE(c.start + 16); }
      } else if (c.type === 'mvex') {
        for (const m of boxes(b, c.start, c.end)) {
          if (m.type !== 'mehd' || m.end - m.start < 8) continue;
          fragment = b[m.start] === 1 && m.end - m.start >= 12 ? Number(b.readBigUInt64BE(m.start + 4)) : b.readUInt32BE(m.start + 4);
        }
      }
    }
    const d = duration && duration !== 0xffffffff ? duration : fragment;
    if (timescale > 0 && d > 0) return Math.round((d / timescale) * 1000);
    return null;
  }
  return null;
}

// ---- WebM (EBML): DocType from the header, duration from Segment/Info (TimecodeScale x Duration) ----
function vint(b, o, keepMarker) {
  if (o >= b.length) return null;
  const first = b[o]; let len = 1, mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  if (len > 8 || o + len > b.length) return null;
  let value = keepMarker ? first : first & (mask - 1); let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) { value = value * 256 + b[o + i]; if (b[o + i] !== 0xff) allOnes = false; }
  return { value, len, unknown: !keepMarker && allOnes };
}
function* ebml(b, start, end) {
  let o = start;
  while (o < end) {
    const id = vint(b, o, true); if (!id) return;
    const size = vint(b, o + id.len, false); if (!size) return;
    const dataStart = o + id.len + size.len;
    const dataEnd = size.unknown ? end : Math.min(end, dataStart + size.value);
    yield { id: id.value, start: dataStart, end: dataEnd, unknown: size.unknown };
    if (size.unknown) return;
    o = dataStart + size.value;
  }
}
function webmDocType(b) {
  for (const el of ebml(b, 0, Math.min(b.length, 4096))) {
    if (el.id !== 0x1a45dfa3) return null;
    for (const c of ebml(b, el.start, el.end)) if (c.id === 0x4282) return ascii(b, c.start, c.end).replace(/\0+$/, '');
    return null;
  }
  return null;
}
function webmDurationMs(b) {
  for (const el of ebml(b, 0, b.length)) {
    if (el.id !== 0x18538067) continue;   // Segment
    for (const c of ebml(b, el.start, el.end)) {
      if (c.id === 0x1f43b675) return null;   // Cluster before Info: give up
      if (c.id !== 0x1549a966) continue;      // Info
      let scale = 1000000, dur = null;
      for (const f of ebml(b, c.start, c.end)) {
        const n = f.end - f.start;
        if (f.id === 0x2ad7b1 && n >= 1 && n <= 8) { scale = 0; for (let i = f.start; i < f.end; i++) scale = scale * 256 + b[i]; }
        if (f.id === 0x4489) dur = n === 4 ? b.readFloatBE(f.start) : n === 8 ? b.readDoubleBE(f.start) : null;
      }
      return dur && Number.isFinite(dur) && dur > 0 && scale > 0 ? Math.round((dur * scale) / 1e6) : null;
    }
  }
  return null;
}

function videoDurationMs(mime, b) {
  try { return mime === 'video/mp4' ? mp4DurationMs(b) : mime === 'video/webm' ? webmDurationMs(b) : null; } catch { return null; }
}

const sizeLabel = (n) => (n >= MB ? `${Math.round(n / MB)} MB` : `${Math.round(n / KB)} KB`);
// -> { mime, durationMs } or { error, status }
function checkUpload(kind, data, usage) {
  const k = KINDS[kind];
  if (!k) return { error: 'unknown media kind', status: 400 };
  if (!data || !data.length) return { error: 'empty file', status: 400 };
  if (data.length > k.max) return { error: `${k.label} too large (max ${sizeLabel(k.max)})`, status: 413 };
  const mime = sniff(data);
  if (!mime || !k.types.includes(mime)) return { error: `${k.label}: allowed types are ${k.types.map((t) => EXT[t]).join(', ')}`, status: 415 };
  const gmax = k.maxByGroup && k.maxByGroup[group(mime)];
  if (gmax && data.length > gmax) return { error: `${group(mime) === 'video' ? 'Video' : 'Image'} too large (max ${sizeLabel(gmax)})`, status: 413 };
  let durationMs = null;
  if (group(mime) === 'video') {
    durationMs = videoDurationMs(mime, data);
    if (!durationMs) return { error: `Could not read the video's duration from its header. Re-export it (e.g. "ffmpeg -i in.${EXT[mime]} -c copy out.${EXT[mime]}"); browser recordings often lack it.`, status: 415 };
    if (durationMs > MAX_VIDEO_MS) return { error: `Video too long (${(durationMs / 1000).toFixed(1)} s; max ${MAX_VIDEO_MS / 1000} s)`, status: 413 };
  }
  if (usage && (usage.n >= QUOTA.files || usage.bytes + data.length > QUOTA.bytes)) return { error: `media quota reached (${QUOTA.files} files / ${QUOTA.bytes / MB} MB); delete files in Settings -> Media`, status: 413 };
  return { mime, durationMs };
}

// ---- per-user files under <dataDir>/media/u<id>/<mediaId> ----
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
function createMediaFiles(dataDir) {
  const root = path.join(dataDir, 'media');
  const fileFor = (userId, id) => {
    if (!Number.isInteger(userId) || !ID_RE.test(String(id))) throw new Error('bad media path');
    return path.join(root, `u${userId}`, String(id));
  };
  return {
    root,
    fileFor,
    write(userId, id, data) {
      const f = fileFor(userId, id);
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, f);
    },
    remove(userId, id) { try { fs.unlinkSync(fileFor(userId, id)); return true; } catch { return false; } },
    stat(userId, id) { try { return fs.statSync(fileFor(userId, id)); } catch { return null; } },
  };
}

module.exports = { sniff, checkUpload, videoDurationMs, createMediaFiles, KINDS, QUOTA, IMAGE, VIDEO, AUDIO, MAX_VIDEO_MS, EXT, group };
