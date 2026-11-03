'use strict';
// Event normalisation. Normalized shape: { platform, source, donor, amount, currency, message, event_type, gif_id }
const EVENT_TYPES = ['tip', 'rant', 'follow', 'sub', 'gift_sub', 'kicks', 'raid'];
// GIPHY ids are alphanumeric; "s:" marks a sticker (rendered as WEBP for transparency). Only the id is ever stored.
const GIF_ID_RE = /^(s:)?[A-Za-z0-9]{2,64}$/;
const validGifId = (v) => typeof v === 'string' && GIF_ID_RE.test(v);

function normalize(input, defaults = {}, maxMessageLen = 300) {
  const b = input && typeof input === 'object' ? input : {};
  const str = (v, max, fallback = '') =>
    (typeof v === 'string' || typeof v === 'number' ? String(v) : fallback).trim().slice(0, max);
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e7) return { error: 'amount must be a non-negative number' };
  const currency = str(b.currency, 3, defaults.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { error: 'currency must be a 3-letter code' };
  const type = EVENT_TYPES.includes(b.event_type) ? b.event_type : (defaults.event_type || 'tip');
  return {
    event: {
      platform: str(b.platform, 32, defaults.platform || 'unknown').toLowerCase(),
      source: str(b.source, 32, defaults.source || 'unknown').toLowerCase(),
      donor: str(b.donor, 64, 'Anonymous') || 'Anonymous',
      amount: Math.round(amount * 100) / 100,
      currency,
      message: str(b.message, maxMessageLen),
      event_type: type,
      gif_id: validGifId(b.gif_id) ? b.gif_id : '',
    },
  };
}
module.exports = { normalize, EVENT_TYPES, validGifId, GIF_ID_RE };
