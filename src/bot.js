'use strict';
// Chat commands bot: custom !commands and recurring timers, replying as the streamer's own connected account.
//   GET  /commands                 page (owner/admin/editor edit; mods toggle on/off)
//   POST /commands                 action=add_cmd|save_cmd|del_cmd|add_timer|save_timer|del_timer   (edit)
//   POST /commands/toggle          kind=cmd|timer, id                                                 (mod|edit)
// Posting (official APIs only): Kick POST /public/v1/chat (chat:write), Twitch POST /helix/chat/messages (user:write:chat),
// YouTube liveChatMessages.insert (youtube scope, 50 quota units each). Rumble has no chat posting API; X is gated on
// Livestream API approval. Stored in table bot_cfg (JSON per channel). Never replies to itself (replies can't start with "!").
const H = require('./http');
const { isModerator } = require('./chat/model');

const PLATFORMS = ['kick', 'rumble', 'twitch', 'x', 'youtube'];
const NAMES = { kick: 'Kick', rumble: 'Rumble', twitch: 'Twitch', x: 'X', youtube: 'YouTube' };
const HELIX = 'https://api.twitch.tv/helix', YT = 'https://www.googleapis.com/youtube/v3';
const MAX_CMDS = 50, MAX_TIMERS = 10, MAX_REPLY = 400, SEND_PER_MIN = 20;
const CTRL = /[\u0000-\u001f\u007f]/g;
const clean = (s, n) => String(s == null ? '' : s).replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const allOn = () => Object.fromEntries(PLATFORMS.map((p) => [p, true]));
const rid = (pre) => pre + Math.random().toString(36).slice(2, 9);

function defaults() {
  const c = (name, reply) => ({ id: rid('c'), name, reply, enabled: true, platforms: allOn(), cooldown: 10, user_cooldown: 30, mod_only: false });
  return {
    commands: [c('discord', ''), c('streamertools', 'Free stream tools I use: https://offbrandstreamertools.stream'), c('tip', 'Support the stream: {tiplink}'), c('antislave', '')],
    timers: [{ id: rid('t'), name: 'Tip reminder', messages: ['Enjoying the stream? Tips go straight to me: {tiplink}'], interval_min: 15, min_lines: 10, enabled: false, platforms: allOn() }],
  };
}
function normCmd(c) {
  const o = c && typeof c === 'object' ? c : {};
  const pl = {}; for (const p of PLATFORMS) pl[p] = !o.platforms || o.platforms[p] !== false;
  return { id: /^c[0-9a-z]{1,12}$/.test(o.id) ? o.id : rid('c'), name: clean(o.name, 30).toLowerCase().replace(/^!+/, '').replace(/[^a-z0-9_-]/g, ''), reply: clean(o.reply, MAX_REPLY),
    enabled: o.enabled !== false, platforms: pl, cooldown: Math.max(0, Math.min(3600, Math.round(Number(o.cooldown) || 0))), user_cooldown: Math.max(0, Math.min(3600, Math.round(Number(o.user_cooldown) || 0))), mod_only: !!o.mod_only };
}
function normTimer(t) {
  const o = t && typeof t === 'object' ? t : {};
  const pl = {}; for (const p of PLATFORMS) pl[p] = !o.platforms || o.platforms[p] !== false;
  const msgs = (Array.isArray(o.messages) ? o.messages : []).map((m) => clean(m, MAX_REPLY)).filter(Boolean).slice(0, 10);
  return { id: /^t[0-9a-z]{1,12}$/.test(o.id) ? o.id : rid('t'), name: clean(o.name, 40) || 'Timer', messages: msgs, interval_min: Math.max(5, Math.min(240, Math.round(Number(o.interval_min) || 15))),
    min_lines: Math.max(0, Math.min(500, Math.round(Number(o.min_lines) || 0))), enabled: !!o.enabled, platforms: pl };
}

