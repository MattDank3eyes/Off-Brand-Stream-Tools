'use strict';
// Safety filters for alerts (tips, rants, subs, KICKs... everything shown on the overlay, tip page and stats):
// profanity + your own blocked words are masked (or the message hidden), links removed, bad donor names become
// "Anonymous". Applied once in hub.publish before the alert is stored, so overlay, TTS, tip page and stats all get the
// clean text. Settings: profiles.ui_prefs.safety; POST /settings/safety (owner, admin, mods, editors).
const H = require('./http');
const { filterProfanity, handleLinks } = require('./chat/tts/filter');

const DEF = { on: true, profanity: true, words: [], links: 'remove', names: true, action: 'mask' };
const CTRL = /[\u0000-\u001f\u007f]/g;
function safetyOf(prefs) {
  const s = (prefs && prefs.safety) || {};
  return { on: s.on !== false, profanity: s.profanity !== false, words: Array.isArray(s.words) ? s.words.filter((w) => typeof w === 'string').slice(0, 200) : [],
    links: s.links === 'keep' ? 'keep' : 'remove', names: s.names !== false, action: s.action === 'hide' ? 'hide' : 'mask' };
}
function wordsFrom(raw) {
  return [...new Set(String(raw || '').split(/[\n,]/).map((w) => w.replace(CTRL, '').trim().toLowerCase()).filter((w) => w.length >= 2 && w.length <= 40))].slice(0, 200);
}
// own blocked words: plain case-insensitive match anywhere (phrases allowed), then the profanity matcher
function maskOwn(text, words) {
  let hits = 0; let t = String(text);
  for (const w of words) { const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'); t = t.replace(re, () => { hits++; return '***'; }); }
  return { text: t, hits };
}
function clean(s, text) {
  if (!text || !s.on) return { text: text || '', hits: 0 };
  let hits = 0; let t = String(text);
  const own = maskOwn(t, s.words); t = own.text; hits += own.hits;
  if (s.profanity) { const r = filterProfanity(t, { extra: [], replacement: '***' }); t = r.text; hits += r.hits; }
  else { const r = filterProfanity(t, { extra: [], replacement: '***' }); if (r.slurs) { t = r.text; hits += r.hits; } }   // slurs are always masked
  if (s.links === 'remove') { const l = handleLinks(t, 'remove'); if (l.had) { t = l.text.replace(/\s{2,}/g, ' ').trim(); } }
  return { text: t, hits };
}
function apply(s, ev) {
  if (!s.on || !ev || ev.type === 'chat') return { ev, filtered: false };
  const out = { ...ev }; let filtered = false;
  if (out.message) { const r = clean(s, out.message); if (r.hits) { filtered = true; out.message = s.action === 'hide' ? '' : r.text; } else out.message = r.text; }
  if (s.names && out.donor) { const r0 = clean({ ...s, links: 'remove' }, out.donor); const r1 = clean({ ...s, links: 'remove' }, String(out.donor).replace(/[\d_.]+/g, ' ')); const r = r1.hits && !r0.hits ? r1 : r0; if (r.hits || r.text !== String(out.donor).trim()) { filtered = filtered || !!r.hits; out.donor = r.hits ? 'Anonymous' : r.text || 'Anonymous'; } }
  if (filtered) out.filtered = true;
  return { ev: out, filtered };
}

function installSafety(ctx) {
  const { store } = ctx;
  const get = (uid) => safetyOf((store.getProfile(uid) || {}).ui_prefs);
  ctx.addRoutes({
    async 'POST /settings/safety'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const f = p.f; const old = store.getProfile(p.u.id).ui_prefs || {};
      const next = { on: !!f.safety_on, profanity: !!f.profanity, words: wordsFrom(f.words), links: f.links === 'keep' ? 'keep' : 'remove', names: !!f.names, action: f.action === 'hide' ? 'hide' : 'mask' };
      store.updateProfile(p.u.id, { ui_prefs: { ...old, safety: next } });
      H.redirect(res, '/alerts?saved=safety_filters#safety');
    },
  });
  return { get, apply: (uid, ev) => apply(get(uid), ev).ev, test: (uid, text) => clean(get(uid), text) };
}
function card({ csrf, s, esc }) {
  const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const ck = (n, on, label, hint) => `<label class="sf-row"><input type="checkbox" name="${n}" value="1"${on ? ' checked' : ''}><span><b>${label}</b>${hint ? `<small class="muted">${hint}</small>` : ''}</span></label>`;
  return `<section class="card" id="safety"><div class="card-head"><h2>Safety filters</h2><span class="pill ${s.on ? 'ok' : 'warn'}">${s.on ? 'on' : 'off'}</span></div>
<p class="muted small">Cleans every alert before it reaches your overlay, text-to-speech, tip page and stats. Chat TTS has its own filters under Chat &amp; TTS.</p>
<form method="post" action="/settings/safety" class="sf-form">${h}
${ck('safety_on', s.on, 'Filter alerts', 'Tips, rants, subs, KICKs and every other alert')}
${ck('profanity', s.profanity, 'Mask profanity and slurs', 'Built-in list, catches l33t-speak and spaced-out letters')}
${ck('names', s.names, 'Check donor names too', 'A name that fails the filter shows as "Anonymous"')}
<label class="sf-field">Your blocked words or phrases <small class="muted">one per line or comma separated (up to 200)</small><textarea name="words" rows="3" maxlength="8000" placeholder="e.g. a rival's name, spoilers">${esc(s.words.join('\n'))}</textarea></label>
<div class="grid-2"><label class="sf-field">When a message matches<select name="action"><option value="mask"${s.action === 'mask' ? ' selected' : ''}>Mask the words (***)</option><option value="hide"${s.action === 'hide' ? ' selected' : ''}>Hide the whole message</option></select></label>
<label class="sf-field">Links in messages<select name="links"><option value="remove"${s.links === 'remove' ? ' selected' : ''}>Remove links</option><option value="keep"${s.links === 'keep' ? ' selected' : ''}>Keep links</option></select></label></div>
<div class="sf-actions"><button type="submit">Save safety filters</button></div></form></section>`;
}
module.exports = { installSafety, safetyOf, apply, clean, wordsFrom, card, DEF };
