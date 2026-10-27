'use strict';
// Hype moments: spots chat and tip spikes while you stream, then lists them after the stream as clip timestamps,
// with a short recap post to copy. Nothing is ever posted for you.
//  - A stream ("session") is continuous activity; 30 minutes of silence ends it.
//  - Chat spike: messages in the last 30 s >= max(8, 3x the average 30 s of the 5 minutes before).
//  - Tip spike: one tip/Super Chat/Rant >= $20, 3+ money alerts within 60 s, 5+ gifted subs at once, or a raid of 3+ alerts.
//  - Moments closer than 90 s merge into one (the stronger one wins). Timestamps are from the start of the session.
const H = require('./http');

const GAP_MS = 30 * 60e3, MERGE_MS = 90e3, WIN_MS = 30e3, BASE_MS = 5 * 60e3;
const NAMES = { kick: 'Kick', rumble: 'Rumble', twitch: 'Twitch', x: 'X', youtube: 'YouTube', test: 'Test' };
const PLAT_ORDER = ['kick', 'rumble', 'twitch', 'x', 'youtube'];

const hms = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0'); };
const dur = (ms) => { const m = Math.round(ms / 60e3); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const money = (n, cur = 'USD') => { try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, maximumFractionDigits: n % 1 ? 2 : 0 }).format(n); } catch { return n + ' ' + cur; } };

