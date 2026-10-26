'use strict';
// Stream team chat: a private chat per channel for the owner and the team (admin, editors, mods).
//  - Live via SSE (/api/team-chat/stream); every open stream of a member is registered with ctx.team.trackStream,
//    so removal from the team closes it immediately, and the gate re-checks membership on every request.
//  - History in SQLite, 30 days, at most 500 messages per channel.
//  - Only the owner (or admin) can delete messages; everyone can delete their own.
const H = require('./http');
const P = require('./team-perms');
const KEEP_MS = 30 * 86400e3;

function createTeamChat(ctx) {
  const { store } = ctx; const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS team_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      username TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS team_chat_owner ON team_chat(owner_id, id);`);
  const q = {
    add: db.prepare('INSERT INTO team_chat (owner_id, user_id, username, role, text, ts) VALUES (?, ?, ?, ?, ?, ?)'),
    hist: db.prepare('SELECT * FROM (SELECT * FROM team_chat WHERE owner_id = ? AND ts > ? ORDER BY id DESC LIMIT 200) ORDER BY id'),
    get: db.prepare('SELECT * FROM team_chat WHERE id = ? AND owner_id = ?'),
    del: db.prepare('DELETE FROM team_chat WHERE id = ? AND owner_id = ?'),
    prune: db.prepare('DELETE FROM team_chat WHERE owner_id = ? AND (ts < ? OR id <= (SELECT id FROM team_chat WHERE owner_id = ? ORDER BY id DESC LIMIT 1 OFFSET 500))'),
  };
  const subs = new Map();   // ownerId -> Set(res)
  const pub = (ownerId, ev, data) => { const s = subs.get(ownerId); if (!s) return; const line = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; for (const r of s) { try { r.write(line); } catch { /* ignore */ } } };
  const out = (m) => ({ id: m.id, user: m.username, uid: m.user_id, role: m.role, text: m.text, ts: m.ts });
  function who(req) {   // { me, owner, role } after the gate (membership re-checked in the DB)
    const me = ctx.auth.currentRealUser(req); if (!me) return null;
    return ctx.team ? ctx.team.resolve(req, me) : { me, owner: me, role: 'owner' };
  }
  const history = (ownerId) => q.hist.all(ownerId, Date.now() - KEEP_MS).map(out);
  function post(t, text) {
    const s = String(text || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 500);
    if (!s) return { error: 'Type a message.' };
    if (!ctx.limits.settings.hit('tchat' + t.me.id, 20, 10e3).ok) return { error: 'Slow down a little.' };
    const ts = Date.now(); const r = q.add.run(t.owner.id, t.me.id, t.me.username, t.role, s, ts);
    try { q.prune.run(t.owner.id, ts - KEEP_MS, t.owner.id); } catch { /* ignore */ }
    const m = out({ id: Number(r.lastInsertRowid), owner_id: t.owner.id, user_id: t.me.id, username: t.me.username, role: t.role, text: s, ts });
    pub(t.owner.id, 'msg', m); return { value: m };
  }
  function remove(t, id) {
    const m = q.get.get(Number(id), t.owner.id); if (!m) return { error: 'Message not found.' };
    if (m.user_id !== t.me.id && !P.can(t.role, 'team')) return { error: 'Only the owner or admin can delete other people\u2019s messages.' };
    q.del.run(m.id, t.owner.id); pub(t.owner.id, 'del', { id: m.id }); return { value: { id: m.id } };
  }
  const guard = (req, res) => { if (!ctx.jsonGuard(req, res)) return null; const t = who(req); if (!t) { H.json(res, 401, { error: 'not logged in' }); return null; } return t; };
  ctx.addRoutes({
    'GET /team-chat'(req, res) {   // pop-out / OBS custom dock (uses the login session)
      const t = who(req); if (!t) return H.redirect(res, '/login');
      const { esc } = require('./views');
      H.html(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<meta name="csrf" content="${esc(ctx.auth.csrfToken(req, res))}"><title>Team chat - ${esc(t.owner.username)}</title><link rel="icon" type="image/png" href="/static/icon-192.png">
<link rel="stylesheet" href="/static/style.css"><link rel="stylesheet" href="/static/team-chat.css"></head>
<body class="tc-pop"><h1 class="small">Team chat <span class="muted">&middot; ${esc(t.owner.username)}</span></h1><div class="team-chat" data-team-chat></div><script src="/static/team-chat.js"></script></body></html>`);
    },
    'GET /api/team-chat'(req, res) {
      const t = who(req); if (!t) return H.json(res, 401, { error: 'not logged in' });
      H.json(res, 200, { me: t.me.username, role: t.role, channel: t.owner.username, messages: history(t.owner.id) });
    },
    'GET /api/team-chat/stream'(req, res) {
      const t = who(req); if (!t) return H.json(res, 401, { error: 'not logged in' });
      const hdr = { ...H.SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' };
      res.writeHead(200, hdr); res.write('retry: 3000\n\n');
      res.write(`event: hello\ndata: ${JSON.stringify({ me: t.me.username, role: t.role, channel: t.owner.username, messages: history(t.owner.id) })}\n\n`);
      if (!subs.has(t.owner.id)) subs.set(t.owner.id, new Set());
      const set = subs.get(t.owner.id); set.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25e3);
      res.on('close', () => { clearInterval(ping); set.delete(res); if (!set.size) subs.delete(t.owner.id); });
      if (ctx.team) ctx.team.trackStream(req, res);   // removal from the team ends this stream at once
    },
    async 'POST /api/team-chat'(req, res) {
      const t = guard(req, res); if (!t) return;
      let b; try { b = await H.readJson(req, 4096); } catch { return H.json(res, 400, { error: 'bad JSON' }); }
      const r = b && b.delete ? remove(t, b.delete) : post(t, b && b.text);
      H.json(res, r.error ? 400 : 200, r.error ? { error: r.error } : r.value);
    },
  });
  return { history, post, remove };
}
module.exports = { createTeamChat };
