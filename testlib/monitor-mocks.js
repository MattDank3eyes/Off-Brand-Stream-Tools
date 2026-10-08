'use strict';
// Mocks for "Monitor by username": kick.com public channel JSON, rumble.com channel page, Kick's Pusher chat socket.
const http = require('http');
const { WebSocketServer } = require('ws');

function rumblePage(path, { live = false, viewers = 0, followers = 1234, title = 'Mock live', id = 447391478, other = true } = {}) {
  const by = { type: 'channel', relative_url: '/' + path, name: 'Mock Rumbler', followers };
  const items = [
    { object_type: 'video', id: 111, title: 'Old stream', live: false, livestream_status: 0, watching_now: null, by, url: 'https://rumble.com/vold-old.html' },
    ...(live ? [{ object_type: 'video', id, title, live: true, livestream_status: 2, watching_now: viewers, by, thumb: 'https://hugh.cdn.rumble.cloud/x.jpg', url: 'https://rumble.com/vlive-mock-live.html' }] : []),
    ...(other ? [{ object_type: 'video', id: 999, title: 'Someone else live', live: true, livestream_status: 2, watching_now: 99999, by: { relative_url: '/c/Other', name: 'Other' } }] : []),
  ];
  return `<!doctype html><html><head><title>x</title></head><body><script>var a = 1;</script>
<script type="application/json">{"current_user":{"id":null}}</script>
<script type="application/json">${JSON.stringify({ items })}</script></body></html>`;
}

async function startMonitorMocks() {
  const st = {
    kick: new Map(),        // slug -> { status, json, html, headers }
    rumble: new Map(),      // "c/name" (lowercase) -> { status, html }
    hits: [],
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); st.hits.push(u.pathname);
    let m = /^\/api\/v2\/channels\/([^/]+)$/.exec(u.pathname);
    if (m) {
      const c = st.kick.get(decodeURIComponent(m[1]).toLowerCase());
      if (!c) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"message":"Not found"}'); }
      if (c.html) { res.writeHead(c.status || 403, { 'Content-Type': 'text/html', 'cf-ray': 'mock', ...(c.headers || {}) }); return res.end(c.html); }
      res.writeHead(c.status || 200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(c.json));
    }
    m = /^\/(c|user)\/([^/]+)\/livestreams$/.exec(u.pathname);
    if (m) {
      const c = st.rumble.get(`${m[1]}/${decodeURIComponent(m[2])}`.toLowerCase());
      if (!c) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<h1>404</h1>'); }
      res.writeHead(c.status || 200, { 'Content-Type': 'text/html' }); return res.end(c.html);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Pusher protocol 7 subset
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const sockets = new Set(); const subs = new Map();   // channel -> Set<ws>
  const pusher = { connections: 0, subscribeCalls: [], unsubscribeCalls: [], refuse: false };
  wss.on('connection', (ws) => {
    pusher.connections++; sockets.add(ws);
    if (pusher.refuse) { ws.send(JSON.stringify({ event: 'pusher:error', data: { code: 4001, message: 'App key not in this cluster' } })); return ws.close(4001); }
    ws.send(JSON.stringify({ event: 'pusher:connection_established', data: JSON.stringify({ socket_id: '1.2', activity_timeout: 120 }) }));
    ws.on('message', (d) => {
      const j = JSON.parse(d.toString());
      if (j.event === 'pusher:subscribe') {
        const c = j.data.channel; pusher.subscribeCalls.push(c);
        if (!subs.has(c)) subs.set(c, new Set()); subs.get(c).add(ws);
        ws.send(JSON.stringify({ event: 'pusher_internal:subscription_succeeded', data: '{}', channel: c }));
      } else if (j.event === 'pusher:unsubscribe') { pusher.unsubscribeCalls.push(j.data.channel); const s = subs.get(j.data.channel); if (s) s.delete(ws); }
      else if (j.event === 'pusher:ping') ws.send(JSON.stringify({ event: 'pusher:pong', data: '{}' }));
    });
    ws.on('close', () => { sockets.delete(ws); for (const s of subs.values()) s.delete(ws); });
  });
  pusher.url = `ws://127.0.0.1:${wss.address().port}/app/mockkey?protocol=7`;
  pusher.subscribers = (c) => (subs.get(c) ? subs.get(c).size : 0);
  pusher.emit = (channel, event, data) => { for (const ws of subs.get(channel) || []) ws.send(JSON.stringify({ event, channel, data: JSON.stringify(data) })); };
  pusher.chat = (chatroomId, { id, user = 'viewer1', text = 'hello', color = '#ff0000', badges = [] } = {}) => pusher.emit(`chatrooms.${chatroomId}.v2`, 'App\\Events\\ChatMessageEvent', {
    id: id || 'm-' + Math.random().toString(36).slice(2), chatroom_id: chatroomId, content: text, type: 'message', created_at: new Date().toISOString(),
    sender: { id: 77, username: user, slug: user.toLowerCase(), identity: { color, badges } },
  });
  pusher.dropAll = () => { for (const ws of sockets) ws.terminate(); };

  const kickChannel = (slug, { chatroomId = 5000, userId = 4242, live = true, viewers = 321, title = 'Mock stream', followers = 1000, username } = {}) => {
    st.kick.set(slug.toLowerCase(), { json: { id: chatroomId, user_id: userId, slug, followers_count: followers, user: { username: username || slug }, chatroom: { id: chatroomId }, livestream: live ? { is_live: true, viewer_count: viewers, session_title: title } : null } });
  };
  return {
    base, pusher, st, kickChannel,
    rumbleChannel: (path, opts) => st.rumble.set(path.toLowerCase(), { html: rumblePage(path, opts) }),
    blockKick: (slug, status = 403) => st.kick.set(slug.toLowerCase(), { status, html: '<html><title>Just a moment...</title></html>' }),
    close: async () => { for (const ws of sockets) ws.terminate(); await new Promise((r) => wss.close(r)); await new Promise((r) => server.close(r)); },
  };
}

module.exports = { startMonitorMocks, rumblePage };
