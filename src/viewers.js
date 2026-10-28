'use strict';
// Cross-platform viewers: one identity per person across Kick, Rumble, Twitch, X and YouTube chat.
//  - Auto-link by name: the same normalised name (3+ chars) on two platforms is treated as one person (can be undone).
//  - Manual link / unlink on /viewers.
//  - Optional greeting when a returning viewer first chats again after a gap (posted by the bot where it can post).
//  - Moderation everywhere: ban / timeout one person on every platform we have an id for and the API allows.
// Tables: viewers (one row per person), viewer_ids (one row per platform name), viewer_cfg (JSON per channel).
const H = require('./http');

const PLATFORMS = ['kick', 'rumble', 'twitch', 'x', 'youtube'];
const NAMES = { kick: 'Kick', rumble: 'Rumble', twitch: 'Twitch', x: 'X', youtube: 'YouTube' };
const HELIX = 'https://api.twitch.tv/helix', YT = 'https://www.googleapis.com/youtube/v3';
const TWITCH_BAN_SCOPE = 'moderator:manage:banned_users';
const normName = (s) => String(s || '').toLowerCase().replace(/^@/, '').replace(/[^a-z0-9]/g, '').slice(0, 40);
const CTRL = /[\u0000-\u001f\u007f]/g;
const clean = (s, n) => String(s == null ? '' : s).replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function defaultsCfg() { return { autolink: true, greet: { enabled: false, message: 'Welcome back, {user}! 👋', gap_h: 12 }, loyalty: { enabled: true, name: 'points', per_min: 10, per_sub: 500, per_dollar: 100, commands: true } }; }
function normCfg(c) {
  const o = c && typeof c === 'object' ? c : {}; const g = o.greet && typeof o.greet === 'object' ? o.greet : {};
  const d = defaultsCfg();
  let msg = clean(g.message != null ? g.message : d.greet.message, 200).replace(/^[!/.]+/, '');
  if (!msg) msg = d.greet.message;
  const l = o.loyalty && typeof o.loyalty === 'object' ? o.loyalty : {}; const dl = d.loyalty;
  const int = (v, def, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && v !== '' && v != null ? Math.max(0, Math.min(max, n)) : def; };
  const loyalty = { enabled: l.enabled !== false, name: clean(l.name, 20).toLowerCase().replace(/[^a-z0-9 ]/g, '') || dl.name, per_min: int(l.per_min, dl.per_min, 1000), per_sub: int(l.per_sub, dl.per_sub, 100000), per_dollar: int(l.per_dollar, dl.per_dollar, 10000), commands: l.commands !== false };
  return { loyalty, autolink: o.autolink !== false, greet: { enabled: !!g.enabled, message: msg, gap_h: Math.max(1, Math.min(168, Math.round(Number(g.gap_h) || d.greet.gap_h))) } };
}

