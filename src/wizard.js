'use strict';
// First-run setup wizard (/setup): 1 connect platforms, 2 connect Stripe, 3 add the OBS overlay, 4 send a test alert.
// "Done" is derived from real state (same checks as the Settings checklist, src/onboarding.js); the wizard only stores
// which steps were skipped and whether it was finished (profiles.wizard). New sign-ups land here; Settings links back.
const H = require('./http');
const { layout, esc, copyRow } = require('./views');

const STEPS = [
  { id: 'platforms', title: 'Connect your platforms', short: 'Platforms' },
  { id: 'stripe', title: 'Get paid with Stripe', short: 'Payments' },
  { id: 'obs', title: 'Add your overlay to OBS', short: 'OBS overlay' },
  { id: 'test', title: 'Send a test alert', short: 'Test alert' },
];
const IDS = STEPS.map((s) => s.id);

function createWizard(ctx) {
  const { store, cfg, auth } = ctx;
  const stateOf = (u) => { const w = store.getProfile(u.id).wizard || {}; return { skipped: (Array.isArray(w.skipped) ? w.skipped : []).filter((x) => IDS.includes(x)), finished: !!w.finished }; };
  const save = (u, w) => store.updateProfile(u.id, { wizard: { skipped: [...new Set(w.skipped)], finished: !!w.finished } });

  function platforms(u) {
    const chat = ctx.chat;
    return [
      { id: 'kick', label: 'Kick', on: !!(chat && chat.chatStore.getKick(u.id)), avail: !!(chat && chat.cfg.kick.enabled), connect: '/settings/kick/connect', manual: '/settings#kick' },
      { id: 'rumble', label: 'Rumble', on: !!store.getIntegration(u.id, 'rumble'), avail: false, connect: null, manual: '/settings#rumble' },
      { id: 'twitch', label: 'Twitch', on: !!(ctx.twitchAuth && ctx.twitchAuth.account(u.id)), avail: !!(ctx.twitchAuth && ctx.twitchAuth.enabled()), connect: '/settings/twitch/connect', manual: '/settings#twitch' },
      { id: 'youtube', label: 'YouTube', on: !!(ctx.youtubeAuth && ctx.youtubeAuth.mode(u.id)), avail: !!(ctx.youtubeAuth && ctx.youtubeAuth.enabled()), connect: '/settings/youtube/connect', manual: '/settings#youtube' },
    ];
  }
  function status(u, base) {
    const list = ctx.onboarding.steps(u, base);
    const by = Object.fromEntries(list.map((s) => [s.id, s]));
    const plats = platforms(u);
    const SC = ctx.stripeConnect;
    return {
      plats,
      done: { platforms: plats.some((p) => p.on), stripe: !!(by.pay && by.pay.done), obs: !!(by.obs && by.obs.done), test: !!(by.test && by.test.done) },
      stripeConnect: !!(SC && SC.enabled()), stripeOn: !!(SC && SC.accountFor && SC.accountFor(u.id)),
    };
  }
  // where to go: ?step=, else the first step that is neither done nor skipped, else the summary
  function current(req, st, w) {
    const q = req.query.get('step');
    if (IDS.includes(q)) return q;
    if (q === 'done') return 'done';
    return IDS.find((id) => !st.done[id] && !w.skipped.includes(id)) || 'done';
  }

  function stepBody(id, u, st, base, h) {
    const t = u.overlay_token;
    if (id === 'platforms') {
      return `<p class="lead">Link the channels you stream on. Chat, alerts and stats from all of them land in one place.</p>
<div class="wz-plats">${st.plats.map((p) => `<div class="wz-plat${p.on ? ' on' : ''}"><span class="pi pi-${p.id}" aria-hidden="true"></span><b>${esc(p.label)}</b>
${p.on ? '<span class="pill ok">connected</span>' : p.avail ? `<form method="post" action="${p.connect}" class="inline">${h}<input type="hidden" name="back" value="setup"><button type="submit" class="small">Connect</button></form>`
    : `<a class="btn secondary small" href="${p.manual}">${p.id === 'rumble' ? 'Add API key' : 'Set up'}</a>`}</div>`).join('')}</div>
<p class="muted small">Rumble uses your Live Stream API key (Settings &rarr; Connected accounts). You can add more platforms any time.</p>`;
    }
    if (id === 'stripe') {
      return `<p class="lead">Viewers tip you by card on your tip page; the money goes straight to your own Stripe account and pops up as an alert.</p>
${st.done.stripe ? '<div class="wz-ok"><span class="pill ok">Payments ready</span> Tips can be paid on your page.</div>'
    : st.stripeConnect ? `<form method="post" action="/settings/stripe/connect">${h}<button type="submit" class="btn-stripe">Connect with Stripe</button></form><p class="muted small">Log in to (or create) your Stripe account and approve. No keys to copy.</p>`
      : '<a class="btn" href="/settings#payments">Set up payments</a><p class="muted small">Stripe keys or PayPal, in Settings &rarr; Payments.</p>'}`;
    }
    if (id === 'obs') {
      return `<p class="lead">Add one browser source to OBS and you get alerts, chat, your tip goal and recent events.</p>
<ol class="wz-steps"><li>OBS: <b>Sources</b> &rarr; <b>+</b> &rarr; <b>Browser</b></li><li>Paste this URL, width <b>1920</b>, height <b>1080</b></li><li>Click OK. This step ticks itself once the overlay connects.</li></ol>
${copyRow('wz-studio', `${base}/studio/${t}`, 'All-in-one overlay URL')}
<details class="adv"><summary>Prefer separate sources?</summary>${copyRow('wz-alert', `${base}/overlay/${t}`, 'Alert overlay URL')}${copyRow('wz-chat', `${base}/chat/${t}`, 'Chat overlay URL')}</details>
<p class="muted small">Keep these URLs private: anyone with them can show your alerts.</p>`;
    }
    if (id === 'test') {
      return `<p class="lead">Fire a test alert and watch it pop up in OBS. Test alerts never count toward stats or goals.</p>
<div class="row-actions"><button type="button" id="wz-test" data-amount="5">Send test alert</button><span class="muted" id="wz-test-out" role="status" aria-live="polite"></span></div>
<p class="muted small">Want it to look different? <a href="/alerts#style">Pick a theme, sound and animation</a>.</p>`;
    }
    return '';
  }

  function page(req, res, u) {
    const base = H.baseUrl(req, cfg);
    const w = stateOf(u); const st = status(u, base);
    const cur = current(req, st, w);
    const csrf = auth.csrfToken(req, res); const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
    const nDone = IDS.filter((id) => st.done[id]).length;
    const rail = STEPS.map((s, i) => { const state = st.done[s.id] ? 'done' : w.skipped.includes(s.id) ? 'skipped' : 'todo';
      return `<li class="wz-r ${state}${cur === s.id ? ' cur' : ''}"><a href="/setup?step=${s.id}"${cur === s.id ? ' aria-current="step"' : ''}><span class="wz-n">${state === 'done' ? '&#10003;' : i + 1}</span><span>${esc(s.short)}${state === 'skipped' ? ' <small>skipped</small>' : ''}</span></a></li>`; }).join('');
    let main;
    if (cur === 'done') {
      main = `<div class="wz-done"><div class="wz-badge" aria-hidden="true">&#10003;</div><h2>${nDone === IDS.length ? "You're all set!" : 'Setup saved'}</h2>
<p class="lead">${nDone}/${IDS.length} steps done.${w.skipped.length ? ' Skipped steps stay here: come back any time from Settings.' : ''}</p>
<div class="row-actions"><form method="post" action="/setup" class="inline">${h}<input type="hidden" name="action" value="finish"><button type="submit">Go to dashboard</button></form>
${IDS.filter((id) => !st.done[id]).map((id) => `<a class="btn secondary" href="/setup?step=${id}">${esc(STEPS.find((s) => s.id === id).short)}</a>`).join('')}</div></div>`;
    } else {
      const i = IDS.indexOf(cur); const s = STEPS[i];
      main = `<div class="wz-head"><span class="wz-kicker">Step ${i + 1} of ${IDS.length}</span><h2>${esc(s.title)}</h2>${st.done[cur] ? '<span class="pill ok">done</span>' : ''}</div>
${stepBody(cur, u, st, base, h)}
<form method="post" action="/setup" class="wz-nav">${h}<input type="hidden" name="step" value="${cur}">
${i > 0 ? '<button type="submit" name="action" value="back" class="ghost">&larr; Back</button>' : '<span></span>'}
<span class="wz-nav-r">${st.done[cur] ? '' : '<button type="submit" name="action" value="skip" class="secondary">Skip for now</button>'}<button type="submit" name="action" value="next">${i === IDS.length - 1 ? 'Finish' : st.done[cur] ? 'Next' : 'Continue'} &rarr;</button></span></form>`;
    }
    const body = `<div class="wz">${req.query.get('welcome') ? `<div class="flash ok" role="status">Welcome, ${esc(u.username)}! Four quick steps and you're live.</div>` : ''}
<div class="page-head"><div><h1>Set up your stream</h1><p class="muted">Progress saves automatically. Skip anything and come back later from Settings.</p></div>
<form method="post" action="/setup" class="inline">${h}<input type="hidden" name="action" value="exit"><button type="submit" class="ghost small">Exit setup</button></form></div>
<div class="wz-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${IDS.length}" aria-valuenow="${nDone}" aria-label="Setup progress"><span class="wzp-${nDone}"></span></div>
<div class="wz-grid"><ol class="wz-rail">${rail}</ol><section class="card wz-main">${main}</section></div></div>`;
    H.html(res, 200, layout({ title: 'Setup', user: u, csrf, body, scripts: ['dashboard.js', 'wizard.js'], styles: ['chat-panel.css'], active: 'settings' }));
  }

  ctx.addRoutes({
    'GET /setup'(req, res) { const u = ctx.requireUser(req, res); if (!u) return; page(req, res, u); },
    async 'POST /setup'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const w = stateOf(p.u); const step = IDS.includes(p.f.step) ? p.f.step : null; const a = String(p.f.action || '');
      const i = step ? IDS.indexOf(step) : -1;
      if (a === 'skip' && step) { w.skipped.push(step); save(p.u, w); return H.redirect(res, `/setup?step=${IDS[i + 1] || 'done'}`); }
      if (a === 'next' && step) { w.skipped = w.skipped.filter((x) => x !== step); if (!status(p.u, H.baseUrl(req, cfg)).done[step]) w.skipped.push(step); save(p.u, w); return H.redirect(res, `/setup?step=${IDS[i + 1] || 'done'}`); }
      if (a === 'back' && step) return H.redirect(res, `/setup?step=${IDS[Math.max(0, i - 1)]}`);
      if (a === 'finish' || a === 'exit') { w.finished = true; save(p.u, w); return H.redirect(res, '/dashboard'); }
      if (a === 'restart') { save(p.u, { skipped: [], finished: false }); return H.redirect(res, '/setup'); }
      H.redirect(res, '/setup');
    },
  });
  return { stateOf, status };
}
module.exports = { createWizard, STEPS };
