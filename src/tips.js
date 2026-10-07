'use strict';
// Tip completion shared by the PayPal capture path, the PayPal webhook and the Stripe webhook.
// A pending tip raises exactly one alert: store.completePendingTip() is an atomic status transition.
const { normalize } = require('./events');

function createTipService(ctx) {
  const { store, cr, cfg } = ctx;

  function completePending(userId, pending, { amount, currency, source, extIds = [] }) {
    if (!store.completePendingTip(userId, pending.id)) { store.markProcessed(userId, extIds); return { duplicate: true }; }
    store.markProcessed(userId, extIds);
    const { event, error } = normalize({
      platform: 'any', source, event_type: 'tip', donor: pending.donor, message: pending.message, gif_id: pending.gif_id,
      amount: Number.isFinite(amount) ? amount : pending.amount, currency: currency || pending.currency,
    }, {}, cfg.maxMessageLen);
    if (error) return { error };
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
