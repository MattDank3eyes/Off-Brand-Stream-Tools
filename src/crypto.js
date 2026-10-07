'use strict';
// Crypto helpers: scrypt password hashing (per-user salt), AES-256-GCM secret box keyed from
// APP_SECRET via HKDF, HMAC for CSRF tokens, random tokens. Only node:crypto.
const crypto = require('crypto');

const b64 = (b) => Buffer.from(b).toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64');
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---- scrypt (async, concurrency-limited so a login burst cannot exhaust memory) ----
const MAX_N = 2 ** 20;
function createLimiter(max) {
  let active = 0; const waiters = [];
  return async (fn) => {
    if (active >= max) await new Promise((r) => waiters.push(r));
    active++;
    try { return await fn(); } finally { active--; const w = waiters.shift(); if (w) w(); }
  };
}
const scryptLimit = createLimiter(2);
function scryptAsync(password, salt, N, r, p, keylen) {
  return scryptLimit(() => new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 144 * N * r + 256 * r * p }, (e, k) => (e ? reject(e) : resolve(k)));
  }));
}

// Format: scrypt$N$r$p$<salt b64>$<hash b64>   (parameters travel with the hash so they can be raised later)
async function hashPassword(password, params) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password.normalize('NFKC'), salt, params.N, params.r, params.p, 32);
  return `scrypt$${params.N}$${params.r}$${params.p}$${b64(salt)}$${b64(key)}`;
}
async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  if (!Number.isInteger(N) || N < 16 || N > MAX_N || (N & (N - 1)) !== 0 || !(r >= 1 && r <= 32) || !(p >= 1 && p <= 16)) return false;
  const salt = unb64(parts[4]), want = unb64(parts[5]);
  if (want.length < 16) return false;
  const got = await scryptAsync(String(password).normalize('NFKC'), salt, N, r, p, want.length);
  return crypto.timingSafeEqual(got, want);
}

// ---- keys derived from APP_SECRET ----
function createCrypto(appSecret, scryptParams) {
  // the 'stream-alerts/v1' salt predates the project rename and must never change: stored keys would become unreadable
  const derive = (info) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(appSecret, 'utf8'), Buffer.from('stream-alerts/v1'), Buffer.from(info), 32));
  const boxKey = derive('secrets-aes-256-gcm');
  const csrfKey = derive('csrf-hmac');

  // Output: "v1:" + base64(iv[12] | tag[16] | ciphertext). `aad` binds the blob to its owner/field
  // (e.g. "u7:rumble"), so a ciphertext copied to another row/user fails to decrypt.
  function encrypt(plain, aad) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', boxKey, iv);
    c.setAAD(Buffer.from(String(aad)));
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return 'v1:' + b64(Buffer.concat([iv, c.getAuthTag(), ct]));
  }
  function decrypt(blob, aad) {
    if (typeof blob !== 'string' || !blob.startsWith('v1:')) throw new Error('unsupported secret format');
    const raw = unb64(blob.slice(3));
    if (raw.length < 29) throw new Error('corrupt secret');
    const d = crypto.createDecipheriv('aes-256-gcm', boxKey, raw.subarray(0, 12));
    d.setAAD(Buffer.from(String(aad)));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }
  const csrfFor = (identity) => crypto.createHmac('sha256', csrfKey).update('csrf|' + identity).digest('base64url');

  let dummy = null; // for constant-ish login time when the user does not exist
  return {
    encrypt, decrypt, csrfFor,
    hashPassword: (pw) => hashPassword(pw, scryptParams),
    verifyPassword,
    async burnPasswordCheck(pw) {
      if (!dummy) dummy = hashPassword('dummy-password-for-timing', scryptParams);
      await verifyPassword(pw, await dummy);
    },
  };
}

module.exports = { createCrypto, newToken, sha256hex, safeEqual, hashPassword, verifyPassword };
