'use strict';
// Team invite links (/invite/<token>) and referral links (/r/<code>, or ?ref=<code> on any page).
//  - Invite link: random token, role, expiry (1/7/30 days), max uses (default single-use, 7 days). Visiting it signed
//    out remembers it (cookie) through sign-up / log in, then shows the confirm page; accepting joins the team at once.
//    Role caps (5 mods, 3 editors, 1 admin) are re-checked when the link is used. Owner/admin can copy or revoke.
//  - Referral: every user gets a code; visiting /r/<code> sets a 30-day cookie and sign-up records users.referred_by.
//    No payouts yet; referrals are listed in Settings (structured for rewards later).
const H = require('./http');
const { parseCookies, cookieString, addCookie } = require('./http');
const P = require('./team-perms');
const { newToken } = require('./crypto');

const EXPIRY_DAYS = [1, 7, 30];
const INV_RE = /^[A-Za-z0-9_-]{20,64}$/, REF_RE = /^[a-z0-9]{6,16}$/;

function createGrowth(ctx) {
  const { store, cfg } = ctx; const db = store.db;
  const q = {
    ins: db.prepare('INSERT INTO team_invites (token, owner_id, role, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    get: db.prepare('SELECT i.*, u.username AS owner_name FROM team_invites i JOIN users u ON u.id = i.owner_id WHERE i.token = ?'),
    list: db.prepare('SELECT * FROM team_invites WHERE owner_id = ? AND revoked = 0 AND uses < max_uses AND expires_at > ? ORDER BY created_at DESC'),
    revoke: db.prepare('UPDATE team_invites SET revoked = 1 WHERE owner_id = ? AND id = ?'),
    use: db.prepare('UPDATE team_invites SET uses = uses + 1 WHERE id = ? AND uses < max_uses'),
    count: db.prepare('SELECT COUNT(*) AS n FROM team_members WHERE owner_id = ? AND role = ?'),
    member: db.prepare('SELECT * FROM team_members WHERE owner_id = ? AND member_id = ?'),
    join: db.prepare("INSERT INTO team_members (owner_id, member_id, role, status, invited_by, created_at, accepted_at) VALUES (?, ?, ?, 'active', ?, ?, ?)"),
    refCode: db.prepare('SELECT ref_code FROM users WHERE id = ?'),
    setRef: db.prepare('UPDATE users SET ref_code = ? WHERE id = ? AND ref_code IS NULL'),
    byRef: db.prepare('SELECT id FROM users WHERE ref_code = ?'),
    setReferred: db.prepare('UPDATE users SET referred_by = ? WHERE id = ? AND referred_by IS NULL'),
    referrals: db.prepare('SELECT username, created_at FROM users WHERE referred_by = ? ORDER BY created_at DESC LIMIT 100'),
    refCount: db.prepare('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?'),
  };
  const sec = (req) => ctx.auth.secureFor(req);
  const ck = (req) => (sec(req) ? '__Host-' : '');

  // ---- invites ----
  function createInvite(t, { role, days, uses }) {
    if (!['mod', 'editor', 'admin'].includes(role)) return { error: 'Pick a role.' };
    if (role === 'admin' && t.role !== 'owner') return { error: 'Only the owner can invite the admin.' };
    const d = EXPIRY_DAYS.includes(Number(days)) ? Number(days) : 7;
    const n = Math.max(1, Math.min(20, parseInt(uses, 10) || 1));
    if (q.count.get(t.owner.id, role).n >= P.LIMITS[role]) return { error: `Limit reached: at most ${P.LIMITS[role]} ${P.ROLE_LABEL[role].toLowerCase()}${P.LIMITS[role] > 1 ? 's' : ''}.` };
    const token = newToken(18); const now = Date.now();
    q.ins.run(token, t.owner.id, role, t.me.id, now, now + d * 86400e3, n);
    if (ctx.team) ctx.team.audit(t.owner.id, t.me.id, 'invite link', `${P.ROLE_LABEL[role]}, ${n} use${n > 1 ? 's' : ''}, ${d} day${d > 1 ? 's' : ''}`);
    return { token };
  }
  const valid = (inv) => inv && !inv.revoked && inv.uses < inv.max_uses && inv.expires_at > Date.now();
  const listInvites = (ownerId) => q.list.all(ownerId, Date.now());
  function revoke(t, id) { q.revoke.run(t.owner.id, Number(id)); if (ctx.team) ctx.team.audit(t.owner.id, t.me.id, 'revoke invite link', String(id)); }
  function accept(inv, me) {
    if (!valid(inv)) return 'This invite link has expired or was already used.';
    if (inv.owner_id === me.id) return "That's your own channel.";
    if (q.member.get(inv.owner_id, me.id)) return `You're already on ${inv.owner_name}'s team (or have a pending invite on the Team page).`;
    if (q.count.get(inv.owner_id, inv.role).n >= P.LIMITS[inv.role]) return `${inv.owner_name}'s team has no free ${P.ROLE_LABEL[inv.role].toLowerCase()} slot right now.`;
    const ok = db.transaction(() => { if (!q.use.run(inv.id).changes) return false; const now = Date.now(); q.join.run(inv.owner_id, me.id, inv.role, inv.created_by, now, now); return true; })();
    if (!ok) return 'This invite link was just used up.';
    if (ctx.team) ctx.team.audit(inv.owner_id, me.id, 'accept', `${me.username} joined as ${P.ROLE_LABEL[inv.role]} (invite link)`);
    return null;
  }

  // ---- referrals ----
  function refCode(userId) {
    const r = q.refCode.get(userId); if (r && r.ref_code) return r.ref_code;
    for (let i = 0; i < 5; i++) { const c = require('crypto').randomBytes(6).toString('hex').slice(0, 8).toLowerCase(); try { q.setRef.run(c, userId); break; } catch { /* collision */ } }
    return q.refCode.get(userId).ref_code;
  }
  const referrals = (userId) => ({ count: q.refCount.get(userId).n, list: q.referrals.all(userId) });
  function rememberRef(req, res, code) {
    if (!REF_RE.test(code) || !q.byRef.get(code)) return;
    addCookie(res, cookieString(ck(req) + 'ref', code, { maxAge: 30 * 86400, secure: sec(req) }));
  }

  // after a successful log in / sign up: record the referral, continue to a remembered invite link
  function afterAuth(req, res, user, signup) {
    const c = parseCookies(req);
    if (signup) {
      const code = c[ck(req) + 'ref'];
      const ref = code && REF_RE.test(code) ? q.byRef.get(code) : null;
      if (ref && ref.id !== user.id) q.setReferred.run(ref.id, user.id);
      if (code) addCookie(res, cookieString(ck(req) + 'ref', '', { maxAge: 0, secure: sec(req) }));
    }
    const inv = c[ck(req) + 'inv'];
    if (inv && INV_RE.test(inv)) { addCookie(res, cookieString(ck(req) + 'inv', '', { maxAge: 0, secure: sec(req) })); return '/invite/' + inv; }
    return null;
  }

  const V = () => require('./views');
  function invitePage(res, { user, csrf, inv, token, error, status = 200 }) {
    const role = inv ? P.ROLE_LABEL[inv.role] : '';
    const body = !inv || !valid(inv)
      ? `<section class="card invite-card"><h1>Invite link not valid</h1><p class="muted">This invite link has expired, was revoked or was already used. Ask the streamer for a new one.</p><p><a class="btn secondary" href="/dashboard">Go to dashboard</a></p></section>`
      : `<section class="card invite-card"><span class="avatar big" aria-hidden="true">${V().esc(inv.owner_name.slice(0, 1).toUpperCase())}</span>
<h1>Join ${V().esc(inv.owner_name)}'s team</h1><p>You're invited as <span class="role-chip r-${V().esc(inv.role)}">${V().esc(role)}</span>.</p>
${error ? `<div class="flash err" role="alert">${V().esc(error)}</div>` : ''}
${user ? `<form method="post" action="/invite/${V().esc(token)}"><input type="hidden" name="_csrf" value="${V().esc(csrf)}"><button type="submit">Accept and join</button> <a class="btn secondary" href="/dashboard">Not now</a></form>
<p class="muted small">Signed in as <b>${V().esc(user.username)}</b>. Payment keys, connected accounts and the owner's password are never shared with team members.</p>`
    : `<p class="muted">Create a free account or log in to accept. You'll come right back here.</p><p class="row-btns">${cfg.signupEnabled ? '<a class="btn" href="/signup">Sign up</a>' : ''}<a class="btn secondary" href="/login">Log in</a></p>`}</section>`;
    const html = user ? V().layout({ title: 'Team invite', user, csrf, body: `<div class="invite-wrap">${body}</div>` })
      : V().layout({ title: 'Team invite', body: `<div class="invite-wrap">${body}</div>` });
    H.html(res, status, html);
  }

  ctx.addDynamic('GET', /^\/invite\/([A-Za-z0-9_-]{1,64})$/, (req, res, m) => {
    const token = m[1]; const inv = INV_RE.test(token) ? q.get.get(token) : null;
    const me = ctx.auth.currentRealUser(req);
    if (!me && valid(inv)) addCookie(res, cookieString(ck(req) + 'inv', token, { maxAge: 3600, secure: sec(req) }));
    invitePage(res, { user: me ? ctx.auth.currentUser(req) : null, csrf: me ? ctx.auth.csrfToken(req, res) : '', inv, token, status: valid(inv) ? 200 : 410 });
  });
  ctx.addDynamic('POST', /^\/invite\/([A-Za-z0-9_-]{20,64})$/, async (req, res, m) => {
    const me = ctx.auth.currentRealUser(req);
    if (!me) return H.redirect(res, '/login');
    const f = await H.readForm(req);
    if (!ctx.auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, V().errorPage(403, 'Your session expired. Reload the page and try again.', ctx.auth.currentUser(req)));
    if (!ctx.limits.settings.hit('inv' + me.id, 20, 60e3).ok) return H.html(res, 429, V().errorPage(429, 'Too many requests. Try again in a minute.', me));
    const inv = q.get.get(m[1]);
    const err = accept(inv, me);
    if (err) return invitePage(res, { user: ctx.auth.currentUser(req), csrf: ctx.auth.csrfToken(req, res), inv, token: m[1], error: err, status: 409 });
    H.redirect(res, '/team?m=' + encodeURIComponent(`You joined ${inv.owner_name}'s team as ${P.ROLE_LABEL[inv.role]}. Use "Manage" to switch to their channel.`));
  });
  ctx.addDynamic('GET', /^\/r\/([a-z0-9]{1,16})$/, (req, res, m) => {
    rememberRef(req, res, m[1]);
    H.redirect(res, ctx.auth.currentRealUser(req) ? '/dashboard' : (cfg.signupEnabled ? '/signup' : '/'), 302);
  });

  ctx.addRoutes({
    'GET /settings/referrals'(req, res) { H.redirect(res, ctx.auth.currentRealUser(req) ? '/invite-people' : '/login', ctx.auth.currentRealUser(req) ? 301 : 302); },
    'GET /invite-people'(req, res) {
      const u = ctx.auth.currentRealUser(req); if (!u) return H.redirect(res, '/login', 302);
      const code = refCode(u.id); const r = referrals(u.id); const url = `${H.baseUrl(req, cfg)}/r/${code}`; const e = V().esc;
      const tweet = `https://x.com/intent/post?text=${encodeURIComponent('I use Off-Brand Stream Tools for tips, alerts and combined chat across Kick, Rumble, Twitch, X and YouTube. Try it:')}&url=${encodeURIComponent(url)}`;
      const body = `<div class="page-head"><div><h1>Invite people</h1><p class="muted">Know a streamer, a mod or a viewer who'd like this? Send them your link. Off-Brand Stream Tools puts tips, alerts, media share and combined chat for every platform in one place.</p></div></div>
<section class="card ref-hero" id="referrals"><h2>Your invite link</h2>
<div class="ref-big"><input readonly id="ref-url" value="${e(url)}" aria-label="Your invite link"><button type="button" class="inv-cta" data-ref-copy="${e(url)}">Copy link</button></div>
<div class="row-btns ref-share"><a class="btn secondary" href="${e(tweet)}" target="_blank" rel="noopener">Share on X</a><button type="button" class="secondary" data-ref-copy="${e(url)}">Copy</button></div>
<p class="muted small">Anyone who signs up within 30 days of opening your link counts as yours. You can also add <code>?ref=${e(code)}</code> to any link to this site. Rewards may come later; nothing is paid out yet.</p></section>
<section class="card" id="ref-list"><div class="card-head"><h2>People who joined</h2><div class="ref-stat"><b data-ref-count>${r.count}</b> <span class="muted">sign-up${r.count === 1 ? '' : 's'}</span></div></div>
${r.list.length ? `<ul class="ref-list">${r.list.map((x) => `<li><span class="avatar" aria-hidden="true">${e(String(x.username).slice(0, 1).toUpperCase())}</span><b>${e(x.username)}</b> <span class="muted small">joined ${e(new Date(Number(x.created_at)).toISOString().slice(0, 10))}</span></li>`).join('')}</ul>` : '<div class="empty"><b>No sign-ups yet.</b><span class="muted">Share your link and the people who join show up here.</span></div>'}</section>`;
      H.html(res, 200, V().layout({ title: 'Invite people', user: ctx.auth.currentUser(req), csrf: ctx.auth.csrfToken(req, res), body, active: 'invite', scripts: ['dashboard.js'] }));
    },
  });

  return { createInvite, listInvites, revoke, accept, refCode, referrals, rememberRef, afterAuth, valid, EXPIRY_DAYS };
}
module.exports = { createGrowth };
