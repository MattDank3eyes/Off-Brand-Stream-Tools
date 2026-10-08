'use strict';
// Setup checklist (Settings > Overlays & setup; the dashboard only shows a small "Finish setup" banner). Each step is derived from real state (no separate "tick" bookkeeping):
// overlay seen in OBS, Kick connected, Rumble key saved, Stripe or PayPal set up, GIPHY key, a test alert sent.
// The streamer can hide it (POST /onboarding/dismiss) and bring it back (/dashboard?onboarding=1).
const H = require('./http');

function createOnboarding(ctx) {
  const { store } = ctx;
  const db = store.db;
  const q = {
    dismiss: db.prepare('UPDATE user_settings SET onboarding_dismissed = ? WHERE user_id = ?'),
    seen: db.prepare('UPDATE user_settings SET overlay_seen = 1 WHERE user_id = ? AND overlay_seen = 0'),
    testTip: db.prepare('SELECT 1 FROM tips WHERE user_id = ? AND is_test = 1 LIMIT 1'),
  };

  function steps(u, base) {
    const s = store.getSettings(u.id);
    const chat = ctx.chat;
    const connected = ctx.hub.overlayCount(u.id) > 0 || (chat && chat.hub.count(u.id) > 0);
    if (connected && !s.overlay_seen) q.seen.run(u.id);
    const p = store.getProfile(u.id);
    const kickApp = chat ? chat.cfg.kick.enabled : false;
    const kick = chat ? !!chat.chatStore.getKick(u.id) : false;
    const relay = chat && ctx.cfg.local && chat.cfg.kick.relayUrl;
    const SC = ctx.stripeConnect; const sc = SC && SC.enabled();
    const stripe = !!store.getIntegration(u.id, 'stripe') || !!p.stripe_link || !!ctx.tips.stripeKey(u.id) || !!(SC && SC.accountFor(u.id));
    const paypal = !!ctx.tips.paypalCreds(u.id, p);
    const t = u.overlay_token;
    return [
      { id: 'obs', done: !!(s.overlay_seen || connected), title: 'Add the overlays to OBS',
        text: 'OBS: Sources > + > Browser. Alert overlay 1280x400, chat overlay 500x800, widgets as you like. Done once an overlay connects.',
        urls: [['Alert overlay', `${base}/overlay/${t}`], ['Chat overlay (also reads chat aloud)', `${base}/chat/${t}`], ['Viewer count', `${base}/widget/viewers/${t}`], ['Emote wall', `${base}/widget/emotes/${t}`]] },
      { id: 'kick', done: kick || !!relay, optional: true, title: 'Connect Kick', href: '/settings#kick',
        text: kick ? 'Connected.' : relay ? 'Receiving Kick through the cloud relay.' : kickApp ? 'Chat, follows, subs and KICKs via Kick\'s official API.' : 'Kick isn\'t set up on this server yet (the server admin has to register a Kick app first).' },
      { id: 'rumble', done: !!store.getIntegration(u.id, 'rumble'), optional: true, title: 'Add your Rumble Live Stream API key', href: '/settings#rumble',
        text: 'Rants become alerts; chat and viewer counts show in the chat overlay.' },
      { id: 'pay', done: stripe || paypal, optional: true, title: 'Set up Stripe or PayPal tips', href: '/settings#payments',
        text: (sc ? 'Settings > Payments: click "Connect with Stripe" (or use your own keys under Advanced). Tips go' : 'Settings > Payments: paste your own Stripe secret key, add the webhook and its signing secret (3 steps). Tips go') + ' straight to your Stripe or PayPal account' + (p.tip_enabled ? ` (tip page: ${base}/tip/${u.username})` : '') + '.' },
      { id: 'giphy', done: !!p.giphy_key, optional: true, title: 'Add a GIPHY API key (optional)', href: '/alerts#giphy-card',
        text: 'Lets tippers and alert rules show GIFs.' },
      { id: 'test', done: !!q.testTip.get(u.id), title: 'Send a test alert', href: '/dashboard#test-tip',
        text: 'Use "Send test tip" on the dashboard (More tab on phones) or the per-type tests on the Alerts tab, and watch it on your overlay.' },
    ];
  }

  // dashboard: only a small dismissible banner ("Finish setup in Settings (1/6)")
  function forDashboard(req, u, base) {
    const s = store.getSettings(u.id);
    const list = steps(u, base);
    const done = list.filter((x) => x.done).length;
    const show = req.query.get('onboarding') === '1' || (!s.onboarding_dismissed && done < list.length);
    return show ? { done, total: list.length, payDone: !!(list.find((x) => x.id === 'pay') || {}).done } : null;
  }
  // Settings > Overlays & setup: the full checklist with the overlay URLs, always shown
  function forSettings(u, base) {
    const list = steps(u, base);
    return { steps: list, done: list.filter((x) => x.done).length, total: list.length };
  }

  ctx.addRoutes({
    async 'POST /onboarding/dismiss'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      q.dismiss.run(p.f.action === 'show' ? 0 : 1, p.u.id);
      H.redirect(res, p.f.action === 'show' ? '/dashboard' : (p.f.back === 'settings' ? '/settings#setup' : '/dashboard'));
    },
  });
  return { steps, forDashboard, forSettings };
}

module.exports = { createOnboarding };
