'use strict';
// Public landing page at "/" for signed-out visitors (signed in -> /dashboard). Static HTML, strict CSP, no tracking.
function landingPage({ signupEnabled = true }) {
  const { esc, layout } = require('./views');
  const P = [['antislave', 'AntiSlave'], ['kick', 'Kick'], ['rumble', 'Rumble'], ['twitch', 'Twitch'], ['x', 'X'], ['youtube', 'YouTube']];
  const pills = P.map(([k, n]) => `<li class="lp-pf"><span class="pi pi-${k}" aria-hidden="true"></span>${esc(n)}</li>`).join('');
  const F = [
    ['Combined chat + TTS', 'Kick, Twitch, YouTube, Rumble and X chat in one feed. Read it aloud on stream with filters for profanity, links and spam.'],
    ['Tips that pop', 'Your own tip page with Stripe or PayPal straight to you. Rumble Rants, Kick subs and KICKs become overlay alerts too.'],
    ['Goals & leaderboards', 'Money, sub, follow or KICK goals, and a top-supporters board for this stream, week, month or all time.'],
    ['Chat commands bot', '!discord, !tip and your own commands, plus rotating timers. Replies as you, on every platform that allows it.'],
    ['One overlay URL', 'Alerts, chat box, goal, viewer count, emote wall and media share in a single OBS browser source.'],
    ['Team & safety', 'Invite mods and editors with exactly the access they need. Safety filters clean every alert before it plays.'],
  ];
  const feats = F.map(([t, d], i) => `<li class="lp-feat"><span class="lp-n">${String(i + 1).padStart(2, '0')}</span><h3>${esc(t)}</h3><p>${esc(d)}</p></li>`).join('');
  const cta = signupEnabled ? '<a class="btn lp-cta" href="/signup">Get started free</a><a class="btn secondary" href="/login">Log in</a>' : '<a class="btn lp-cta" href="/login">Log in</a>';
  const body = `<div class="lp">
<section class="lp-hero"><p class="lp-kicker"><span class="lp-dot" aria-hidden="true"></span>Free multistream tools</p>
<h1>Every platform.<br><span>One dashboard.</span></h1>
<p class="lp-sub">Chat, alerts, tips, goals and a chat bot for streamers who go live in more than one place. No subscription, and your tips go straight to you.</p>
<div class="lp-ctas">${cta}</div>
<ul class="lp-pfs" aria-label="Supported platforms">${pills}</ul></section>
<section class="lp-mock" aria-hidden="true"><div class="lp-win"><div class="lp-bar"><i></i><i></i><i></i></div>
<div class="lp-grid"><div class="lp-tile"><small>Tips today</small><b class="amber">$85.00</b></div><div class="lp-tile"><small>Viewers now</small><b>1,204</b></div><div class="lp-tile"><small>Chat messages</small><b>3,918</b></div>
<div class="lp-chat"><p><span class="pi pi-kick"></span><b>Maverick</b> that clutch was insane</p><p><span class="pi pi-youtube"></span><b>NeoGamer</b> !discord</p><p class="bot"><span class="pi pi-youtube"></span><b>you</b> Join the Discord: discord.gg/…</p><p><span class="pi pi-rumble"></span><b>Patriot88</b> sent a $10 Rant</p><p><span class="pi pi-twitch"></span><b>Sam_R</b> subscribed for 6 months</p></div>
<div class="lp-goal"><small>Sub goal</small><div class="lp-track"><i></i></div><small class="muted">38 / 50 subs</small></div></div></div></section>
<section class="lp-feats" aria-labelledby="lp-f"><h2 id="lp-f">Everything in one place</h2><ul>${feats}</ul></section>
<section class="lp-steps" aria-labelledby="lp-s"><h2 id="lp-s">Live in three steps</h2><ol><li><b>Sign up</b><span>with Kick, X or email.</span></li><li><b>Connect</b><span>your platforms and a payment provider.</span></li><li><b>Add one URL</b><span>to OBS as a browser source. Done.</span></li></ol></section>
<section class="lp-end"><h2>Ready when you go live.</h2><div class="lp-ctas">${cta}</div></section>
<footer class="lp-foot"><a href="/merch">Merch</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support the project</a></footer>
</div>`;
  return layout({ title: 'Multistream chat, alerts & tips', user: null, csrf: '', body, styles: ['landing.css'] });
}
module.exports = { landingPage };
