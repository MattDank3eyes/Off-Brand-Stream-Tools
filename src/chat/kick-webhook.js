'use strict';
// Kick webhook sender verification (https://docs.kick.com/events/webhook-security):
//   signed string = `${Kick-Event-Message-Id}.${Kick-Event-Message-Timestamp}.${raw body}`
//   signature     = base64(RSA PKCS#1 v1.5 / SHA-256) with Kick's private key, in Kick-Event-Signature
//   public key    = GET https://api.kick.com/public/v1/public-key -> { data: { public_key: "<PEM>" } }
// The key can rotate: it is cached, and re-fetched once when a signature fails (at most once per minute,
// so forged requests cannot turn this endpoint into a request amplifier against Kick).
const crypto = require('crypto');

function verifyKickSignature({ messageId, timestamp, rawBody, signature, publicKey }) {
  if (!messageId || !timestamp || !signature || !publicKey) return false;
  if (typeof signature !== 'string' || signature.length > 2048 || !/^[A-Za-z0-9+/=_-]+$/.test(signature)) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody == null ? '' : rawBody), 'utf8');
  const data = Buffer.concat([Buffer.from(`${messageId}.${timestamp}.`, 'utf8'), body]);
  try {
    return crypto.verify('sha256', data, { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(signature, 'base64'));
  } catch { return false; }
}

function createKeyCache({ fetchKey, ttlMs = 24 * 3600e3, minRefetchMs = 60e3, now = Date.now }) {
  let key = null; let fetchedAt = 0; let lastForced = -Infinity; let inflight = null;
  async function load() {
    if (!inflight) inflight = fetchKey().then((k) => { crypto.createPublicKey(k); key = k; fetchedAt = now(); return k; }).finally(() => { inflight = null; });
    return inflight;
  }
  return {
    async get() { if (!key || now() - fetchedAt > ttlMs) await load(); return key; },
    // verify with the cached key; on failure refetch (rate limited) and try once more
    async verify(parts) {
      let k;
      try { k = await this.get(); } catch (e) { const err = new Error('Kick public key unavailable: ' + e.message); err.keyUnavailable = true; throw err; }
      if (verifyKickSignature({ ...parts, publicKey: k })) return true;
      if (now() - lastForced < minRefetchMs) return false;
      lastForced = now();
      try { const fresh = await load(); return fresh !== k && verifyKickSignature({ ...parts, publicKey: fresh }); } catch { return false; }
    },
    set(k) { key = k; fetchedAt = now(); },
    get cached() { return key; },
  };
}

module.exports = { verifyKickSignature, createKeyCache };
