'use strict';
// X Livestream (X API v2 broadcasts) for connected streamers: live viewers, live status/title/share link/thumbnail,
// chat moderation (mute / time out / unmute), scheduled broadcasts (list/create/edit/delete/go live) and chat backfill.
// Endpoints (OAuth 2.0 user token, scopes broadcast.read + broadcast.write, already requested by Connect X):
//   GET  /2/broadcasts?max_results=&broadcast.fields=...        current/recent broadcasts (state, total_watching, ...)
//   GET  /2/broadcasts/{id}/chat?max_results=&expansions=author_id  chat history (backfill when a stream goes live)
//   POST /2/broadcasts/chat/mutes  {user_id, end_at_ms?}          mute / time out in all of the host's chats
//   DELETE /2/broadcasts/chat/mutes/{user_id}                     unmute
//   GET/POST /2/broadcasts/scheduled, GET/PUT/DELETE /2/broadcasts/scheduled/{id}, POST /2/broadcasts/scheduled/{id}/live
//   GET  /2/sources                                               stream sources (source_id needed to schedule)
// Until X approves the app for the Livestream API these return 401/403: the state is a neutral "needs_access" and the
// poller backs off; nothing is shown as an error.
const H = require('./http');
const API = 'https://api.x.com';
const FIELDS = 'id,state,title,share_url,image_url_small,image_url,total_watching,total_watched,start_ms,end_ms,scheduled_start_ms,source_id,chat_option,available_for_replay';
const isLive = (s) => /^(running|live|started|broadcasting)$/i.test(String(s || ''));
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
const safeUrl = (u, re) => (typeof u === 'string' && re.test(u) ? u : '');
const CHAT = { 0: 'Default', 2: 'Everyone', 3: 'Verified accounts', 4: 'Accounts you follow', 5: 'Your subscribers', 1: 'Chat off' };

