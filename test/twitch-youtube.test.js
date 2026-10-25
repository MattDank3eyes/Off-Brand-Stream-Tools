'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { WebSocketServer } = require('ws');
const { TwitchAdapter, twitchChannel, parseIrc } = require('../src/chat/adapters/twitch');
const { youtubeLivePage } = require('../src/chat/adapters/youtube');

test('twitch: channel from link, IRC parsing', () => {
  assert.strictEqual(twitchChannel('https://www.twitch.tv/MattDank3eyes'), 'mattdank3eyes');
  assert.strictEqual(twitchChannel('https://evil.com/x'), '');
  const m = parseIrc('@badges=subscriber/12;color=#FF0000;display-name=Bob;id=abc-1;user-id=42 :bob!bob@bob.tmi.twitch.tv PRIVMSG #chan :hello world');
  assert.strictEqual(m.command, 'PRIVMSG'); assert.strictEqual(m.trailing, 'hello world'); assert.strictEqual(m.tags['display-name'], 'Bob');
  assert.strictEqual(youtubeLivePage('https://www.youtube.com/@mattdank'), 'https://www.youtube.com/@mattdank/live');
  assert.strictEqual(youtubeLivePage('https://twitch.tv/x'), '');
});

test('twitch: anonymous IRC login, join, PING/PONG, chat message out', async () => {
  const wss = new WebSocketServer({ port: 0 }); const got = [];
  wss.on('connection', (ws) => ws.on('message', (d) => {
    const l = String(d); got.push(l);
    if (l.startsWith('JOIN')) { ws.send(':justinfan1!justinfan1@x JOIN #mattdank3eyes\r\n'); ws.send('PING :tmi.twitch.tv\r\n');
      ws.send('@badges=moderator/1;color=#00FF00;display-name=Zed;id=m1;user-id=7 :zed!zed@zed.tmi.twitch.tv PRIVMSG #mattdank3eyes :hi there\r\n'); }
  }));
  await new Promise((r) => wss.once('listening', r));
  const msgs = [];
  const a = new TwitchAdapter({ userId: 1, getLink: () => 'https://twitch.tv/MattDank3eyes', ircUrl: `ws://127.0.0.1:${wss.address().port}`, onMessage: (m) => msgs.push(m) });
  await a.start();
  assert.strictEqual(a.state, 'connected');
  for (let i = 0; i < 50 && !msgs.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual([msgs[0].displayName, msgs[0].text, msgs[0].platform], ['Zed', 'hi there', 'twitch']);
  assert.ok(got.some((l) => /^NICK justinfan\d+$/.test(l)) && got.includes('JOIN #mattdank3eyes'));
  for (let i = 0; i < 50 && !got.includes('PONG :tmi.twitch.tv'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(got.includes('PONG :tmi.twitch.tv'));
  await a.stop(); wss.close();
  const b = new TwitchAdapter({ userId: 1, getLink: () => '' }); await b.start(); assert.strictEqual(b.state, 'not_configured'); await b.stop();
});
