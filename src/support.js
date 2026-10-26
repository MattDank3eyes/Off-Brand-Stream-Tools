'use strict';
// Public /support: what the project is, why support helps, preset amounts. The button goes to the platform owner's
// Stripe Payment Link (SUPPORT_URL, default below). External link only: no form posts, CSP unchanged.
const H = require('./http');
const { layout, esc } = require('./views');

const DEFAULT_SUPPORT_URL = 'https://buy.stripe.com/9B67sLfYibNq3odfa62kw01';
function supportUrl(env = process.env) {
  const v = String(env.SUPPORT_URL || '').trim();
  try { const u = new URL(v); if (u.protocol === 'https:') return u.toString(); } catch { /* default */ }
  return DEFAULT_SUPPORT_URL;
}

function supportPage({ user, csrf, url }) {
  const presets = [5, 10, 25, 50];
  const body = `<div class="support">
<section class="sp-hero"><span class="sp-kicker">Support the project</span><h1>Keep Off-Brand Stream Tools <span class="hl">independent</span></h1>
<p class="lead">One free toolkit for every platform you stream on: alerts, combined chat, TTS, overlays and tip pages for AntiSlave, Kick, Rumble, Twitch, X and YouTube. Built by a streamer, for streamers.</p>
<div class="sp-presets" role="group" aria-label="Suggested amounts">${presets.map((n, i) => `<a class="sp-preset${i === 1 ? ' on' : ''}" href="${esc(url)}" rel="noopener noreferrer" target="_blank">$${n}</a>`).join('')}</div>
<a class="btn sp-cta" href="${esc(url)}" rel="noopener noreferrer" target="_blank">&#9829; Support the project</a>
<p class="muted small">Secure checkout on Stripe. Choose any amount there. Thank you!</p></section>
<section class="sp-why"><div class="card"><h3>Servers &amp; bandwidth</h3><p class="muted">Overlays, chat relays and alerts run 24/7 for every streamer.</p></div>
<div class="card"><h3>New platforms</h3><p class="muted">Each integration (Rumble, Kick, AntiSlave&hellip;) takes real work to build and keep working.</p></div>
<div class="card"><h3>No ads, no lock-in</h3><p class="muted">Your tips go straight to your own Stripe or PayPal account. Support keeps it that way.</p></div></section></div>`;
  return layout({ title: 'Support the project', user, csrf, body });
}

function installSupport(ctx) {
  const url = supportUrl();
  ctx.supportUrl = url;
  ctx.addRoutes({ 'GET /support'(req, res) { H.html(res, 200, supportPage({ user: ctx.auth.currentUser(req), csrf: ctx.auth.csrfToken(req, res), url })); } });
}
module.exports = { installSupport, supportUrl, DEFAULT_SUPPORT_URL };