function createBot(ctx) {
  const { store, cfg } = ctx;
  const db = store.db;
  db.exec('CREATE TABLE IF NOT EXISTS bot_cfg (user_id INTEGER PRIMARY KEY, cfg TEXT NOT NULL)');
  const q = { get: db.prepare('SELECT cfg FROM bot_cfg WHERE user_id = ?'), put: db.prepare('INSERT INTO bot_cfg (user_id, cfg) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET cfg = excluded.cfg'), all: db.prepare('SELECT user_id, cfg FROM bot_cfg') };
  const fetchImpl = (...a) => (ctx.fetchImpl || cfg.fetchImpl || globalThis.fetch)(...a);
  function load(uid) {
    const r = q.get.get(uid);
    if (!r) { const d = defaults(); q.put.run(uid, JSON.stringify(d)); return d; }
    let j = {}; try { j = JSON.parse(r.cfg) || {}; } catch { j = {}; }
    return { commands: (Array.isArray(j.commands) ? j.commands : []).slice(0, MAX_CMDS).map(normCmd), timers: (Array.isArray(j.timers) ? j.timers : []).slice(0, MAX_TIMERS).map(normTimer) };
  }
  const save = (uid, c) => q.put.run(uid, JSON.stringify(c));
  const rt = new Map();   // uid -> { cmdAt, userAt, lines: {p:n}, timerAt: {id: ms}, timerLines: {id:{p:n}}, rot: {id:i}, sent: [ms] }
  const runtime = (uid) => { let r = rt.get(uid); if (!r) { r = { cmdAt: new Map(), userAt: new Map(), lines: {}, timerAt: {}, timerBase: {}, rot: {}, sent: [], log: [] }; rt.set(uid, r); } return r; };

  // ---------------------------------------------------------------- platform posting
  async function jfetch(url, opts, who) {
    const r = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(10000) });
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; }
    if (!r.ok) { const m = (j && ((j.error && j.error.message) || j.message || (typeof j.error === 'string' && j.error))) || r.statusText; throw Object.assign(new Error(`${who} ${r.status}: ${String(m).slice(0, 140)}`), { status: r.status }); }
    return j;
  }
  const kickAdapter = (uid) => { try { const st = ctx.chat && ctx.chat.ensureUser(uid); const k = st && st.adapters.kick; return k && k.account && k.account() ? k : null; } catch { return null; } };
  const ytChat = new Map();   // uid -> { id, exp }
  const senders = {
    kick: {
      cap(uid) {
        const k = kickAdapter(uid);
        if (!k) return { can: false, why: 'Kick not connected', fix: ctx.chat && ctx.chat.cfg.kick.enabled ? '/settings/kick/connect' : null };
        return k.capabilities().chatWrite ? { can: true } : { can: false, why: 'Reconnect Kick to allow sending chat', fix: '/settings/kick/connect' };
      },
      async send(uid, text) { const k = kickAdapter(uid); const a = k.account(); await k.call((t) => k.api.sendChat(t, { broadcasterUserId: a.broadcaster_user_id, content: text })); },
    },
    twitch: {
      cap(uid) {
        const a = ctx.twitchAuth && ctx.twitchAuth.account(uid);
        if (!a) return { can: false, why: 'Twitch not connected', fix: ctx.twitchAuth && ctx.twitchAuth.enabled() ? '/settings/twitch/connect' : null };
        return ctx.twitchAuth.scopes(uid).includes('user:write:chat') ? { can: true } : { can: false, why: 'Reconnect Twitch to allow sending chat', fix: '/settings/twitch/connect' };
      },
      async send(uid, text) {
        const a = ctx.twitchAuth.account(uid); const tok = await ctx.twitchAuth.bearer(uid);
        const j = await jfetch((cfg.twitchHelixBase || HELIX) + '/chat/messages', { method: 'POST', headers: { 'Client-Id': ctx.twitchAuth.clientId(uid), Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ broadcaster_id: a.user_id, sender_id: a.user_id, message: text.slice(0, 500) }) }, 'Twitch');
        const d = j && j.data && j.data[0]; if (d && d.is_sent === false) throw new Error('Twitch dropped it: ' + ((d.drop_reason && d.drop_reason.message) || 'unknown'));
      },
    },
    youtube: {
      cap(uid) {
        const m = ctx.youtubeAuth && ctx.youtubeAuth.mode(uid);
        if (m !== 'oauth') return { can: false, why: m ? 'Connect YouTube with Google sign-in (an API key can only read)' : 'YouTube not connected', fix: ctx.youtubeAuth && ctx.youtubeAuth.enabled() ? '/settings/youtube/connect' : null };
        return ctx.youtubeAuth.canWrite(uid) ? { can: true, note: 'Each message uses 50 YouTube API quota units' } : { can: false, why: 'Reconnect YouTube to allow sending chat', fix: '/settings/youtube/connect' };
      },
      async send(uid, text) {
        const tok = await ctx.youtubeAuth.bearer(uid); const base = cfg.youtubeApiBase || YT; const hdr = { Authorization: `Bearer ${tok}` };
        let c = ytChat.get(uid);
        if (!c || c.exp < Date.now()) {
          const j = await jfetch(base + '/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=1', { headers: hdr }, 'YouTube');
          const b = j && j.items && j.items[0]; if (!b || !b.snippet || !b.snippet.liveChatId) throw new Error('No live YouTube broadcast right now');
          c = { id: b.snippet.liveChatId, exp: Date.now() + 5 * 60e3 }; ytChat.set(uid, c);
        }
        try {
          await jfetch(base + '/liveChat/messages?part=snippet', { method: 'POST', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ snippet: { liveChatId: c.id, type: 'textMessageEvent', textMessageDetails: { messageText: text.slice(0, 200) } } }) }, 'YouTube');
        } catch (e) {
          ytChat.delete(uid);   // the broadcast may have changed: look up a fresh chat id next time
          if (/quota/i.test(e.message)) throw Object.assign(new Error('YouTube API daily quota used up (resets at midnight Pacific)'), { status: e.status, quota: true });
          throw e;
        }
      },
    },
    rumble: { cap: () => ({ can: false, why: "Rumble has no API for posting chat, so the bot can't reply there" }), async send() { throw new Error('Rumble cannot post'); } },
    x: {
      cap(uid) {
        let s = null; try { s = ctx.xAuth && ctx.xAuth.state(uid); } catch { s = null; }
        if (!s || ['keys_missing', 'not_connected'].includes(s.state)) return { can: false, why: 'X not connected' };
        return { can: false, why: s.state === 'subscribed' ? 'X chat replies are coming soon' : 'Waiting on X to approve Livestream access' };
      },
      async send() { throw new Error('X posting is not available yet'); },
    },
  };
  const caps = (uid) => Object.fromEntries(PLATFORMS.map((p) => { try { return [p, senders[p].cap(uid)]; } catch { return [p, { can: false, why: 'Unavailable' }]; } }));

  function vars(uid, text, msg) {
    const u = store.getUser(uid) || {}; const base = cfg.publicUrl || 'https://offbrandstreamertools.stream';
    return text.replace(/\{(user|tiplink|channel|platform)\}/g, (_, k) => ({ user: msg ? (msg.displayName || msg.user || '') : '', tiplink: `${base}/tip/${u.username || ''}`, channel: u.username || '', platform: msg ? NAMES[msg.platform] || '' : '' }[k])).replace(/^!+/, '').trim();
  }
  async function post(uid, platform, text, why) {
    const r = runtime(uid); const now = Date.now();
    r.sent = r.sent.filter((t) => now - t < 60e3);
    if (r.sent.length >= SEND_PER_MIN) return { ok: false, error: 'rate limited' };
    const s = senders[platform]; if (!s || !s.cap(uid).can) return { ok: false, error: 'cannot post' };
    r.sent.push(now);
    try { await s.send(uid, text); note(uid, { platform, text, why, ok: true }); return { ok: true }; }
    catch (e) { note(uid, { platform, text, why, ok: false, error: String(e.message).slice(0, 160) }); return { ok: false, error: e.message }; }
  }
  function note(uid, e) { const r = runtime(uid); r.log.unshift({ ts: Date.now(), ...e }); r.log.length = Math.min(r.log.length, 20); }

  // ---------------------------------------------------------------- incoming chat
  function onMessage(uid, msg) {
    if (!msg || msg.kind !== 'chat' || !PLATFORMS.includes(msg.platform)) return null;
    const r = runtime(uid); r.lines[msg.platform] = (r.lines[msg.platform] || 0) + 1;
    const m = /^!([a-z0-9_-]{1,30})\b/i.exec(String(msg.text || '').trim()); if (!m) return null;
    const c = load(uid).commands.find((x) => x.name === m[1].toLowerCase());
    if (!c || !c.enabled || !c.reply || !c.platforms[msg.platform]) return null;
    if (c.mod_only && !isModerator(msg)) return null;
    try { if (!senders[msg.platform].cap(uid).can) return null; } catch { return null; }
    const now = Date.now(); const who = msg.platform + ':' + String(msg.user || '').toLowerCase();
    if (now - (r.cmdAt.get(c.id) || 0) < c.cooldown * 1000) return null;
    if (now - (r.userAt.get(c.id + '|' + who) || 0) < c.user_cooldown * 1000) return null;
    r.cmdAt.set(c.id, now); r.userAt.set(c.id + '|' + who, now);
    if (r.userAt.size > 5000) r.userAt.clear();
    return post(uid, msg.platform, vars(uid, c.reply, msg), '!' + c.name);
  }

  // ---------------------------------------------------------------- timers
  async function tick(now = Date.now()) {
    for (const row of q.all.all()) {
      let c; try { c = JSON.parse(row.cfg); } catch { continue; }
      const timers = (c.timers || []).map(normTimer).filter((t) => t.enabled && t.messages.length);
      if (!timers.length) continue;
      const uid = row.user_id; const r = runtime(uid); const cp = caps(uid);
      for (const t of timers) {
        if (!r.timerAt[t.id]) { r.timerAt[t.id] = now; r.timerBase[t.id] = { ...r.lines }; continue; }   // first sight: start the clock
        if (now - r.timerAt[t.id] < t.interval_min * 60e3) continue;
        const base = r.timerBase[t.id] || {};
        const targets = PLATFORMS.filter((p) => t.platforms[p] && cp[p].can && ((r.lines[p] || 0) - (base[p] || 0)) >= t.min_lines);
        if (!targets.length) continue;
        const i = (r.rot[t.id] || 0) % t.messages.length; r.rot[t.id] = i + 1;
        r.timerAt[t.id] = now; r.timerBase[t.id] = { ...r.lines };
        for (const p of targets) await post(uid, p, vars(uid, t.messages[i], null), 'timer: ' + t.name);
      }
    }
  }
  const iv = setInterval(() => { tick().catch(() => {}); }, 30e3); if (iv.unref) iv.unref();

  // ---------------------------------------------------------------- page
  const V = () => require('./views');
  function canEdit(u) { return !u.team || ['owner', 'admin', 'editor'].includes(u.team.role); }
  function page(req, res, u, { flash, error, status = 200 } = {}) {
    const { esc, layout } = V(); const c = load(u.id); const cp = caps(u.id); const edit = canEdit(u); const r = runtime(u.id);
    const csrf = ctx.auth.csrfToken(req, res); const h = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
    const pi = (p) => `<span class="pi pi-${p}" aria-hidden="true"></span>`;
    const capRow = PLATFORMS.map((p) => { const x = cp[p]; return `<li class="bc-cap ${x.can ? 'ok' : 'no'}">${pi(p)}<b>${NAMES[p]}</b><span class="pill ${x.can ? 'ok' : /not connected/i.test(x.why) ? '' : 'warn'}">${x.can ? 'can reply' : /not connected/i.test(x.why) ? 'not connected' : "can't post"}</span><small class="muted">${esc(x.can ? (x.note || 'Replies as your account') : x.why)}${!x.can && x.fix ? ` &middot; <a href="${esc(x.fix)}">${/Reconnect/.test(x.why) ? 'Reconnect' : 'Connect'}</a>` : ''}</small></li>`; }).join('');
    const plats = (o, dis) => `<div class="bc-plats" role="group" aria-label="Platforms">${PLATFORMS.map((p) => `<label class="bc-pl" title="${esc(cp[p].can ? NAMES[p] : NAMES[p] + ': ' + cp[p].why)}"><input type="checkbox" name="p_${p}" value="1"${o.platforms[p] ? ' checked' : ''}${dis}>${pi(p)}<span>${NAMES[p]}</span></label>`).join('')}</div>`;
    const tog = (kind, o) => `<form method="post" action="/commands/toggle" class="inline">${h}<input type="hidden" name="kind" value="${kind}"><input type="hidden" name="id" value="${esc(o.id)}"><button type="submit" class="bc-tog${o.enabled ? ' on' : ''}" aria-pressed="${o.enabled}" title="${o.enabled ? 'On: click to turn off' : 'Off: click to turn on'}"><i></i><span>${o.enabled ? 'On' : 'Off'}</span></button></form>`;
    const dis = edit ? '' : ' disabled';
    const cmds = c.commands.map((o) => `<li class="bc-item${o.enabled ? '' : ' off'}"><div class="bc-head">${tog('cmd', o)}<code class="bc-name">!${esc(o.name)}</code>${!o.reply ? '<span class="pill warn">no reply yet</span>' : ''}${o.mod_only ? '<span class="pill">mods only</span>' : ''}</div>
<form method="post" action="/commands" class="bc-form">${h}<input type="hidden" name="action" value="save_cmd"><input type="hidden" name="id" value="${esc(o.id)}">
<div class="bc-grid"><label>Command<input name="name" value="${esc(o.name)}" maxlength="30" pattern="!?[A-Za-z0-9_-]+" required${dis}></label>
<label class="bc-wide">Reply<input name="reply" value="${esc(o.reply)}" maxlength="${MAX_REPLY}" placeholder="${o.name === 'discord' ? 'Join the Discord: https://discord.gg/…' : o.name === 'antislave' ? 'My AntiSlave page: https://…' : 'Text the bot posts'}"${dis}></label>
<label>Cooldown (s)<input type="number" name="cooldown" min="0" max="3600" value="${o.cooldown}"${dis}></label><label>Per user (s)<input type="number" name="user_cooldown" min="0" max="3600" value="${o.user_cooldown}"${dis}></label>
<label class="bc-chk"><input type="checkbox" name="mod_only" value="1"${o.mod_only ? ' checked' : ''}${dis}> Mods only</label></div>
${plats(o, dis)}${edit ? `<div class="bc-actions"><button type="submit">Save</button><button type="submit" name="action" value="del_cmd" class="ghost danger">Delete</button></div>` : ''}</form></li>`).join('');
    const timers = c.timers.map((o) => `<li class="bc-item${o.enabled ? '' : ' off'}"><div class="bc-head">${tog('timer', o)}<b class="bc-name">${esc(o.name)}</b><span class="muted small">every ${o.interval_min} min${o.min_lines ? ` &middot; after ${o.min_lines}+ chat lines` : ''} &middot; ${o.messages.length} message${o.messages.length === 1 ? '' : 's'} (rotates)</span></div>
<form method="post" action="/commands" class="bc-form">${h}<input type="hidden" name="action" value="save_timer"><input type="hidden" name="id" value="${esc(o.id)}">
<div class="bc-grid"><label>Name<input name="name" value="${esc(o.name)}" maxlength="40"${dis}></label><label>Every (min)<input type="number" name="interval_min" min="5" max="240" value="${o.interval_min}"${dis}></label><label>Min chat lines since last<input type="number" name="min_lines" min="0" max="500" value="${o.min_lines}"${dis}></label>
<label class="bc-full">Messages (one per line, posted in turn)<textarea name="messages" rows="3" maxlength="4000"${dis}>${esc(o.messages.join('\n'))}</textarea></label></div>
${plats(o, dis)}${edit ? `<div class="bc-actions"><button type="submit">Save</button><button type="submit" name="action" value="del_timer" class="ghost danger">Delete</button></div>` : ''}</form></li>`).join('');
    const logHtml = r.log.length ? `<ul class="bc-log">${r.log.slice(0, 8).map((e) => `<li class="${e.ok ? 'ok' : 'bad'}">${pi(e.platform)}<span class="muted small">${esc(e.why)}</span> ${esc(e.text.slice(0, 80))}${e.ok ? '' : ` <small class="bad">${esc(e.error || '')}</small>`}</li>`).join('')}</ul>` : '<p class="muted small">Nothing posted yet.</p>';
    const body = `<div class="bc-pagehead"><h1>Commands &amp; timers</h1><p class="muted">Viewers type <code>!command</code> in chat and the bot replies as your account. Variables: <code>{user}</code> <code>{tiplink}</code> <code>{channel}</code> <code>{platform}</code>.${edit ? '' : ' You can turn commands and timers on or off; editing is for editors and the owner.'}</p></div>
${flash ? `<p class="flash ok" role="status">${esc(flash)}</p>` : ''}${error ? `<p class="flash err" role="alert">${esc(error)}</p>` : ''}
<section class="card"><h2>Where the bot can reply</h2><ul class="bc-caps">${capRow}</ul></section>
<section class="card"><div class="card-head"><h2>Commands</h2>${edit ? `<form method="post" action="/commands" class="inline">${h}<input type="hidden" name="action" value="add_cmd"><button type="submit" class="secondary"${c.commands.length >= MAX_CMDS ? ' disabled' : ''}>+ New command</button></form>` : ''}</div><ul class="bc-list">${cmds || '<li class="muted">No commands yet.</li>'}</ul></section>
<section class="card"><div class="card-head"><h2>Timers</h2>${edit ? `<form method="post" action="/commands" class="inline">${h}<input type="hidden" name="action" value="add_timer"><button type="submit" class="secondary"${c.timers.length >= MAX_TIMERS ? ' disabled' : ''}>+ New timer</button></form>` : ''}</div><p class="muted small">A timer posts only where the bot can reply, and only when enough chat has happened since its last post on that platform.</p><ul class="bc-list">${timers || '<li class="muted">No timers yet.</li>'}</ul></section>
<section class="card"><h2>Recent bot posts</h2>${logHtml}</section>`;
    H.html(res, status, layout({ title: 'Commands', active: 'commands', user: u, csrf, body, styles: ['bot.css'] }));
  }
  const FLASH = { saved: 'Saved.', added: 'Added.', deleted: 'Deleted.', toggled: 'Updated.' };
  const pform = (f) => { const pl = {}; for (const p of PLATFORMS) pl[p] = [].concat(f['p_' + p] || []).includes('1'); return pl; };
  ctx.addRoutes({
    'GET /commands'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      page(req, res, u, { flash: FLASH[String(req.query.get('saved') || '')] || null });
    },
    async 'POST /commands'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (!canEdit(p.u)) return page(req, res, p.u, { status: 403, error: 'Only editors and the owner can change commands.' });
      const c = load(p.u.id); const f = p.f; const a = String(f.action || ''); const id = String(f.id || '');
      const fail = (error) => page(req, res, p.u, { status: 400, error });
      let flash = 'saved';
      if (a === 'add_cmd') { if (c.commands.length >= MAX_CMDS) return fail(`Up to ${MAX_CMDS} commands.`); let n = 'newcommand', i = 1; while (c.commands.some((x) => x.name === n)) n = 'newcommand' + ++i; c.commands.push(normCmd({ name: n, reply: '', cooldown: 10, user_cooldown: 30 })); flash = 'added'; }
      else if (a === 'add_timer') { if (c.timers.length >= MAX_TIMERS) return fail(`Up to ${MAX_TIMERS} timers.`); c.timers.push(normTimer({ name: 'New timer', messages: [], interval_min: 15, min_lines: 5 })); flash = 'added'; }
      else if (a === 'del_cmd') { c.commands = c.commands.filter((x) => x.id !== id); flash = 'deleted'; }
      else if (a === 'del_timer') { c.timers = c.timers.filter((x) => x.id !== id); flash = 'deleted'; }
      else if (a === 'save_cmd') {
        const i = c.commands.findIndex((x) => x.id === id); if (i < 0) return fail('That command no longer exists.');
        const n = normCmd({ ...c.commands[i], name: f.name, reply: f.reply, cooldown: f.cooldown, user_cooldown: f.user_cooldown, mod_only: !!f.mod_only, platforms: pform(f) });
        if (!n.name) return fail('Command name: letters, numbers, - or _.');
        if (c.commands.some((x, j) => j !== i && x.name === n.name)) return fail(`!${n.name} already exists.`);
        if (/^[!/.]/.test(n.reply)) return fail("A reply can't start with ! / or . (it could trigger other bots).");
        c.commands[i] = n;
      } else if (a === 'save_timer') {
        const i = c.timers.findIndex((x) => x.id === id); if (i < 0) return fail('That timer no longer exists.');
        const msgs = String(f.messages || '').split(/\r?\n/).map((m) => clean(m, MAX_REPLY)).filter(Boolean);
        if (msgs.some((m) => /^[!/.]/.test(m))) return fail("A timer message can't start with ! / or .");
        c.timers[i] = normTimer({ ...c.timers[i], name: f.name, interval_min: f.interval_min, min_lines: f.min_lines, messages: msgs, platforms: pform(f) });
      } else return fail('Unknown action.');
      save(p.u.id, c);
      H.redirect(res, `/commands?saved=${flash}`);
    },
    async 'POST /commands/toggle'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      const c = load(p.u.id); const list = p.f.kind === 'timer' ? c.timers : c.commands;
      const o = list.find((x) => x.id === String(p.f.id || '')); if (!o) return page(req, res, p.u, { status: 400, error: 'Not found.' });
      o.enabled = !o.enabled; if (p.f.kind === 'timer' && o.enabled) { const r = runtime(p.u.id); delete r.timerAt[o.id]; }
      save(p.u.id, c); H.redirect(res, '/commands?saved=toggled');
    },
  });
  return { post, load, save, onMessage, tick, caps, senders, vars, runtime, defaults, PLATFORMS, stop: () => clearInterval(iv) };
}
module.exports = { createBot, normCmd, normTimer, PLATFORMS };
