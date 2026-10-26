'use strict';
// Tip completion shared by the PayPal capture path, the PayPal webhook and the Stripe webhook.
// A pending tip raises exactly one alert: store.completePendingTip() is an atomic status transition.
const { normalize } = require('./events');

function createTipService(ctx) {
  const { store, cr, cfg } = ctx;

  // opts.media: 'review' (default for media tips: park in the moderation queue), 'play' (approved) or 'drop' (rejected: alert without media)
  function completePending(userId, pending, { amount, currency, source, extIds = [], media = 'review' }) {
    const isMedia = pending.tip_type === 'media' && pending.media;
    // "Require approval" off: play right away (blocked words/channels were checked before payment)
    if (isMedia && media === 'review' && !require('./voices').voiceCfg(store.getProfile(userId)).media_approval) media = 'play';
    if (isMedia && media === 'review') {
      // remember the real amount/currency, then wait for the streamer
      if (!store.setPendingReview(userId, pending.id)) { store.markProcessed(userId, extIds); return { duplicate: true }; }
      store.markProcessed(userId, extIds);
      if (Number.isFinite(amount)) store.db.prepare('UPDATE pending_tips SET amount = ?, currency = ? WHERE id = ?').run(amount, currency || pending.currency, pending.id);
      return { ok: true, review: true };
    }
    if (!store.completePendingTip(userId, pending.id)) { store.markProcessed(userId, extIds); return { duplicate: true }; }
    store.markProcessed(userId, extIds);
    // covered platform fee: the charge was tip + fee; the alert, stats and goals use the tip amount only
    const fee = Number(pending.fee) > 0 ? Number(pending.fee) : 0;
    const paid = Number.isFinite(amount) ? amount : pending.amount;
    const tipAmount = fee && pending.fee_covered ? Math.round((paid - fee) * 100) / 100 : paid;
    const { event, error } = normalize({
      platform: 'any', source, event_type: 'tip', donor: pending.donor, message: pending.message, gif_id: pending.gif_id,
      amount: tipAmount, currency: currency || pending.currency,
    }, {}, cfg.maxMessageLen);
    if (error) return { error };
    if (fee) { event.fee = fee; event.fee_covered = !!pending.fee_covered; }
    if (pending.verified) event.verified = true;
    if (isMedia && media === 'play') {
      try {
        const m = JSON.parse(pending.media); const p = store.getProfile(userId);
        const max = require('./voices').voiceCfg(p).media_max_sec;
        event.media = { kind: m.kind, id: m.id, start: m.start || 0, seconds: max };
      } catch { /* ignore */ }
    }
    if (pending.tip_type === 'tts' && pending.voice && ctx.voices && ctx.chat && pending.message) {
      // synthesize first (a few seconds at most), then publish; on failure the overlay's own speech reads it
      ctx.voices.synthesize(userId, pending.voice, `${pending.donor} says: ${pending.message}`)
        .then((a) => { event.audio_url = ctx.chat.storeAudio(userId, a); event.voice_id = pending.voice; })
        .catch((e) => ctx.log && ctx.log.warn(`[voices] user ${userId} tip TTS failed: ${e.message}`))
        .finally(() => ctx.hub.publish(userId, event));
      return { ok: true, tts: true };
    }
    return { ok: true, ...ctx.hub.publish(userId, event) };
  }

  const readSecret = (userId, provider) => {
    const i = store.getIntegration(userId, provider);
    if (!i) return null;
    try { return cr.decrypt(i.secret_enc, `u${userId}:${provider}`); } catch { return ''; }   // '' = unreadable
  };
  // -> { clientId, secret, mode, webhookId } | null (not configured / unreadable)
  function paypalCreds(userId, profile = store.getProfile(userId)) {
    if (!profile.paypal_client_id) return null;
    const secret = readSecret(userId, 'paypal');
    if (!secret) return null;
    return { clientId: profile.paypal_client_id, secret, mode: profile.paypal_mode === 'live' ? 'live' : 'sandbox', webhookId: profile.paypal_webhook_id };
  }
  const stripeKey = (userId) => readSecret(userId, 'stripe_key') || null;

  return { completePending, paypalCreds, stripeKey, readSecret };
}
module.exports = { createTipService };