function createHype(ctx) {
  const { store } = ctx; const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS hype_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, start INTEGER NOT NULL, last INTEGER NOT NULL, msgs INTEGER NOT NULL DEFAULT 0, tips REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD', alerts INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS hype_sessions_user ON hype_sessions(user_id, start DESC);
CREATE TABLE IF NOT EXISTS hype_moments (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, score REAL NOT NULL, label TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hype_moments_session ON hype_moments(session_id, ts);`);
  const q = {
    last: db.prepare('SELECT * FROM hype_sessions WHERE user_id = ? ORDER BY start DESC LIMIT 1'),
    ins: db.prepare('INSERT INTO hype_sessions (user_id, start, last) VALUES (?, ?, ?)'),
    get: db.prepare('SELECT * FROM hype_sessions WHERE user_id = ? AND id = ?'),
    list: db.prepare('SELECT * FROM hype_sessions WHERE user_id = ? AND msgs + alerts > 0 ORDER BY start DESC LIMIT 20'),
    save: db.prepare('UPDATE hype_sessions SET last = ?, msgs = ?, tips = ?, currency = ?, alerts = ?, data = ? WHERE id = ?'),
    mIns: db.prepare('INSERT INTO hype_moments (session_id, ts, kind, score, label) VALUES (?, ?, ?, ?, ?)'),
    mUpd: db.prepare('UPDATE hype_moments SET ts = ?, kind = ?, score = ?, label = ? WHERE id = ?'),
    moments: db.prepare('SELECT * FROM hype_moments WHERE session_id = ? ORDER BY ts'),
  };
  const now = () => (ctx.now ? ctx.now() : Date.now());
  const live = new Map();   // uid -> runtime state of the open session

  function state(uid, t) {
    let s = live.get(uid);
    if (s && t - s.last <= GAP_MS) return s;
    if (s) flush(s);
    const row = q.last.get(uid);
    if (row && t - row.last <= GAP_MS) {
      let d = {}; try { d = JSON.parse(row.data) || {}; } catch { d = {}; }
      s = { uid, id: row.id, start: row.start, last: row.last, msgs: row.msgs, tips: row.tips, currency: row.currency, alerts: row.alerts, perMin: d.perMin || {}, plats: d.plats || {}, donors: d.donors || {}, chat: [], money: [], lastMoment: null };
    } else {
      const id = Number(q.ins.run(uid, t, t).lastInsertRowid);
      s = { uid, id, start: t, last: t, msgs: 0, tips: 0, currency: 'USD', alerts: 0, perMin: {}, plats: {}, donors: {}, chat: [], money: [], lastMoment: null };
    }
    live.set(uid, s); return s;
  }
  function flush(s) {
    const donors = Object.fromEntries(Object.entries(s.donors).sort((a, b) => b[1] - a[1]).slice(0, 20));
    q.save.run(s.last, s.msgs, Math.round(s.tips * 100) / 100, s.currency, s.alerts, JSON.stringify({ perMin: s.perMin, plats: s.plats, donors }), s.id); s.dirty = false;
  }
  function moment(s, t, kind, score, label) {
    const lm = s.lastMoment;
    if (lm && t - lm.ts < MERGE_MS) { if (score > lm.score) { q.mUpd.run(t, kind, score, label, lm.id); Object.assign(lm, { ts: t, kind, score, label }); } return lm; }
    const id = Number(q.mIns.run(s.id, t, kind, score, label).lastInsertRowid);
    s.lastMoment = { id, ts: t, kind, score, label }; return s.lastMoment;
  }
  function onChat(uid, msg) {
    if (!msg || msg.kind === 'event' || msg.platform === 'test') return null;
    const t = now(); const s = state(uid, t);
    s.last = t; s.msgs++; s.plats[msg.platform] = (s.plats[msg.platform] || 0) + 1;
    const minute = Math.floor((t - s.start) / 60e3); s.perMin[minute] = (s.perMin[minute] || 0) + 1;
    s.chat.push(t); while (s.chat.length && t - s.chat[0] > BASE_MS + WIN_MS) s.chat.shift();
    const recent = s.chat.filter((x) => t - x <= WIN_MS).length;
    const before = s.chat.length - recent; const span = Math.min(BASE_MS, Math.max(WIN_MS, (s.chat[0] ? t - WIN_MS - s.chat[0] : 0)));
    const base = before ? before / (span / WIN_MS) : 0;
    let out = null;
    if (recent >= Math.max(8, base * 3) && t - s.start > WIN_MS) out = moment(s, t, 'chat', recent / Math.max(1, base), `Chat exploded: ${recent} messages in 30 s`);
    s.dirty = true; if (s.msgs % 25 === 0) flush(s);
    return out;
  }
  function onAlert(uid, ev) {
    if (!ev || ev.platform === 'test' || ev.platform === 'preview' || ev.source === 'test' || ev.test) return null;
    const t = now(); const s = state(uid, t); s.last = t; s.alerts++;
    const amt = Number(ev.amount) || 0; const who = String(ev.donor || 'Someone').slice(0, 40);
    let out = null;
    if ((ev.event_type === 'tip' || ev.event_type === 'rant') && amt > 0) {
      s.tips += amt; s.currency = ev.currency || s.currency; s.donors[who] = (s.donors[who] || 0) + amt;
      s.money.push(t); while (s.money.length && t - s.money[0] > 60e3) s.money.shift();
      if (amt >= 20) out = moment(s, t, 'tip', amt / 5, `${who} tipped ${money(amt, ev.currency || 'USD')}`);
      else if (s.money.length >= 3) out = moment(s, t, 'tip', s.money.length, `Tip train: ${s.money.length} tips in a minute`);
    } else if (ev.event_type === 'gift_sub' && (Number(ev.count) || 0) >= 5) out = moment(s, t, 'subs', Number(ev.count), `${who} gifted ${ev.count} subs`);
    else if (ev.event_type === 'sub') { s.money.push(t); if (s.money.length >= 3) out = moment(s, t, 'subs', s.money.length, `Sub wave: ${s.money.length} in a minute`); }
    flush(s); return out;
  }
  const timer = setInterval(() => { for (const s of live.values()) if (s.dirty) { try { flush(s); } catch { /* ignore */ } } }, 30e3); if (timer.unref) timer.unref();

  function sessionView(uid, id) {
    const s0 = live.get(uid); if (s0 && s0.dirty) flush(s0);
    const row = id ? q.get.get(uid, id) : q.list.get(uid); if (!row) return null;
    let d = {}; try { d = JSON.parse(row.data) || {}; } catch { d = {}; }
    const moments = q.moments.all(row.id).map((m) => ({ ...m, at: hms(m.ts - row.start) }));
    return { ...row, perMin: d.perMin || {}, plats: d.plats || {}, donors: d.donors || {}, moments, length: row.last - row.start, open: now() - row.last <= GAP_MS };
  }
  function recapPost(v, channel) {
    const plats = PLAT_ORDER.filter((p) => v.plats[p]).map((p) => NAMES[p]);
    const best = [...v.moments].sort((a, b) => b.score - a.score)[0];
    const top = Object.entries(v.donors).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n);
    const lines = [`Stream recap: ${dur(v.length)} live${plats.length ? ' on ' + plats.join(', ') : ''} 🎮`];
    const bits = [`${v.msgs.toLocaleString('en-US')} chat messages`]; if (v.tips > 0) bits.push(`${money(v.tips, v.currency)} in tips`); if (v.moments.length) bits.push(`${v.moments.length} hype moment${v.moments.length === 1 ? '' : 's'}`);
    lines.push(bits.join(' · '));
    if (best) lines.push(`Best moment at ${best.at}: ${(/^(Chat|Tip|Sub) /.test(best.label) ? best.label.charAt(0).toLowerCase() + best.label.slice(1) : best.label)} 🔥`);
    if (top.length) lines.push(`Huge thanks to ${top.join(', ')} 💜`);
    if (channel) lines.push(`Next stream: offbrandstreamertools.stream/tip/${channel}`);
    return lines.join('\n');
  }

  const V = () => require('./views');
  function page(req, res, u) {
    const { esc, layout } = V(); const csrf = ctx.auth.csrfToken(req, res);
    const list = q.list.all(u.id); const sel = Number(req.query.get('s')) || (list[0] && list[0].id) || 0;
    const v = sel ? sessionView(u.id, sel) : null;
    const date = (ms) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    let main = '<section class="card hy-empty"><h2>No streams yet</h2><p class="muted">Go live with chat connected. Spikes in chat and tips show up here as clip timestamps, plus a recap post you can copy.</p></section>';
    if (v) {
      const mins = Math.max(1, Math.ceil(v.length / 60e3)); const vals = Array.from({ length: Math.min(mins, 600) }, (_, i) => v.perMin[i] || 0); const max = Math.max(1, ...vals);
      const W = 600, Hh = 80; const step = vals.length > 1 ? W / (vals.length - 1) : W;
      const pts = vals.map((n, i) => `${(i * step).toFixed(1)},${(Hh - (n / max) * (Hh - 6) - 3).toFixed(1)}`).join(' ');
      const marks = v.moments.map((m) => { const x = Math.min(W, ((m.ts - v.start) / 60e3) * step); return `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="0" y2="${Hh}" class="hy-mark k-${esc(m.kind)}"/>`; }).join('');
      const rows = v.moments.map((m) => `<li class="hy-m k-${esc(m.kind)}"><button type="button" class="hy-ts" data-copy="${esc(m.at)}" title="Copy timestamp">${esc(m.at)}</button><span class="hy-kind">${m.kind === 'chat' ? 'Chat' : m.kind === 'subs' ? 'Subs' : 'Tips'}</span><span class="hy-label">${esc(m.label)}</span></li>`).join('');
      const post = recapPost(v, u.username);
      main = `<section class="card hy-sum"><div class="hy-stats">
<div><span class="hy-k">Length</span><b>${esc(dur(v.length))}</b></div><div><span class="hy-k">Chat</span><b>${esc(v.msgs.toLocaleString('en-US'))}</b></div><div><span class="hy-k">Tips</span><b class="amber">${esc(money(v.tips, v.currency))}</b></div><div><span class="hy-k">Moments</span><b>${v.moments.length}</b></div></div>
<svg class="hy-chart" viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none" role="img" aria-label="Chat messages per minute">${marks}<polyline points="${pts}" class="hy-line"/></svg>
<p class="muted small">Chat per minute. Red lines are hype moments.${v.open ? ' <span class="pill live">LIVE</span> still going, this updates as you stream.' : ''}</p></section>
<section class="card"><div class="card-head"><h2>Clip timestamps</h2>${v.moments.length ? `<button type="button" class="secondary small" data-copy="${esc(v.moments.map((m) => m.at + ' ' + m.label).join('\n'))}">Copy all</button>` : ''}</div>
<p class="muted small">Measured from the first chat message of the stream. Jump to them in your VOD to cut clips.</p>
${rows ? `<ol class="hy-list">${rows}</ol>` : '<p class="muted">No spikes this stream. Moments appear when chat or tips suddenly pick up.</p>'}</section>
<section class="card"><div class="card-head"><h2>Recap post</h2><button type="button" class="small" data-copy-from="hy-post">Copy post</button></div>
<textarea id="hy-post" class="hy-post" rows="6" aria-label="Recap post">${esc(post)}</textarea><p class="muted small">Edit it, copy it, post it wherever you like. We never post for you.</p></section>`;
    }
    const picker = list.length > 1 ? `<nav class="hy-pick" aria-label="Streams">${list.map((r) => `<a href="/recap?s=${r.id}"${r.id === sel ? ' aria-current="page"' : ''}>${esc(date(r.start))}</a>`).join('')}</nav>` : '';
    const body = `<div class="bc-pagehead"><h1>Stream recap</h1><p class="muted">Hype moments from your streams: when chat or tips spiked, ready to clip.</p></div>${picker}${main}`;
    H.html(res, 200, layout({ title: 'Recap', active: 'recap', user: u, csrf, body, styles: ['bot.css', 'hype.css'], scripts: ['hype.js'] }));
  }
  ctx.addRoutes({ 'GET /recap'(req, res) { const u = ctx.requireUser(req, res); if (!u) return; page(req, res, u); } });
  return { onChat, onAlert, sessionView, recapPost, flushAll: () => { for (const s of live.values()) flush(s); }, stop: () => clearInterval(timer) };
}
module.exports = { createHype, hms, dur };
