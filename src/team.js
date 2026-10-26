'use strict';
// Team roles per streamer account (owner + up to 5 moderators, 3 editors, 1 admin).
//  - Members are other registered users; invites stay pending until accepted.
//  - "Managing" another channel = cookie naming the owner id. It is NEVER trusted: every request re-checks an active
//    membership in the DB (so removal is immediate) and the gate in src/app.js applies team-perms.allowed() to every
//    route (default deny). Open live streams (SSE) of a removed member are closed at once.
//  - Audit log of role changes and every state-changing request made by a team member (path only, never bodies).
const H = require('./http');
const { parseCookies, cookieString, addCookie } = require('./http');
const P = require('./team-perms');

function createTeam(ctx) {
  const { store, cfg } = ctx;
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS team_members (owner_id INTEGER NOT NULL, member_id INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      invited_by INTEGER, created_at INTEGER NOT NULL, accepted_at INTEGER, PRIMARY KEY (owner_id, member_id));
    CREATE INDEX IF NOT EXISTS team_members_member ON team_members(member_id);
    CREATE TABLE IF NOT EXISTS team_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS team_audit_owner ON team_audit(owner_id, id);`);
  const q = {
    get: db.prepare('SELECT * FROM team_members WHERE owner_id = ? AND member_id = ?'),
    active: db.prepare("SELECT role FROM team_members WHERE owner_id = ? AND member_id = ? AND status = 'active'"),
    members: db.prepare('SELECT t.*, u.username FROM team_members t JOIN users u ON u.id = t.member_id WHERE t.owner_id = ? ORDER BY t.role, u.username'),
    count: db.prepare('SELECT COUNT(*) AS n FROM team_members WHERE owner_id = ? AND role = ?'),
    channels: db.prepare("SELECT t.owner_id, t.role, u.username FROM team_members t JOIN users u ON u.id = t.owner_id WHERE t.member_id = ? AND t.status = 'active' ORDER BY u.username"),
    invites: db.prepare("SELECT t.owner_id, t.role, t.created_at, u.username FROM team_members t JOIN users u ON u.id = t.owner_id WHERE t.member_id = ? AND t.status = 'pending' ORDER BY t.created_at"),
    insert: db.prepare("INSERT INTO team_members (owner_id, member_id, role, status, invited_by, created_at) VALUES (?, ?, ?, 'pending', ?, ?)"),
    accept: db.prepare("UPDATE team_members SET status = 'active', accepted_at = ? WHERE owner_id = ? AND member_id = ? AND status = 'pending'"),
    del: db.prepare('DELETE FROM team_members WHERE owner_id = ? AND member_id = ?'),
    audit: db.prepare('INSERT INTO team_audit (owner_id, actor_id, action, detail, ts) VALUES (?, ?, ?, ?, ?)'),
    auditList: db.prepare('SELECT a.*, u.username AS actor FROM team_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE a.owner_id = ? ORDER BY a.id DESC LIMIT ?'),
    prune: db.prepare('DELETE FROM team_audit WHERE owner_id = ? AND id <= (SELECT id FROM team_audit WHERE owner_id = ? ORDER BY id DESC LIMIT 1 OFFSET 500)'),
  };
  const audit = (ownerId, actorId, action, detail = '') => { q.audit.run(ownerId, actorId, action, String(detail).slice(0, 200), Date.now()); try { q.prune.run(ownerId, ownerId); } catch { /* ignore */ } };
  const cookieName = (req) => (ctx.auth.secureFor(req) ? '__Host-mg' : 'mg');
  const streams = new Map();   // `${ownerId}:${memberId}` -> Set(res)

  // the channel the request acts on. { me, owner, role } ; role 'owner' when on one's own account.
  function resolve(req, me) {
    if (req._team !== undefined) return req._team;
    let t = { me, owner: me, role: 'owner', stale: false };
    const raw = cfg.local ? null : parseCookies(req)[cookieName(req)];
    if (raw && /^\d{1,12}$/.test(raw) && Number(raw) !== me.id) {
      const row = q.active.get(Number(raw), me.id);
      const owner = row ? store.getUser(Number(raw)) : null;
      t = owner ? { me, owner, role: row.role, stale: false } : { ...t, stale: true };
    }
    req._team = t;
    return t;
  }
  // nav info: role + channel switcher + pending invites (attached to the user object the views receive)
  function navInfo(t) {
    return { role: t.role, me: { id: t.me.id, username: t.me.username }, ownerName: t.owner.username,
      channels: cfg.local ? [] : q.channels.all(t.me.id).map((c) => ({ id: c.owner_id, username: c.username, role: c.role })),
      invites: cfg.local ? 0 : q.invites.all(t.me.id).length };
  }

  // gate for every request (src/app.js): false = response already sent
  function gate(req, res, method, pathname) {
    const me = ctx.auth.currentRealUser(req);
    if (!me) return true;
    const t = resolve(req, me);
    if (t.stale) {   // membership gone (removed / left): drop the cookie; never fall back silently mid-action
      addCookie(res, cookieString(cookieName(req), '', { maxAge: 0, secure: ctx.auth.secureFor(req) }));
      if (method !== 'GET' || pathname.startsWith('/api/')) { H.json(res, 403, { error: 'Your access to that channel was removed.' }); return false; }
      req._team = { me, owner: me, role: 'owner', stale: false };
      return true;
    }
    if (P.allowed(t.role, method, pathname)) {
      if (t.role !== 'owner' && method !== 'GET' && !/^\/(team|logout)/.test(pathname)) audit(t.owner.id, me.id, 'action', `${method} ${pathname}`);
      return true;
    }
    const msg = `Your role (${P.ROLE_LABEL[t.role]}) on ${t.owner.username}'s channel can't open this. Only the owner can.`;
    if (method === 'GET' && (req.headers.accept || '').includes('text/html')) H.html(res, 403, require('./views').errorPage(403, msg, ctx.auth.currentUser(req)));
    else H.json(res, 403, { error: msg });
    return false;
  }
  function trackStream(req, res) {
    const t = req._team; if (!t || t.role === 'owner') return;
    const k = `${t.owner.id}:${t.me.id}`;
    if (!streams.has(k)) streams.set(k, new Set());
    streams.get(k).add(res); res.on('close', () => { const s = streams.get(k); if (s) { s.delete(res); if (!s.size) streams.delete(k); } });
  }
  function kick(ownerId, memberId) {
    const s = streams.get(`${ownerId}:${memberId}`); if (!s) return;
    for (const r of s) { try { r.write('event: revoked\ndata: {}\n\n'); r.end(); } catch { /* ignore */ } }
    streams.delete(`${ownerId}:${memberId}`);
  }

  // ---- team management (actor = real user; channel = the one being managed, re-checked) ----
  function manageable(t) { return P.can(t.role, 'team'); }
  function invite(t, username, role) {
    if (!['mod', 'editor', 'admin'].includes(role)) return 'Pick a role.';
    if (role === 'admin' && t.role !== 'owner') return 'Only the owner can assign the admin.';
    const name = String(username || '').trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(name)) return 'Enter a valid username.';
    const u = store.getUserByUsername(name) || db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE LIMIT 1').get(name);
    if (!u) return 'No user with that username.';
    if (u.id === t.owner.id) return 'The owner is already on the team.';
    if (q.get.get(t.owner.id, u.id)) return `${u.username} is already invited or on the team.`;
    if (q.count.get(t.owner.id, role).n >= P.LIMITS[role]) return `Limit reached: at most ${P.LIMITS[role]} ${P.ROLE_LABEL[role].toLowerCase()}${P.LIMITS[role] > 1 ? 's' : ''}.`;
    q.insert.run(t.owner.id, u.id, role, t.me.id, Date.now());
    audit(t.owner.id, t.me.id, 'invite', `${u.username} as ${P.ROLE_LABEL[role]}`);
    return null;
  }
  function remove(t, memberId) {
    const row = q.get.get(t.owner.id, memberId);
    if (!row) return 'Not on this team.';
    if (row.role === 'admin' && t.role !== 'owner') return 'Only the owner can remove the admin.';
    q.del.run(t.owner.id, memberId); kick(t.owner.id, memberId);
    const u = store.getUser(memberId);
    audit(t.owner.id, t.me.id, row.status === 'pending' ? 'cancel invite' : 'remove', `${u ? u.username : memberId} (${P.ROLE_LABEL[row.role]})`);
    return null;
  }

  const setCookie = (req, res, ownerId) => addCookie(res, cookieString(cookieName(req), ownerId ? String(ownerId) : '', { maxAge: ownerId ? 30 * 86400 : 0, secure: ctx.auth.secureFor(req) }));
  async function form(req, res) {
    const me = ctx.auth.currentRealUser(req);
    if (!me) { H.redirect(res, '/login'); return null; }
    const f = await H.readForm(req);
    if (!ctx.auth.csrfOk(req, res, f._csrf)) { H.html(res, 403, require('./views').errorPage(403, 'Your session expired. Reload the page and try again.', ctx.auth.currentUser(req))); return null; }
    if (!ctx.limits.settings.hit('team' + me.id, 30, 60e3).ok) { H.html(res, 429, require('./views').errorPage(429, 'Too many requests. Try again in a minute.', me)); return null; }
    return { me, f, t: resolve(req, me) };
  }
  const back = (res, code) => H.redirect(res, '/team' + (code ? `?m=${encodeURIComponent(code)}` : ''));

  ctx.addRoutes({
    'GET /team'(req, res) {
      const me = ctx.auth.currentRealUser(req);
      if (!me) return H.redirect(res, '/login', 302);
      if (cfg.local) return H.html(res, 200, require('./views-team').teamPage({ user: ctx.auth.currentUser(req), csrf: ctx.auth.csrfToken(req, res), local: true }));
      const t = resolve(req, me);
      const canManage = manageable(t);
      H.html(res, 200, require('./views-team').teamPage({
        user: ctx.auth.currentUser(req), csrf: ctx.auth.csrfToken(req, res), t, canManage, msg: String(req.query.get('m') || '').slice(0, 200),
        members: canManage ? q.members.all(t.owner.id) : [], counts: Object.fromEntries(['mod', 'editor', 'admin'].map((r) => [r, q.count.get(t.owner.id, r).n])),
        audit: canManage ? q.auditList.all(t.owner.id, 50) : [], links: canManage && ctx.growth ? ctx.growth.listInvites(t.owner.id) : [], base: H.baseUrl(req, cfg), invites: q.invites.all(me.id), channels: q.channels.all(me.id),
      }));
    },
    async 'POST /team/invite'(req, res) {
      const p = await form(req, res); if (!p) return;
      if (!manageable(p.t)) return H.json(res, 403, { error: 'Only the owner or the admin can manage the team.' });
      if (!String(p.f.username || '').trim()) {   // blank username: make an invite link instead
        const r = ctx.growth.createInvite(p.t, { role: p.f.role, days: p.f.days, uses: p.f.uses });
        return back(res, r.error || 'Invite link created. Copy it below and send it to them.');
      }
      back(res, invite(p.t, p.f.username, p.f.role) || 'Invite sent. It is pending until they accept.');
    },
    async 'POST /team/invite/revoke'(req, res) {
      const p = await form(req, res); if (!p) return;
      if (!manageable(p.t)) return H.json(res, 403, { error: 'Only the owner or the admin can manage the team.' });
      ctx.growth.revoke(p.t, p.f.invite_id); back(res, 'Invite link revoked.');
    },
    async 'POST /team/remove'(req, res) {
      const p = await form(req, res); if (!p) return;
      if (!manageable(p.t)) return H.json(res, 403, { error: 'Only the owner or the admin can manage the team.' });
      back(res, remove(p.t, Number(p.f.member_id)) || 'Removed. Their access ended immediately.');
    },
    async 'POST /team/respond'(req, res) {
      const p = await form(req, res); if (!p) return;
      const ownerId = Number(p.f.owner_id); const row = q.get.get(ownerId, p.me.id);
      if (!row || row.status !== 'pending') return back(res, 'That invite no longer exists.');
      if (p.f.action === 'accept') { q.accept.run(Date.now(), ownerId, p.me.id); audit(ownerId, p.me.id, 'accept', `${p.me.username} joined as ${P.ROLE_LABEL[row.role]}`); return back(res, 'Invite accepted. Use "Managing" in the menu to switch channels.'); }
      q.del.run(ownerId, p.me.id); audit(ownerId, p.me.id, 'decline', `${p.me.username} declined ${P.ROLE_LABEL[row.role]}`);
      back(res, 'Invite declined.');
    },
    async 'POST /team/leave'(req, res) {
      const p = await form(req, res); if (!p) return;
      const ownerId = Number(p.f.owner_id); const row = q.get.get(ownerId, p.me.id);
      if (row) { q.del.run(ownerId, p.me.id); kick(ownerId, p.me.id); audit(ownerId, p.me.id, 'leave', `${p.me.username} left (${P.ROLE_LABEL[row.role]})`); }
      if (p.t.owner.id === ownerId) setCookie(req, res, 0);
      back(res, 'You left that team.');
    },
    async 'POST /team/switch'(req, res) {
      const p = await form(req, res); if (!p) return;
      const ownerId = Number(p.f.owner_id);
      if (!ownerId || ownerId === p.me.id) { setCookie(req, res, 0); return H.redirect(res, '/dashboard'); }
      const row = q.active.get(ownerId, p.me.id);
      if (!row) return back(res, 'You are not on that team.');
      setCookie(req, res, ownerId);
      H.redirect(res, P.can(row.role, 'view') ? '/dashboard' : '/alerts');
    },
  });
  return { resolve, navInfo, gate, trackStream, kick, audit, LIMITS: P.LIMITS };
}
module.exports = { createTeam };
