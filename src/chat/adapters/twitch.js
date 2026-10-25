'use strict';
// Twitch chat, read-only and key-free: anonymous IRC over WebSocket (nick justinfanNNNN needs no OAuth token).
// The channel comes from the Twitch link on the streamer's Profile (https://twitch.tv/<channel>).
// Chat only: viewer counts and follows/subs need a registered Twitch app (Helix / EventSub), not done here.
const crypto = require('crypto');
const { ChatAdapter, fatal } = require('../adapter');

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
function twitchChannel(url) {
  try {
    const u = new URL(String(url || ''));
    if (!/(^|\.)twitch\.tv$/i.test(u.hostname)) return '';
    const c = u.pathname.split('/').filter(Boolean)[0] || '';
    return /^[A-Za-z0-9_]{3,25}$/.test(c) ? c.toLowerCase() : '';
  } catch { return ''; }
}
// "@a=b;c=d :nick!nick@nick.tmi.twitch.tv PRIVMSG #chan :text" -> { tags, prefix, command, params, trailing }
function parseIrc(line) {
  let rest = line; const tags = {};
  if (rest[0] === '@') {
    const i = rest.indexOf(' ');
    for (const kv of rest.slice(1, i).split(';')) { const j = kv.indexOf('='); tags[j < 0 ? kv : kv.slice(0, j)] = j < 0 ? '' : kv.slice(j + 1).replace(/\\s/g, ' ').replace(/\\:/g, ';').replace(/\\\\/g, '\\'); }
    rest = rest.slice(i + 1);
  }
  let prefix = '';
  if (rest[0] === ':') { const i = rest.indexOf(' '); prefix = rest.slice(1, i); rest = rest.slice(i + 1); }
  const t = rest.indexOf(' :');
  const trailing = t >= 0 ? rest.slice(t + 2) : '';
  const head = (t >= 0 ? rest.slice(0, t) : rest).split(' ');
  return { tags, prefix, command: head[0], params: head.slice(1), trailing };
}
function badgesFrom(tag) {
  return String(tag || '').split(',').filter(Boolean).map((b) => { const [type, v] = b.split('/'); return { type, text: type, ...(v && /^\d+$/.test(v) ? { count: Number(v) } : {}) }; });
}

class TwitchAdapter extends ChatAdapter {
  constructor(opts) {
    super({ ...opts, platform: 'twitch' });
    this.getLink = opts.getLink; this.WebSocketImpl = opts.WebSocketImpl || require('ws'); this.url = opts.ircUrl || IRC_URL;
    this.ws = null; this.channel = '';
  }
  async connect() {
    this.channel = twitchChannel(this.getLink());
    if (!this.channel) throw fatal('Add your Twitch link (https://twitch.tv/yourname) under Profile to read Twitch chat.', 'not_configured');
    await new Promise((resolve, reject) => {
      let joined = false;
      const ws = new this.WebSocketImpl(this.url, { handshakeTimeout: 15000, maxPayload: 256 * 1024 });
      this.ws = ws;
      const to = setTimeout(() => { if (!joined) { try { ws.terminate(); } catch { /* ignore */ } reject(new Error('Twitch IRC join timed out')); } }, 20000);
      ws.on('open', () => {
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        ws.send(`NICK justinfan${10000 + crypto.randomInt(80000)}`);
        ws.send(`JOIN #${this.channel}`);
      });
      ws.on('message', (data) => {
        for (const line of String(data).split('\r\n')) {
          if (!line) continue;
          const m = parseIrc(line);
          if (m.command === 'PING') { ws.send(`PONG :${m.trailing || 'tmi.twitch.tv'}`); continue; }
          if (m.command === 'JOIN' || m.command === 'ROOMSTATE' || m.command === '366') { if (!joined) { joined = true; clearTimeout(to); resolve(); } continue; }
          if (m.command === 'NOTICE' && /improperly formatted auth|login authentication failed/i.test(m.trailing)) { clearTimeout(to); reject(new Error('Twitch refused the anonymous login')); continue; }
          if (m.command === 'RECONNECT') { this.lost(new Error('Twitch asked to reconnect')); continue; }
          if (m.command === 'PRIVMSG') this.handlePrivmsg(m);
          else if (m.command === 'USERNOTICE') this.handleUserNotice(m);
          else if (m.command === 'CLEARMSG' && m.tags['target-msg-id'] && this.onDelete) this.onDelete('twitch-' + m.tags['target-msg-id']);
        }
      });
      ws.on('close', () => { clearTimeout(to); if (!joined) reject(new Error('Twitch IRC closed')); else this.lost(new Error('Twitch IRC closed')); });
      ws.on('error', (e) => { if (!joined) { clearTimeout(to); reject(e); } });
    });
  }
  handlePrivmsg(m) {
    const login = m.prefix.split('!')[0];
    const bits = Number(m.tags.bits) || 0;
    this.emitMessage({
      platform: 'twitch', id: 'twitch-' + (m.tags.id || crypto.randomUUID()), user: login, displayName: m.tags['display-name'] || login,
      color: m.tags.color, badges: badgesFrom(m.tags.badges), text: m.trailing.replace(/^\u0001ACTION (.*)\u0001$/, '$1'), userId: m.tags['user-id'],
      ...(bits ? { kind: 'event', event: `cheer ${bits} bits` } : {}),
    });
  }
  handleUserNotice(m) {   // subs / resubs / gift subs / raids: shown in chat as events
    const sys = m.tags['system-msg']; if (!sys) return;
    this.emitMessage({ platform: 'twitch', id: 'twitch-' + (m.tags.id || crypto.randomUUID()), user: m.tags.login || 'twitch', displayName: m.tags['display-name'] || 'Twitch',
      badges: badgesFrom(m.tags.badges), text: m.trailing ? `${sys} ${m.trailing}` : sys, kind: 'event', event: String(m.tags['msg-id'] || 'notice') });
  }
  async disconnect() { const ws = this.ws; this.ws = null; if (ws) { ws.removeAllListeners('close'); ws.on('error', () => {}); try { ws.close(); } catch { /* ignore */ } } }
  extraStatus() { return { channel: this.channel || null, note: 'Read-only chat via anonymous Twitch IRC. Viewer counts / follows need a Twitch app (not set up).' }; }
}
module.exports = { TwitchAdapter, twitchChannel, parseIrc };