function createViewers(ctx) {
  const { store, cfg } = ctx; const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS viewers (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, display TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, msgs INTEGER NOT NULL DEFAULT 0, points INTEGER NOT NULL DEFAULT 0, greeted_at INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS viewers_user_seen ON viewers(user_id, last_seen);
CREATE TABLE IF NOT EXISTS viewer_ids (user_id INTEGER NOT NULL, platform TEXT NOT NULL, name TEXT NOT NULL, display TEXT NOT NULL, platform_uid TEXT, viewer_id INTEGER NOT NULL, manual INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL, PRIMARY KEY (user_id, platform, name));
CREATE INDEX IF NOT EXISTS viewer_ids_viewer ON viewer_ids(viewer_id);
CREATE INDEX IF NOT EXISTS viewer_ids_name ON viewer_ids(user_id, name);
CREATE TABLE IF NOT EXISTS viewer_cfg (user_id INTEGER PRIMARY KEY, cfg TEXT NOT NULL);`);
  try { db.exec('ALTER TABLE viewers ADD COLUMN last_award INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
  db.exec('CREATE INDEX IF NOT EXISTS viewers_user_points ON viewers(user_id, points DESC)');
  const q = {
    idGet: db.prepare('SELECT * FROM viewer_ids WHERE user_id = ? AND platform = ? AND name = ?'),
    idByName: db.prepare('SELECT * FROM viewer_ids WHERE user_id = ? AND name = ? AND platform <> ? ORDER BY last_seen DESC LIMIT 1'),
    idIns: db.prepare('INSERT INTO viewer_ids (user_id, platform, name, display, platform_uid, viewer_id, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    idTouch: db.prepare('UPDATE viewer_ids SET display = ?, platform_uid = COALESCE(?, platform_uid), last_seen = ? WHERE user_id = ? AND platform = ? AND name = ?'),
    idsOf: db.prepare('SELECT platform, name, display, platform_uid, manual, last_seen FROM viewer_ids WHERE user_id = ? AND viewer_id = ? ORDER BY platform'),
    vIns: db.prepare('INSERT INTO viewers (user_id, display, first_seen, last_seen, msgs) VALUES (?, ?, ?, ?, 0)'),
    vGet: db.prepare('SELECT * FROM viewers WHERE user_id = ? AND id = ?'),
    vTouch: db.prepare('UPDATE viewers SET display = ?, last_seen = ?, msgs = msgs + 1 WHERE id = ?'),
    vGreet: db.prepare('UPDATE viewers SET greeted_at = ? WHERE id = ?'),
    recent: db.prepare('SELECT * FROM viewers WHERE user_id = ? ORDER BY last_seen DESC LIMIT ?'),
    search: db.prepare("SELECT DISTINCT v.* FROM viewers v JOIN viewer_ids i ON i.viewer_id = v.id WHERE v.user_id = ? AND i.name LIKE ? ESCAPE '\\' ORDER BY v.last_seen DESC LIMIT 50"),
    move: db.prepare('UPDATE viewer_ids SET viewer_id = ?, manual = 1 WHERE user_id = ? AND viewer_id = ?'),
    merge: db.prepare('UPDATE viewers SET msgs = msgs + ?, points = points + ?, first_seen = MIN(first_seen, ?), last_seen = MAX(last_seen, ?) WHERE id = ?'),
    vDel: db.prepare('DELETE FROM viewers WHERE id = ?'),
    detach: db.prepare('UPDATE viewer_ids SET viewer_id = ?, manual = 1 WHERE user_id = ? AND platform = ? AND name = ?'),
    count: db.prepare('SELECT COUNT(*) n FROM viewer_ids WHERE viewer_id = ?'),
    award: db.prepare('UPDATE viewers SET points = points + ? WHERE id = ?'),
    awardTick: db.prepare('UPDATE viewers SET points = points + ?, last_award = ? WHERE id = ? AND last_award <= ?'),
    top: db.prepare('SELECT id, display, points, msgs FROM viewers WHERE user_id = ? AND points > 0 ORDER BY points DESC, last_seen DESC LIMIT ?'),
    rank: db.prepare('SELECT COUNT(*) + 1 r FROM viewers WHERE user_id = ? AND points > ?'),
    byName: db.prepare('SELECT viewer_id FROM viewer_ids WHERE user_id = ? AND name = ? ORDER BY (platform = ?) DESC, last_seen DESC LIMIT 1'),
    reset: db.prepare('UPDATE viewers SET points = 0 WHERE user_id = ?'),
    cGet: db.prepare('SELECT cfg FROM viewer_cfg WHERE user_id = ?'),
    cPut: db.prepare('INSERT INTO viewer_cfg (user_id, cfg) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET cfg = excluded.cfg'),
  };
  const now = () => (ctx.now ? ctx.now() : Date.now());
  const loadCfg = (uid) => { const r = q.cGet.get(uid); let j = null; try { j = r ? JSON.parse(r.cfg) : null; } catch { j = null; } return normCfg(j || defaultsCfg()); };
  const saveCfg = (uid, c) => q.cPut.run(uid, JSON.stringify(normCfg(c)));

  // Record one chat line. Returns { viewerId, returning, gapMs }.
  function seen(uid, msg) {
    if (!msg || msg.kind === 'event' || !PLATFORMS.includes(msg.platform)) return null;
    const display = clean(msg.displayName || msg.user, 64); const name = normName(msg.user || msg.displayName);
    if (!name) return null;
    const t = now(); const pu = msg.userId ? String(msg.userId).slice(0, 64) : null;
    let row = q.idGet.get(uid, msg.platform, name); let vid; let prevSeen = 0; let fresh = false;
    if (row) { vid = row.viewer_id; q.idTouch.run(display, pu, t, uid, msg.platform, name); }
    else {
      const c = loadCfg(uid); const other = c.autolink && name.length >= 3 ? q.idByName.get(uid, name, msg.platform) : null;
      if (other) vid = other.viewer_id; else { vid = Number(q.vIns.run(uid, display, t, t).lastInsertRowid); fresh = true; }
      q.idIns.run(uid, msg.platform, name, display, pu, vid, t);
    }
    const v = q.vGet.get(uid, vid); prevSeen = fresh ? 0 : v.last_seen;
    q.vTouch.run(display, t, vid);
    return { viewerId: vid, returning: !fresh && prevSeen > 0, gapMs: fresh ? 0 : t - prevSeen, greetedAt: v.greeted_at, isNew: fresh };
  }
  function greetText(uid, msg, c) { return c.greet.message.replace(/\{user\}/g, clean(msg.displayName || msg.user, 40)).replace(/\{platform\}/g, NAMES[msg.platform] || ''); }
  function onMessage(uid, msg) {
    let s = null; try { s = seen(uid, msg); } catch { return null; }
    if (!s) return null;
    const c = loadCfg(uid); const gap = c.greet.gap_h * 3600e3;
    if (c.loyalty.enabled) {
      const t = now(); if (c.loyalty.per_min) q.awardTick.run(c.loyalty.per_min, t, s.viewerId, t - 60e3);   // at most once a minute of chatting
      const cmd = /^!(\w+)/.exec(String(msg.text || '').trim()); const pn = c.loyalty.name;
      if (c.loyalty.commands && cmd && ctx.bot && ctx.bot.post && !ownCmd(uid, cmd[1].toLowerCase()) && ['points', pn.replace(/ /g, ''), 'top', 'leaderboard'].includes(cmd[1].toLowerCase())) {
        const k = cmd[1].toLowerCase(); let text;
        if (k === 'top' || k === 'leaderboard') { const t5 = top(uid, 5); text = t5.length ? 'Top ' + pn + ': ' + t5.map((v, i) => `${i + 1}. ${v.display} ${fmt(v.points)}`).join(' · ') : 'No ' + pn + ' yet.'; }
        else { const v = q.vGet.get(uid, s.viewerId); text = `${clean(msg.displayName || msg.user, 40)} has ${fmt(v.points)} ${pn} (#${q.rank.get(uid, v.points).r})`; }
        const r = ctx.bot.post(uid, msg.platform, text, '!' + k); if (r && r.catch) r.catch(() => {}); s.command = k;
      }
    }
    if (!c.greet.enabled || !s.returning || s.gapMs < gap || (msg.badges || []).includes('broadcaster')) return s;
    if (now() - (s.greetedAt || 0) < gap) return s;
    q.vGreet.run(now(), s.viewerId);
    if (ctx.bot && ctx.bot.post) { s.greeting = ctx.bot.post(uid, msg.platform, greetText(uid, msg, c), 'greeting'); if (s.greeting && s.greeting.catch) s.greeting.catch(() => {}); }
    return s;
  }
  const ownCmd = (uid, name) => { try { return ctx.bot.load(uid).commands.some((x) => x.enabled && x.name === name); } catch { return false; } };
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  function top(uid, n = 10) { return q.top.all(uid, Math.max(1, Math.min(100, n))); }
  // alerts (tips, Super Chats, Bits, subs/members, gifts): bonus points for the matching viewer, found by name
  function onAlert(uid, ev) {
    if (!ev || !ev.donor || ev.test || ev.source === 'test' || ev.platform === 'preview') return 0; const c = loadCfg(uid); if (!c.loyalty.enabled) return 0;
    const r = q.byName.get(uid, normName(ev.donor), String(ev.platform || '')); if (!r) return 0;
    let pts = 0; const L = c.loyalty;
    if (ev.event_type === 'sub') pts = L.per_sub; else if (ev.event_type === 'gift_sub') pts = L.per_sub * Math.max(1, Math.min(100, Number(ev.count) || 1));
    else if (ev.event_type === 'tip' || ev.event_type === 'rant') pts = Math.round((Number(ev.amount) || (ev.bits ? ev.bits / 100 : 0)) * L.per_dollar);
    else if (ev.event_type === 'kicks') pts = Math.round((Number(ev.kicks || ev.count) || 0) / 100 * L.per_dollar);
    pts = Math.max(0, Math.min(1e7, pts)); if (pts) q.award.run(pts, r.viewer_id); return pts;
  }
  function identity(uid, vid) { const v = q.vGet.get(uid, vid); if (!v) return null; return { ...v, ids: q.idsOf.all(uid, vid) }; }
  function lookup(uid, platform, user) { const r = q.idGet.get(uid, platform, normName(user)); return r ? identity(uid, r.viewer_id) : null; }
  const link = db.transaction((uid, keep, other) => {
    keep = Number(keep); other = Number(other); if (keep === other) return false;
    const a = q.vGet.get(uid, keep), b = q.vGet.get(uid, other); if (!a || !b) return false;
    q.move.run(keep, uid, other); q.merge.run(b.msgs, b.points, b.first_seen, b.last_seen, keep); q.vDel.run(other); return true;
  });
  const unlink = db.transaction((uid, vid, platform, user) => {
    const r = q.idGet.get(uid, platform, normName(user)); if (!r || r.viewer_id !== Number(vid)) return false;
    if (q.count.get(vid).n < 2) return false;
    const t = now(); const nv = Number(q.vIns.run(uid, r.display, r.last_seen, r.last_seen).lastInsertRowid);
    q.detach.run(nv, uid, platform, r.name); void t; return nv;
  });
  function recent(uid, { limit = 60, search = '' } = {}) {
    const s = normName(search);
    const rows = s ? q.search.all(uid, '%' + s.replace(/[\\%_]/g, (m) => '\\' + m) + '%') : q.recent.all(uid, Math.min(200, limit));
    return rows.map((v) => ({ ...v, ids: q.idsOf.all(uid, v.id) }));
  }

  // ---------------------------------------------------------------- moderation everywhere
  const fetchImpl = (...a) => (ctx.fetchImpl || cfg.fetchImpl || globalThis.fetch)(...a);
  async function jfetch(url, opts, who) {
    const r = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(10000) });
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; }
    if (!r.ok) { const m = (j && ((j.error && j.error.message) || j.message || (typeof j.error === 'string' && j.error))) || r.statusText; throw Object.assign(new Error(`${who} ${r.status}: ${String(m).slice(0, 140)}`), { status: r.status }); }
    return j;
  }
  const adapters = (uid) => { try { return (ctx.chat && ctx.chat.ensureUser(uid).adapters) || {}; } catch { return {}; } };
  const modders = {
    kick: {
      cap(uid) { const k = adapters(uid).kick; if (!k || !k.account || !k.account()) return { can: false, why: 'Kick not connected' }; return k.capabilities().ban ? { can: true } : { can: false, why: 'Reconnect Kick with "ban users"', fix: '/settings/kick/connect' }; },
      async ban(uid, id, minutes, reason) { if (!/^\d{1,20}$/.test(id)) throw new Error('No Kick user id seen yet'); await adapters(uid).kick.ban(id, minutes, reason); },
    },
    twitch: {
      cap(uid) { const a = ctx.twitchAuth && ctx.twitchAuth.account(uid); if (!a) return { can: false, why: 'Twitch not connected' }; return ctx.twitchAuth.scopes(uid).includes(TWITCH_BAN_SCOPE) ? { can: true } : { can: false, why: 'Reconnect Twitch to allow bans', fix: '/settings/twitch/connect' }; },
      async ban(uid, id, minutes, reason) {
        if (!/^\d{1,20}$/.test(id)) throw new Error('No Twitch user id seen yet');
        const a = ctx.twitchAuth.account(uid); const tok = await ctx.twitchAuth.bearer(uid);
        const u = `${cfg.twitchHelixBase || HELIX}/moderation/bans?broadcaster_id=${encodeURIComponent(a.user_id)}&moderator_id=${encodeURIComponent(a.user_id)}`;
        await jfetch(u, { method: 'POST', headers: { 'Client-Id': ctx.twitchAuth.clientId(uid), Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { user_id: id, ...(minutes ? { duration: Math.min(1209600, minutes * 60) } : {}), ...(reason ? { reason: reason.slice(0, 500) } : {}) } }) }, 'Twitch');
      },
    },
    youtube: {
      cap(uid) { const y = ctx.youtubeAuth; if (!y || y.mode(uid) !== 'oauth') return { can: false, why: 'Connect YouTube with Google sign-in' }; return y.canWrite(uid) ? { can: true } : { can: false, why: 'Reconnect YouTube to allow bans', fix: '/settings/youtube/connect' }; },
      async ban(uid, id, minutes) {
        if (!/^UC[A-Za-z0-9_-]{22}$/.test(id)) throw new Error('No YouTube channel id seen yet');
        const yt = adapters(uid).youtube; const chatId = yt && yt.chatId; if (!chatId) throw new Error('No live YouTube chat right now');
        const tok = await ctx.youtubeAuth.bearer(uid);
        await jfetch(`${cfg.youtubeApiBase || YT}/liveChat/bans?part=snippet`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ snippet: { liveChatId: chatId, type: minutes ? 'temporary' : 'permanent', ...(minutes ? { banDurationSeconds: String(minutes * 60) } : {}), bannedUserDetails: { channelId: id } } }) }, 'YouTube');
      },
    },
    rumble: { cap: () => ({ can: false, why: 'Rumble has no moderation API' }) },
    // X Livestream API: POST/DELETE /2/broadcasts/chat/mutes (host or moderator); a ban is an indefinite mute
    x: {
      cap(uid) { return ctx.xLive ? ctx.xLive.modCap(uid) : { can: false, why: 'X not connected' }; },
      async ban(uid, id, minutes) { await ctx.xLive.mute(uid, id, minutes); },
      async unban(uid, id) { await ctx.xLive.unmute(uid, id); },
    },
  };
  const modCaps = (uid) => Object.fromEntries(PLATFORMS.map((p) => { try { return [p, modders[p].cap(uid)]; } catch { return [p, { can: false, why: 'Unavailable' }]; } }));
  async function modEverywhere(uid, vid, { action, minutes, reason }) {
    const id = identity(uid, vid); if (!id) throw Object.assign(new Error('Unknown viewer'), { status: 404 });
    const mins = action === 'timeout' ? Math.min(10080, Math.max(1, Math.floor(Number(minutes) || 10))) : 0;
    const caps = modCaps(uid); const results = [];
    for (const i of id.ids) {
      const c = caps[i.platform] || { can: false, why: 'Unknown' };
      if (action === 'unban' && c.can && !modders[i.platform].unban) { results.push({ platform: i.platform, name: i.display, ok: false, skipped: true, error: 'Unban here is not supported yet' }); continue; }
      if (!c.can) { results.push({ platform: i.platform, name: i.display, ok: false, skipped: true, error: c.why }); continue; }
      try { if (action === 'unban') { await modders[i.platform].unban(uid, String(i.platform_uid || '')); results.push({ platform: i.platform, name: i.display, ok: true }); continue; } await modders[i.platform].ban(uid, String(i.platform_uid || ''), mins, clean(reason, 100)); results.push({ platform: i.platform, name: i.display, ok: true }); }
      catch (e) { results.push({ platform: i.platform, name: i.display, ok: false, error: String(e.message).slice(0, 160) }); }
    }
    return { viewer: { id: id.id, display: id.display }, action, minutes: mins || null, results };
  }

  // ---------------------------------------------------------------- page + routes
  const V = () => require('./views');
  const pi = (p) => `<span class="pi pi-${p}" aria-hidden="true"></span>`;
  const ago = (ms) => { const s = Math.max(0, (now() - ms) / 1000); return s < 90 ? 'just now' : s < 5400 ? Math.round(s / 60) + 'm ago' : s < 129600 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago'; };
  function page(req, res, u, { flash, error, status = 200 } = {}) {
    const { esc, layout } = V(); const csrf = ctx.auth.csrfToken(req, res); const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
    const c = loadCfg(u.id); const search = String((req.query && req.query.get && req.query.get('q')) || '').slice(0, 40);
    const list = recent(u.id, { search }); const caps = modCaps(u.id); const board = top(u.id, 10);
    const rows = list.map((v) => `<li class="vw-row"><label class="vw-pick"><input type="checkbox" name="pick" value="${v.id}" form="vw-link" aria-label="Select ${esc(v.display)}"></label>
<div class="vw-main"><b class="vw-name">${esc(v.display)}</b><span class="vw-meta">${v.msgs} msg${v.msgs === 1 ? '' : 's'} &middot; ${esc(fmt(v.points))} ${esc(c.loyalty.name)} &middot; ${esc(ago(v.last_seen))}</span>
<div class="vw-ids">${v.ids.map((i) => `<span class="vw-id">${pi(i.platform)}<span>${esc(i.display)}</span>${v.ids.length > 1 ? `<form method="post" action="/viewers" class="inline">${h}<input type="hidden" name="action" value="unlink"><input type="hidden" name="id" value="${v.id}"><input type="hidden" name="platform" value="${esc(i.platform)}"><input type="hidden" name="user" value="${esc(i.name)}"><button type="submit" class="vw-x" title="Unlink ${esc(NAMES[i.platform])} account" aria-label="Unlink ${esc(i.display)} on ${esc(NAMES[i.platform])}">&times;</button></form>` : ''}</span>`).join('')}</div></div></li>`).join('');
    const capRow = PLATFORMS.map((p) => `<li class="bc-cap ${caps[p].can ? 'ok' : 'no'}">${pi(p)}<b>${NAMES[p]}</b><span class="pill ${caps[p].can ? 'ok' : ''}">${caps[p].can ? 'can ban' : 'no bans'}</span><small class="muted">${esc(caps[p].can ? 'Ban and timeout work here' : caps[p].why)}${!caps[p].can && caps[p].fix ? ` &middot; <a href="${esc(caps[p].fix)}">Reconnect</a>` : ''}</small></li>`).join('');
    const body = `<div class="bc-pagehead"><h1>Viewers</h1><p class="muted">One person, every platform. Chatters with the same name are linked automatically; link or unlink by hand below. Ban or time out a linked viewer everywhere from the chat.</p></div>
${flash ? `<p class="flash ok" role="status">${esc(flash)}</p>` : ''}${error ? `<p class="flash err" role="alert">${esc(error)}</p>` : ''}
<section class="card"><h2>Greeting</h2><form method="post" action="/viewers" class="vw-greet">${h}<input type="hidden" name="action" value="settings">
<label class="switch-row"><input type="checkbox" name="greet" value="1"${c.greet.enabled ? ' checked' : ''}><span>Welcome back returning viewers</span></label>
<label>Message <input type="text" name="message" maxlength="200" value="${esc(c.greet.message)}"></label>
<label>Only after they've been away <span class="vw-inline"><input type="number" name="gap_h" min="1" max="168" value="${c.greet.gap_h}"> hours</span></label>
<label class="switch-row"><input type="checkbox" name="autolink" value="1"${c.autolink ? ' checked' : ''}><span>Link the same name across platforms automatically</span></label>
<p class="muted small">The bot posts the greeting on the platform they chat on, where it can post. Use <code>{user}</code> and <code>{platform}</code>.</p>
<button type="submit">Save</button></form></section>
<section class="card vw-loyal"><div class="card-head"><h2>Loyalty ${esc(c.loyalty.name)}</h2><span class="pill ${c.loyalty.enabled ? 'ok' : ''}">${c.loyalty.enabled ? 'on' : 'off'}</span></div>
<p class="muted small">One balance per person across every platform. Viewers type <code>!${esc(c.loyalty.name.replace(/ /g, ''))}</code> or <code>!top</code> in chat.</p>
${board.length ? `<ol class="vw-board">${board.map((v, i) => `<li class="vw-b${i < 3 ? ' top' + (i + 1) : ''}"><span class="vw-rank">${i + 1}</span><span class="vw-bname">${esc(v.display)}</span><span class="vw-bpts">${esc(fmt(v.points))}</span></li>`).join('')}</ol>` : `<p class="muted vw-empty">No ${esc(c.loyalty.name)} yet. Chatting earns them.</p>`}
<details class="vw-lset"><summary>Earning rules</summary><form method="post" action="/viewers" class="vw-greet">${h}<input type="hidden" name="action" value="loyalty">
<label class="switch-row"><input type="checkbox" name="enabled" value="1"${c.loyalty.enabled ? ' checked' : ''}><span>Loyalty points on</span></label>
<label>Name <input type="text" name="name" maxlength="20" value="${esc(c.loyalty.name)}"></label>
<div class="vw-grid3"><label>Per active minute <input type="number" name="per_min" min="0" max="1000" value="${c.loyalty.per_min}"></label>
<label>Per sub / member <input type="number" name="per_sub" min="0" max="100000" value="${c.loyalty.per_sub}"></label>
<label>Per $1 tipped <input type="number" name="per_dollar" min="0" max="10000" value="${c.loyalty.per_dollar}"></label></div>
<label class="switch-row"><input type="checkbox" name="commands" value="1"${c.loyalty.commands ? ' checked' : ''}><span>Answer <code>!${esc(c.loyalty.name.replace(/ /g, ''))}</code> and <code>!top</code> in chat</span></label>
<p class="muted small">Tips, Super Chats, Bits and KICKs count when the name matches a chatter. Chat earns at most once a minute.</p>
<div class="vw-actions"><button type="submit">Save</button></div></form>
<form method="post" action="/viewers" class="vw-reset" data-confirm="Reset everyone's ${esc(c.loyalty.name)} to 0?">${h}<input type="hidden" name="action" value="reset_points"><button type="submit" class="ghost danger">Reset all ${esc(c.loyalty.name)}</button></form></details></section>
<section class="card"><h2>Ban everywhere</h2><ul class="bc-caps">${capRow}</ul></section>
<section class="card"><div class="card-head"><h2>Recent viewers</h2><form method="get" action="/viewers" class="vw-search" role="search"><input type="search" name="q" value="${esc(search)}" placeholder="Search names" aria-label="Search viewers"></form></div>
<form method="post" action="/viewers" id="vw-link" class="vw-linkbar">${h}<input type="hidden" name="action" value="link"><span class="muted small">Pick two or more to merge them into one viewer.</span><button type="submit" class="secondary">Link selected</button></form>
<ul class="vw-list">${rows || '<li class="muted vw-empty">No chatters yet. They show up here as soon as someone talks in chat.</li>'}</ul></section>`;
    H.html(res, status, layout({ title: 'Viewers', active: 'viewers', user: u, csrf, body, styles: ['bot.css', 'viewers.css'], scripts: ['viewers-page.js'] }));
  }
  ctx.addRoutes({
    'GET /viewers'(req, res) { const u = ctx.requireUser(req, res); if (!u) return; page(req, res, u, { flash: { saved: 'Saved.', linked: 'Linked.', unlinked: 'Unlinked.' }[String(req.query.get('done') || '')] || null }); },
    async 'POST /viewers'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const f = p.f; const a = String(f.action || ''); const uid = p.u.id;
      if (a === 'settings') { saveCfg(uid, { ...loadCfg(uid), autolink: !!f.autolink, greet: { enabled: !!f.greet, message: f.message, gap_h: f.gap_h } }); return H.redirect(res, '/viewers?done=saved'); }
      if (a === 'loyalty') { const c = loadCfg(uid); saveCfg(uid, { ...c, loyalty: { enabled: !!f.enabled, name: f.name, per_min: f.per_min, per_sub: f.per_sub, per_dollar: f.per_dollar, commands: !!f.commands } }); return H.redirect(res, '/viewers?done=saved'); }
      if (a === 'reset_points') { q.reset.run(uid); return H.redirect(res, '/viewers?done=saved'); }
      if (a === 'link') {
        const ids = [...new Set([].concat(f.pick || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 10);
        if (ids.length < 2) return page(req, res, p.u, { status: 400, error: 'Pick at least two viewers to link.' });
        for (const o of ids.slice(1)) link(uid, ids[0], o);
        return H.redirect(res, '/viewers?done=linked');
      }
      if (a === 'unlink') { if (!unlink(uid, Number(f.id), String(f.platform || ''), String(f.user || ''))) return page(req, res, p.u, { status: 400, error: "Couldn't unlink that account." }); return H.redirect(res, '/viewers?done=unlinked'); }
      page(req, res, p.u, { status: 400, error: 'Unknown action.' });
    },
    'GET /api/viewers/lookup'(req, res) {
      const u = ctx.auth.currentUser(req); if (!u) return H.json(res, 401, { error: 'not logged in' });
      const v = lookup(u.id, String(req.query.get('platform') || ''), String(req.query.get('user') || ''));
      H.json(res, v ? 200 : 404, v ? { id: v.id, display: v.display, msgs: v.msgs, ids: v.ids.map((i) => ({ platform: i.platform, display: i.display, hasId: !!i.platform_uid })), caps: modCaps(u.id) } : { error: 'not found' });
    },
  });
  return { top, onAlert, resetPoints: (uid) => q.reset.run(uid), seen, onMessage, identity, lookup, link, unlink, recent, loadCfg, saveCfg, modEverywhere, modCaps, normName, TWITCH_BAN_SCOPE };
}
module.exports = { createViewers, normName, normCfg, PLATFORMS };
