'use strict';
// Tiny synthetic media files for tests: just enough structure for the sniffers and duration parsers.
const box = (type, payload) => { const b = Buffer.alloc(8 + payload.length); b.writeUInt32BE(8 + payload.length, 0); b.write(type, 4, 'latin1'); payload.copy(b, 8); return b; };

// MP4: ftyp + moov/mvhd (v0 or v1) + mdat padding. durationMs = 0 -> unknown duration.
function mp4({ durationMs = 5000, timescale = 1000, brand = 'isom', compat = ['isom', 'avc1'], version = 0, pad = 64, fragmentMs = 0 } = {}) {
  const ftyp = box('ftyp', Buffer.concat([Buffer.from(brand, 'latin1'), Buffer.from([0, 0, 2, 0]), ...compat.map((c) => Buffer.from(c, 'latin1'))]));
  let mvhd;
  if (version === 1) {
    mvhd = Buffer.alloc(108); mvhd[0] = 1; mvhd.writeUInt32BE(timescale, 20); mvhd.writeBigUInt64BE(BigInt(Math.round(durationMs * timescale / 1000)), 24);
  } else {
    mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(timescale, 12); mvhd.writeUInt32BE(Math.round(durationMs * timescale / 1000), 16);
  }
  const kids = [box('mvhd', mvhd)];
  if (fragmentMs) { const mehd = Buffer.alloc(8); mehd.writeUInt32BE(Math.round(fragmentMs * timescale / 1000), 4); kids.push(box('mvex', box('mehd', mehd))); }
  return Buffer.concat([ftyp, box('moov', Buffer.concat(kids)), box('mdat', Buffer.alloc(pad, 7))]);
}

// WebM (EBML): header with DocType, Segment (unknown size) > Info > TimecodeScale + Duration (float64).
const vsize = (n) => (n < 127 ? Buffer.from([0x80 | n]) : Buffer.from([0x40 | (n >> 8), n & 0xff]));
const el = (idBytes, payload) => Buffer.concat([Buffer.from(idBytes), vsize(payload.length), payload]);
function webm({ durationMs = 4000, docType = 'webm', scale = 1000000, withDuration = true, pad = 64 } = {}) {
  const header = el([0x1a, 0x45, 0xdf, 0xa3], Buffer.concat([el([0x42, 0x86], Buffer.from([1])), el([0x42, 0x82], Buffer.from(docType, 'latin1'))]));
  const sc = Buffer.alloc(4); sc.writeUInt32BE(scale, 0);
  const dur = Buffer.alloc(8); dur.writeDoubleBE((durationMs * 1e6) / scale, 0);
  const info = el([0x15, 0x49, 0xa9, 0x66], Buffer.concat([el([0x2a, 0xd7, 0xb1], sc), ...(withDuration ? [el([0x44, 0x89], dur)] : [])]));
  const cluster = el([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(pad, 9));
  return Buffer.concat([header, Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), info, cluster]);
}

module.exports = { mp4, webm, box };
