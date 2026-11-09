'use strict';
// Decisions for in-app updates. No network and no GitHub token.
const crypto = require('crypto');
const fs = require('fs');

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

function sha512Base64(bytes) {
  return crypto.createHash('sha512').update(bytes).digest('base64');
}

function sha512File(file) {
  return sha512Base64(fs.readFileSync(file));
}

function checksumMatches(file, expected) {
  const actual = sha512File(file);
  return actual === expected;
}

function assertSha512(file, expected) {
  const actual = sha512File(file);
  if (actual !== expected) {
    const err = new Error('sha512 checksum mismatch. The downloaded file was rejected.');
    err.code = 'ERR_CHECKSUM_MISMATCH';
    throw err;
  }
  return actual;
}

function loopbackFeed(url) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null;
  return parsed.toString().replace(/\/$/, '');
}

// A check may run at launch and on a slow timer. It does not run while a send is live.
function mayCheck({ live }) {
  return live !== true;
}

// Restart only from an explicit click or a quit that is not in the middle of a send.
function mayApply({ live, downloaded, explicit }) {
  if (live) return { ok: false, action: 'wait', message: 'A send is live. End it before restarting. The update stays downloaded.' };
  if (!downloaded) return { ok: false, action: 'none', message: 'No update is downloaded.' };
  if (!explicit) return { ok: false, action: 'ready', message: 'Update ready — restart' };
  return { ok: true, action: 'restart', message: 'Update ready — restart' };
}

module.exports = {
  CHECK_EVERY_MS, sha512Base64, sha512File, checksumMatches, assertSha512, loopbackFeed, mayCheck, mayApply,
};
