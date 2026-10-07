#!/usr/bin/env node
'use strict';
// Local mock of the Kick endpoints this app uses (NOT Kick; shapes from docs.kick.com, 2026-10-07).
// One server plays both hosts: id.kick.com (/oauth/*) and api.kick.com (/public/v1/*). It owns an RSA key
// pair, serves the public key like GET /public/v1/public-key, and can sign + POST webhooks to the app.
//
//   node scripts/mock-kick.js [--port 9098]      then start the app with kickApiBase/kickIdBase pointing at it
//   (tests use createMockKick() directly).
const http = require('http');
const crypto = require('crypto');

function createMockKick({ broadcasterUserId = 4242, username = 'mockstreamer', expiresIn = 3600, autoApprove = true } = {}) {
  let keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = () => keys.publicKey.export({ type: 'spki', format: 'pem' });
  const state = {
    codes: new Map(),          // code -> { challenge, redirectUri, scope }
    tokens: new Map(),         // access token -> { scope, exp }
    refresh: new Map(),        // refresh token -> scope
    subscriptions: [], calls: [], deleted: [], bans: [], live: true, viewers: 123, subs: 42,
    failNext: 0, failCode: 500, publicKeyHits: 0, user: { broadcasterUserId, username },
  };
  const issue = (scope) => {
    const access = 'at_' + crypto.randomBytes(12).toString('hex'), refresh = 'rt_' + crypto.randomBytes(12).toString('hex');
    state.tokens.set(access, { scope, exp: Date.now() + expiresIn * 1000 }); state.refresh.set(refresh, scope);
    return { access_token: access, token_type: 'Bearer', refresh_token: refresh, expires_in: expiresIn, scope };
  };
  const auth = (req) => { const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); const t = m && state.tokens.get(m[1]); return t && t.exp > Date.now() ? t : null; };
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
  const read = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const body = await read(req);
    state.calls.push(`${req.method} ${u.pathname}`);
    if (state.failNext > 0 && u.pathname.startsWith('/public/v1/') && u.pathname !== '/public/v1/public-key') { state.failNext--; return json(res, state.failCode, { message: 'mock failure' }); }
    // ---- id.kick.com ----
    if (req.method === 'GET' && u.pathname === '/oauth/authorize') {
      const p = u.searchParams;
      for (const k of ['client_id', 'response_type', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method']) if (!p.get(k)) return json(res, 400, { error: 'Invalid request' });
      if (p.get('code_challenge_method') !== 'S256' || p.get('response_type') !== 'code') return json(res, 400, { error: 'Invalid request' });
      const code = 'code_' + crypto.randomBytes(8).toString('hex');
      state.codes.set(code, { challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri'), scope: p.get('scope') });
      const back = new URL(p.get('redirect_uri')); back.searchParams.set('code', code); back.searchParams.set('state', p.get('state'));
      res.writeHead(302, { Location: back.href }); return res.end();
    }
    if (req.method === 'POST' && u.pathname === '/oauth/token') {
      const f = new URLSearchParams(body);
      if (f.get('client_id') !== 'mock-client' || f.get('client_secret') !== 'mock-secret') return json(res, 401, { error: 'invalid client' });
      if (f.get('grant_type') === 'authorization_code') {
        const c = state.codes.get(f.get('code')); state.codes.delete(f.get('code'));
        if (!c) return json(res, 400, { error: 'Invalid request' });
        const challenge = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
        if (challenge !== c.challenge || f.get('redirect_uri') !== c.redirectUri) return json(res, 400, { error: 'PKCE or redirect mismatch' });
        return json(res, 200, issue(c.scope));
      }
      if (f.get('grant_type') === 'refresh_token') {
        const scope = state.refresh.get(f.get('refresh_token'));
        if (scope === undefined) return json(res, 400, { error: 'Invalid request' });
        return json(res, 200, issue(scope));
      }
      return json(res, 400, { error: 'Invalid request' });
    }
    if (req.method === 'POST' && u.pathname === '/oauth/revoke') { state.tokens.delete(u.searchParams.get('token')); res.writeHead(200); return res.end('OK'); }
    // ---- api.kick.com ----
    if (req.method === 'GET' && u.pathname === '/public/v1/public-key') { state.publicKeyHits++; return json(res, 200, { data: { public_key: pem() }, message: 'OK' }); }
    const t = auth(req);
    if (!t) return json(res, 401, { message: 'Unauthorized' });
    const scopes = t.scope.split(' ');
    if (req.method === 'GET' && u.pathname === '/public/v1/users') return json(res, 200, { data: [{ user_id: state.user.broadcasterUserId, name: state.user.username, email: 'x@example.com', profile_picture: '' }], message: 'OK' });
    if (u.pathname === '/public/v1/events/subscriptions') {
      if (req.method === 'GET') return json(res, 200, { data: state.subscriptions, message: 'OK' });
      if (!scopes.includes('events:subscribe')) return json(res, 403, { message: 'missing scope' });
      if (req.method === 'POST') {
        const b = JSON.parse(body);
        const out = b.events.map((e) => { const id = 'sub_' + crypto.randomBytes(4).toString('hex'); state.subscriptions.push({ id, event: e.name, version: e.version, broadcaster_user_id: state.user.broadcasterUserId, method: 'webhook' }); return { name: e.name, version: e.version, subscription_id: id }; });
        return json(res, 200, { data: out, message: 'OK' });
      }
      if (req.method === 'DELETE') { const ids = u.searchParams.getAll('id'); state.subscriptions = state.subscriptions.filter((s) => !ids.includes(s.id)); res.writeHead(204); return res.end(); }
    }
    if (req.method === 'GET' && u.pathname === '/public/v1/channels') {
      if (!scopes.includes('channel:read')) return json(res, 403, { message: 'missing scope' });
      return json(res, 200, { data: [{ broadcaster_user_id: state.user.broadcasterUserId, slug: state.user.username, active_subscribers_count: state.subs, active_gifted_subscribers_count: 2, canceled_subscribers_count: 1, channel_description: '', stream_title: 'Mock stream' }], message: 'OK' });
    }
    if (req.method === 'GET' && u.pathname === '/public/v1/users/livestreams') {
      if (!state.live) return json(res, 200, { data: [], message: 'OK' });
      return json(res, 200, { data: [{ broadcaster_user: { id: state.user.broadcasterUserId, username: state.user.username, profile_picture: '' }, viewer_count: state.viewers, title: 'Mock stream', id: crypto.randomUUID(), channel: { slug: state.user.username } }], message: 'OK' });
    }
    let m;
    if (req.method === 'DELETE' && (m = /^\/public\/v1\/chat\/([^/]+)$/.exec(u.pathname))) {
      if (!scopes.includes('moderation:chat_message:manage')) return json(res, 403, { message: 'missing scope' });
      state.deleted.push(decodeURIComponent(m[1])); res.writeHead(204); return res.end();
    }
    if (req.method === 'POST' && u.pathname === '/public/v1/moderation/bans') {
      if (!scopes.includes('moderation:ban')) return json(res, 403, { message: 'missing scope' });
      state.bans.push(JSON.parse(body)); return json(res, 200, { data: {}, message: 'OK' });
    }
    json(res, 404, { message: 'not found' });
  });

  // Sign like Kick: base64(RSA-SHA256 PKCS#1 v1.5 over "<id>.<timestamp>.<body>")
  function sign(messageId, timestamp, body, privateKey = keys.privateKey) {
    return crypto.sign('sha256', Buffer.from(`${messageId}.${timestamp}.${body}`), { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64');
  }
  async function sendWebhook(appUrl, type, payload, { messageId, timestamp, signature, body } = {}) {
    const id = messageId || '01J' + crypto.randomBytes(10).toString('hex').toUpperCase();
    const ts = timestamp || new Date().toISOString();
    const raw = body !== undefined ? body : JSON.stringify(payload);
    const r = await fetch(`${appUrl}/webhook/kick`, { method: 'POST', headers: {
      'content-type': 'application/json', 'kick-event-message-id': id, 'kick-event-subscription-id': 'sub_x', 'kick-event-message-timestamp': ts,
      'kick-event-type': type, 'kick-event-version': '1', 'kick-event-signature': signature || sign(id, ts, raw),
    }, body: raw });
    return { status: r.status, json: await r.json().catch(() => null), messageId: id };
  }
  const broadcaster = () => ({ is_anonymous: false, user_id: state.user.broadcasterUserId, username: state.user.username, is_verified: true, profile_picture: '', channel_slug: state.user.username, identity: null });
  const payloads = {
    chat: (content, { sender = 'viewer1', senderId = 777, color = '#FF5733', badges = [], messageId } = {}) => ({
      message_id: messageId || crypto.randomUUID(), broadcaster: broadcaster(), content, emotes: [], created_at: new Date().toISOString(),
      sender: { is_anonymous: false, user_id: senderId, username: sender, is_verified: false, profile_picture: '', channel_slug: sender, identity: { username_color: color, badges } },
    }),
    follow: (name = 'newfollower') => ({ broadcaster: broadcaster(), follower: { is_anonymous: false, user_id: 9, username: name, channel_slug: name, identity: null } }),
    sub: (name = 'subber', duration = 1) => ({ broadcaster: broadcaster(), subscriber: { is_anonymous: false, user_id: 10, username: name, identity: null }, duration, created_at: new Date().toISOString(), expires_at: new Date().toISOString() }),
    kicks: (name = 'kicker', amount = 500, message = 'w') => ({ broadcaster: broadcaster(), sender: { user_id: 11, username: name }, gift: { amount, name: 'Rage Quit', type: 'LEVEL_UP', tier: 'MID', message, pinned_time_seconds: 600 }, created_at: new Date().toISOString() }),
    live: (isLive = true) => ({ broadcaster: broadcaster(), is_live: isLive, title: 'Stream Title', started_at: new Date().toISOString(), ended_at: isLive ? null : new Date().toISOString() }),
  };
  return { server, state, sign, sendWebhook, payloads, pem, rotateKey() { keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); }, get keys() { return keys; } };
}

module.exports = { createMockKick };

if (require.main === module) {
  const port = Number((process.argv.find((a, i) => process.argv[i - 1] === '--port')) || 9098);
  const m = createMockKick();
  m.server.listen(port, '127.0.0.1', () => console.log(`mock Kick on http://127.0.0.1:${port} (client_id mock-client / secret mock-secret)`));
}