function createXLive(ctx) {
  const { cfg, log, store } = ctx; const xa = ctx.xAuth; const db = store.db;
  const env = cfg.xOAuth || {};
  const api = () => env.apiBase || API;
  const fetchImpl = (...a) => (ctx.fetchImpl || globalThis.fetch)(...a);
  const POLL = Number(env.liveMs) || 45000, BACKOFF = Number(env.backoffMs) || 15 * 60e3;
  db.exec(`CREATE TABLE IF NOT EXISTS x_streams (user_id INTEGER NOT NULL, broadcast_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', start_ms INTEGER NOT NULL DEFAULT 0,
    end_ms INTEGER NOT NULL DEFAULT 0, peak_watching INTEGER NOT NULL DEFAULT 0, total_watched INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, broadcast_id))`);
  const qs = {
    up: db.prepare(`INSERT INTO x_streams (user_id, broadcast_id, title, start_ms, end_ms, peak_watching, total_watched) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, broadcast_id) DO UPDATE SET title = excluded.title, end_ms = excluded.end_ms, peak_watching = MAX(peak_watching, excluded.peak_watching), total_watched = MAX(total_watched, excluded.total_watched)`),
    last: db.prepare('SELECT * FROM x_streams WHERE user_id = ? ORDER BY start_ms DESC LIMIT 1'),
  };
  const info = new Map();        // uid -> { access, live, broadcast, checkedAt }
  const sched = new Map();       // uid -> { items, sources, at }
  const backfilled = new Set();
  const nextAt = new Map();
  const hinted = new Map();      // uid -> broadcast id seen on a live chat event (restreamers included)

  class XErr extends Error {}
  async function call(uid, method, path, body, retried) {
    const tok = await xa.bearer(uid); if (!tok) throw Object.assign(new XErr('X is not connected'), { status: 401, kind: 'not_connected' });
    const r = await fetchImpl(`${api()}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && !retried && typeof xa.invalidate === 'function') { xa.invalidate(uid); return call(uid, method, path, body, true); }   // stale access token: refresh once before calling it "needs access"
    if (!r.ok) {
      const why = clean((j.errors && j.errors[0] && (j.errors[0].message || j.errors[0].detail)) || j.detail || j.title || r.statusText, 140).replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]');
      throw Object.assign(new XErr(`X ${r.status}${why ? ': ' + why : ''}`), { status: r.status, kind: r.status === 401 || r.status === 403 ? 'needs_access' : r.status === 429 ? 'rate_limited' : 'error' });
    }
    return j;
  }
  const scopesOf = (uid) => { const a = xa.account(uid); return a ? String(a.scopes || '').split(/\s+/) : []; };
  function access(uid) {
    if (!xa.enabled()) return 'keys_missing';
    if (!xa.account(uid)) return 'not_connected';
    const s = scopesOf(uid); if (!s.includes('broadcast.read') || !s.includes('broadcast.write')) return 'needs_scope';
    return (info.get(uid) || {}).access || 'ok';
  }
  function rowsOf(j) {
    if (!j || typeof j !== 'object') return [];
    if (Array.isArray(j.data)) return j.data;
    if (j.data && Array.isArray(j.data.broadcasts)) return j.data.broadcasts;
    if (Array.isArray(j.broadcasts)) return j.broadcasts;
    if (j.broadcast && typeof j.broadcast === 'object') return [j.broadcast];
    if (j.data && j.data.id) return [j.data];
    return [];
  }
  const pick = (list) => { const l = Array.isArray(list) ? list : []; return l.find((b) => isLive(b.state)) || null; };
  function watchingOf(b) {
    const raw = b && (b.total_watching != null ? b.total_watching : b.totalWatching);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  function shape(b) {
    if (!b) return null;
    return { id: clean(b.id || b.broadcast_id, 40), state: clean(b.state, 20), live: isLive(b.state), title: clean(b.title || b.status, 200), share_url: safeUrl(b.share_url, /^https:\/\/(x|twitter)\.com\/[\w/.?=&-]{1,200}$/),
      image: safeUrl(b.image_url_small || b.image_url, /^https:\/\/([\w-]+\.)*(twimg\.com|pscp\.tv|periscope\.tv)\/[\w./?=&%~-]{1,300}$/),
      watching: watchingOf(b), watched: Math.max(0, Number(b.total_watched) || 0), start_ms: Number(b.start_ms) || 0 };
  }
  async function readBroadcast(uid, id) {
    if (!id) return null;
    try {
      const j = await call(uid, 'GET', `/2/broadcasts/${encodeURIComponent(id)}?broadcast.fields=${FIELDS}`);
      return shape(rowsOf(j)[0] || j.data || null);
    } catch (e) {
      if (e.kind === 'needs_access') throw e;
      return null;
    }
  }
  function noteBroadcast(uid, id) {
    const next = clean(id, 40); if (!next) return;
    hinted.set(uid, next);
    nextAt.set(uid, 0);
  }
  async function poll(uid) {
    const a = access(uid); if (a === 'needs_scope' || a === 'not_connected' || a === 'keys_missing') return info.get(uid) || null;
    const prev = info.get(uid) || {};
    let b;
    try {
      const listed = [];
      let page = '';
      for (let n = 0; n < 3; n++) {
        const q = `/2/broadcasts?max_results=100&broadcast.fields=${FIELDS}${page ? '&pagination_token=' + encodeURIComponent(page) : ''}`;
        const j = await call(uid, 'GET', q);
        listed.push(...rowsOf(j));
        const live = pick(listed);
        if (live) break;
        page = (j.meta && j.meta.next_token) || (j.next_token && j.next_token.offset) || '';
        if (!page) break;
      }
      b = shape(pick(listed));
      const hint = hinted.get(uid);
      const detailId = (b && b.live && b.id) || hint;
      if (detailId) {
        const detail = await readBroadcast(uid, detailId);
        if (detail && (detail.live || (b && b.live))) {
          if (!detail.live && b && b.live) detail.live = true;
          if (!detail.watching && b && b.watching) detail.watching = b.watching;
          if (!detail.image && b && b.image) detail.image = b.image;
          if (!detail.title && b && b.title) detail.title = b.title;
          if (!detail.share_url && b && b.share_url) detail.share_url = b.share_url;
          b = detail.id ? detail : b;
        }
      }
    }
    catch (e) {
      if (e.kind === 'needs_access') { info.set(uid, { ...prev, access: 'needs_access', live: false, checkedAt: Date.now() }); nextAt.set(uid, Date.now() + BACKOFF); }
      else { nextAt.set(uid, Date.now() + (e.kind === 'rate_limited' ? 5 * 60e3 : POLL * 2)); if (e.kind !== 'rate_limited') log.warn(`[user ${uid}] [x] broadcasts poll failed: ${e.message}`); }
      if (prev.live && ctx.chat) ctx.chat.setViewers(uid, 'x', { count: 0, live: false });
      return info.get(uid) || null;
    }
    const live = !!(b && b.live);
    info.set(uid, { access: 'ok', live, broadcast: b, checkedAt: Date.now() });
    nextAt.set(uid, Date.now() + POLL);
    if (ctx.chat && (live || prev.live || !prev.checkedAt)) ctx.chat.setViewers(uid, 'x', { count: live ? b.watching : 0, live, ...(live ? { title: b.title, url: b.share_url } : {}) });
    if (b && b.id && (b.live || (b.start_ms && b.watched))) { try { qs.up.run(uid, b.id, b.title, b.start_ms || Date.now(), live ? 0 : Date.now(), b.watching, b.watched); } catch (e) { log.warn(`[x] stream log failed: ${e.message}`); } }
    if (live && !prev.live) onLive(uid, b).catch((e) => log.warn(`[user ${uid}] [x] go-live hooks failed: ${e.message}`));
    return info.get(uid);
  }
  // stream went live: connect chat right away (instead of waiting for the 2-minute retry) and backfill recent chat
  async function onLive(uid, b) {
    const s = xa.state(uid).state;
    if (s !== 'subscribed' && s !== 'waiting_approval') { const r = await xa.subscribe(uid, cfg.publicUrl || '').catch(() => 'error'); log.info(`[user ${uid}] [x] live on X; chat: ${r}`); }
    if (b.id && !backfilled.has(`${uid}:${b.id}`)) { backfilled.add(`${uid}:${b.id}`); await backfill(uid, b.id); }
  }
  async function backfill(uid, bid) {
    if (!ctx.chat || !ctx.chat.rememberMessage) return 0;
    let j; try { j = await call(uid, 'GET', `/2/broadcasts/${encodeURIComponent(bid)}/chat?max_results=50&expansions=author_id&broadcast_chat_message.fields=author_name,author_username,created_at_ms,text&user.fields=username,name`); } catch (e) { if (e.kind !== 'needs_access') log.warn(`[x] chat history failed: ${e.message}`); return 0; }
    const users = new Map(((j.includes && j.includes.users) || []).map((u) => [String(u.id), u]));
    const ownerX = (xa.account(uid) || {}).x_user_id;
    const msgs = (j.data || []).slice().sort((a, b) => Number(a.created_at_ms || 0) - Number(b.created_at_ms || 0));
    let n = 0;
    for (const m of msgs) {
      if (!m.id || !m.text) continue; const u = users.get(String(m.author_id)) || {};
      const r = ctx.chat.rememberMessage(uid, { platform: 'x', id: `x-${m.id}`, user: String(m.author_username || u.username || 'x_user'), displayName: String(m.author_name || u.name || m.author_username || ''), userId: m.author_id, text: String(m.text), ts: Number(m.created_at_ms) || undefined, badges: String(m.author_id) === String(ownerX) ? [{ type: 'broadcaster', text: 'Host' }] : [] });
      if (r) n++;
    }
    return n;
  }
  async function tick() {
    for (const a of xa.accounts()) { const uid = a.user_id; if ((nextAt.get(uid) || 0) > Date.now()) continue; await poll(uid).catch(() => {}); }
  }
  const timer = env.livePoll === false ? null : setInterval(() => { tick().catch(() => {}); }, Math.min(POLL, 15000)); if (timer && timer.unref) timer.unref();

  // ---- moderation (host or moderator; mutes apply to all of the host's chats)
  function modCap(uid) {
    const a = access(uid);
    if (a === 'not_connected' || a === 'keys_missing') return { can: false, why: 'X not connected' };
    if (a === 'needs_scope') return { can: false, why: 'Reconnect X to allow chat moderation', fix: '/settings/x/connect' };
    if (a === 'needs_access') return { can: false, why: 'Needs X Livestream access' };
    return { can: true, unban: true };
  }
  async function mute(uid, xUserId, minutes) {
    if (!/^[1-9]\d{0,18}$/.test(String(xUserId))) throw new Error('No X user id seen yet');
    await call(uid, 'POST', '/2/broadcasts/chat/mutes', { user_id: String(xUserId), ...(minutes ? { end_at_ms: String(Date.now() + minutes * 60e3) } : {}) });
  }
  async function unmute(uid, xUserId) {
    if (!/^[1-9]\d{0,18}$/.test(String(xUserId))) throw new Error('No X user id seen yet');
    await call(uid, 'DELETE', `/2/broadcasts/chat/mutes/${xUserId}`);
  }

  // ---- scheduled broadcasts
  async function loadSched(uid, force = false) {
    const c = sched.get(uid); if (!force && c && Date.now() - c.at < 5 * 60e3) return c;
    const out = { items: [], sources: [], at: Date.now(), access: access(uid) };
    if (out.access === 'ok') {
      try {
        const [l, s] = await Promise.all([call(uid, 'GET', '/2/broadcasts/scheduled?max_results=25'), call(uid, 'GET', '/2/sources').catch(() => ({ data: [] }))]);
        out.items = (l.data || []).map((x) => ({ id: clean(x.scheduled_broadcast_id, 20), title: clean(x.title, 200), start: Number(x.scheduled_start_ms) || 0, end: Number(x.scheduled_end_ms) || 0, state: clean(x.state, 20), source_id: clean(x.source_id, 80), chat_option: clean(x.chat_option, 2), replay: x.available_for_replay !== false, manual: !!x.manual_publish, broadcast_id: clean(x.broadcast_id, 30) }))
          .filter((x) => /^\d{1,19}$/.test(x.id)).sort((a, b) => a.start - b.start);
        out.sources = (s.data || []).map((x) => ({ id: clean(x.id, 80), name: clean(x.name, 60) || 'Stream source', active: !!x.is_stream_active })).filter((x) => x.id);
      } catch (e) { if (e.kind === 'needs_access') { out.access = 'needs_access'; info.set(uid, { ...(info.get(uid) || {}), access: 'needs_access' }); } else out.error = e.message; }
    }
    sched.set(uid, out); return out;
  }
  const tzOf = (uid) => { try { return require('./timezone').zoneOf(store.getProfile(uid)); } catch { return 'UTC'; } };
  function localToMs(s, zone) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(s || '')); if (!m) return 0;
    const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    const off = require('./timezone').offsetMin(zone, guess); return guess - off * 60e3;
  }
  function msToLocal(ms, zone) {
    if (!ms) return ''; const off = require('./timezone').offsetMin(zone, ms); return new Date(ms + off * 60e3).toISOString().slice(0, 16);
  }
  function bodyFrom(uid, b, cur) {
    const zone = tzOf(uid); const start = localToMs(b.start, zone);
    if (!start) return { error: 'Pick a start date and time.' };
    if (!cur && start < Date.now() - 60e3) return { error: 'Pick a start time in the future.' };
    const hours = Math.min(24, Math.max(0.25, Number(b.hours) || 2)); const end = start + Math.round(hours * 3600e3);
    const source = clean(b.source_id, 80) || (cur && cur.source_id) || ''; if (!source) return { error: 'Pick a stream source.' };
    const chat = /^[0-5]$/.test(String(b.chat_option)) ? String(b.chat_option) : '0';
    return { value: { title: clean(b.title, 200) || 'Live on X', source_id: source, scheduled_start_ms: String(start), scheduled_end_ms: String(end), chat_option: chat, available_for_replay: !!b.replay && b.replay !== '0', manual_publish: !!b.manual && b.manual !== '0' } };
  }
  const back = (res, m, ok) => H.redirect(res, '/settings?' + (ok ? 'saved=' + ok : 'm=' + encodeURIComponent(m)) + '#x-scheduled', 303);
  const friendly = (e) => (e.kind === 'needs_access' ? 'Needs X Livestream access: X has not approved this app yet.' : e.kind === 'rate_limited' ? 'X is rate limiting right now. Try again in a few minutes.' : `X said no: ${e.message}`);
  ctx.addRoutes({
    async 'POST /settings/x/scheduled'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const v = bodyFrom(p.u.id, p.f); if (v.error) return back(res, v.error);
      try { await call(p.u.id, 'POST', '/2/broadcasts/scheduled', v.value); } catch (e) { return back(res, friendly(e)); }
      await loadSched(p.u.id, true); back(res, '', 'x_scheduled');
    },
    async 'POST /settings/x/scheduled/update'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const id = String(p.f.id || ''); if (!/^\d{1,19}$/.test(id)) return back(res, 'Unknown scheduled stream.');
      const cur = ((sched.get(p.u.id) || {}).items || []).find((x) => x.id === id) || {};
      const v = bodyFrom(p.u.id, p.f, cur); if (v.error) return back(res, v.error);
      try { await call(p.u.id, 'PUT', `/2/broadcasts/scheduled/${id}`, { scheduled_broadcast_id: id, ...v.value }); } catch (e) { return back(res, friendly(e)); }
      await loadSched(p.u.id, true); back(res, '', 'x_scheduled');
    },
    async 'POST /settings/x/scheduled/delete'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const id = String(p.f.id || ''); if (!/^\d{1,19}$/.test(id)) return back(res, 'Unknown scheduled stream.');
      try { await call(p.u.id, 'DELETE', `/2/broadcasts/scheduled/${id}`); } catch (e) { return back(res, friendly(e)); }
      await loadSched(p.u.id, true); back(res, '', 'x_scheduled_removed');
    },
    async 'POST /settings/x/scheduled/live'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const id = String(p.f.id || ''); if (!/^\d{1,19}$/.test(id)) return back(res, 'Unknown scheduled stream.');
      try { await call(p.u.id, 'POST', `/2/broadcasts/scheduled/${id}/live`); } catch (e) { return back(res, friendly(e)); }
      nextAt.delete(p.u.id); poll(p.u.id).catch(() => {}); await loadSched(p.u.id, true); back(res, '', 'x_live');
    },
    async 'POST /settings/x/scheduled/refresh'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      await loadSched(p.u.id, true); nextAt.delete(p.u.id); await poll(p.u.id).catch(() => {}); back(res, '', '');
    },
    'GET /api/x/live'(req, res) {
      const u = ctx.auth.currentUser(req); if (!u) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, summary(u.id), { 'Cache-Control': 'no-store' });
    },
  });
  // ---- what the UI uses
  function summary(uid) {
    const i = info.get(uid) || {}; const b = i.broadcast || null; const last = qs.last.get(uid);
    return { access: access(uid), live: !!i.live, broadcast: i.live ? b : null, recap: last ? { title: last.title, peak: last.peak_watching, watched: last.total_watched, start_ms: last.start_ms, live: !last.end_ms } : null };
  }
  const liveInfo = (uid) => { const i = info.get(uid); return i && i.live && i.broadcast ? i.broadcast : null; };
  const fmt = (ms, zone) => new Date(ms).toLocaleString('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  function panel(uid, csrf, esc) {
    const a = access(uid); if (a === 'not_connected' || a === 'keys_missing') return '';
    const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
    if (a === 'needs_scope') return `<section class="x-sub" id="x-scheduled" data-x-access="needs_scope"><h4>Livestream</h4><p class="x-note">Reconnect X to allow live viewers, moderation and scheduling.</p><a class="btn btn-x small" href="/settings/x/connect">Reconnect X</a></section>`;
    if (a === 'needs_access') return `<section class="x-sub" id="x-scheduled" data-x-access="needs_access"><h4>Livestream</h4><p class="x-note"><span class="pill">Needs X Livestream access</span> Live viewers, moderation and scheduled streams turn on automatically once X approves this app.</p></section>`;
    const s = sched.get(uid) || { items: [], sources: [] }; if (!sched.has(uid)) loadSched(uid).catch(() => {});
    const zone = tzOf(uid); const sum = summary(uid); const b = sum.broadcast;
    const srcSel = (cur) => s.sources.length ? `<select name="source_id">${s.sources.map((x) => `<option value="${esc(x.id)}"${x.id === cur ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>` : `<input name="source_id" value="${esc(cur || '')}" placeholder="Source id (stream key)" maxlength="80">`;
    const chatSel = (cur) => `<select name="chat_option">${Object.entries(CHAT).map(([k, v]) => `<option value="${k}"${String(cur || '0') === k ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select>`;
    const tog = (name, on, label) => `<label class="switch"><input type="checkbox" role="switch" name="${name}" value="1"${on ? ' checked' : ''}><span class="track" aria-hidden="true"></span><span class="switch-label">${label}</span></label>`;
    const fields = (x = {}) => `<label>Title<input name="title" maxlength="200" value="${esc(x.title || '')}" placeholder="Live on X"></label>
<div class="x-grid"><label>Starts (${esc(zone)})<input type="datetime-local" name="start" required value="${esc(msToLocal(x.start, zone))}"></label><label>Hours<input type="number" name="hours" min="0.25" max="24" step="0.25" value="${x.start && x.end ? Math.round((x.end - x.start) / 900e3) / 4 : 2}"></label></div>
<div class="x-grid"><label>Source${srcSel(x.source_id)}</label><label>Who can chat${chatSel(x.chat_option)}</label></div>
<div class="x-toggles">${tog('replay', x.replay !== false, 'Replay')}${tog('manual', !!x.manual, 'I\u2019ll go live myself')}</div>`;
    const live = b ? `<div class="x-live" data-x-live="1">${b.image ? `<img src="${esc(b.image)}" alt="" width="96" height="54" loading="lazy">` : ''}<div><span class="pill live">LIVE</span> <b>${esc(b.title || 'Live on X')}</b><br><small class="muted">${b.watching.toLocaleString('en-US')} watching \u00b7 ${b.watched.toLocaleString('en-US')} watched</small>${b.share_url ? ` <a href="${esc(b.share_url)}" target="_blank" rel="noopener">Open on X</a>` : ''}</div></div>`
      : sum.recap ? `<p class="muted small">Last stream: ${esc(sum.recap.title || 'X live')} \u00b7 peak ${sum.recap.peak.toLocaleString('en-US')} watching \u00b7 ${sum.recap.watched.toLocaleString('en-US')} watched</p>` : '';
    const rows = s.items.length ? `<ul class="x-sched">${s.items.map((x) => `<li><div class="x-sched-row"><div><b>${esc(x.title || 'Live on X')}</b><br><small class="muted">${esc(fmt(x.start, zone))}${x.state ? ' \u00b7 ' + esc(x.state.toLowerCase().replace(/_/g, ' ')) : ''}</small></div>
<div class="row-btns"><form method="post" action="/settings/x/scheduled/live" class="inline" data-confirm="Go live on X now?">${h}<input type="hidden" name="id" value="${esc(x.id)}"><button type="submit" class="btn-x small">Go live</button></form><form method="post" action="/settings/x/scheduled/delete" class="inline" data-confirm="Delete this scheduled stream on X?">${h}<input type="hidden" name="id" value="${esc(x.id)}"><button type="submit" class="ghost small danger-text">Delete</button></form></div></div>
<details><summary>Edit</summary><form method="post" action="/settings/x/scheduled/update" class="x-form">${h}<input type="hidden" name="id" value="${esc(x.id)}">${fields(x)}<button type="submit" class="small">Save</button></form></details></li>`).join('')}</ul>` : '<p class="muted small">No scheduled X streams.</p>';
    return `<section class="x-sub" id="x-scheduled" data-x-access="ok"><div class="x-sub-head"><h4>Livestream</h4><form method="post" action="/settings/x/scheduled/refresh" class="inline">${h}<button type="submit" class="ghost small">Refresh</button></form></div>${live}
<h5>Scheduled streams</h5>${s.error ? `<p class="muted small">${esc(s.error)}</p>` : ''}${rows}
<details class="x-new"><summary class="btn secondary small">Schedule a stream</summary><form method="post" action="/settings/x/scheduled" class="x-form">${h}${fields()}<button type="submit" class="btn-x small">Schedule on X</button></form></details></section>`;
  }
  return { poll, tick, summary, liveInfo, access, modCap, mute, unmute, loadSched, backfill, panel, isLive, localToMs, noteBroadcast, poke: (uid) => { nextAt.delete(uid); return poll(uid).catch(() => null); }, stop: () => timer && clearInterval(timer) };
}
module.exports = { createXLive, isLive };
