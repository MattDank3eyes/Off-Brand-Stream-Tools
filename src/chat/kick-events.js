'use strict';
// Kick webhook payload -> what the app does with it. Payload shapes from https://docs.kick.com/events/event-types
//   chat.message.sent            -> unified chat message (emotes parsed into fragments)
//   channel.followed             -> follow alert + chat event line
//   channel.subscription.new / .renewal / .gifts -> sub alerts (+ subscriber remembered for "subs only" TTS)
//   kicks.gifted                 -> KICKs alert. Kick does not state what a KICK is worth in money, so the
//                                   alert carries kicks:<n> and amount 0 (no fake currency conversion).
//   livestream.status.updated    -> live / offline (viewer count is polled; the webhook has none)
const { parseKickContent, kickPlainText } = require('./emotes');

const EVENTS = ['chat.message.sent', 'channel.followed', 'channel.subscription.new', 'channel.subscription.renewal', 'channel.subscription.gifts', 'kicks.gifted', 'livestream.status.updated'];

const who = (u) => (u && !u.is_anonymous && u.username ? String(u.username).slice(0, 64) : 'Anonymous');
const bid = (p) => (p && p.broadcaster && Number.isSafeInteger(Number(p.broadcaster.user_id)) ? Number(p.broadcaster.user_id) : null);

function handleKickEvent(type, p, messageId) {
  if (!p || typeof p !== 'object') return {};
  const ts = Date.parse(p.created_at) || Date.now();
  const line = (text, event) => ({ platform: 'kick', id: `kick-ev-${messageId}`, user: 'kick', displayName: 'Kick', text, kind: 'event', event, ts, color: '#53fc18' });
  switch (type) {
    case 'chat.message.sent': {
      const s = p.sender || {}; const idn = s.identity || {};
      return {
        message: {
          platform: 'kick', id: String(p.message_id || messageId), user: String(s.username || '').toLowerCase(), displayName: s.username,
          userId: s.user_id, color: idn.username_color, badges: Array.isArray(idn.badges) ? idn.badges : [],
          text: kickPlainText(p.content), fragments: parseKickContent(p.content), ts, kind: 'chat',
        },
      };
    }
    case 'channel.followed':
      return { alert: { source: 'follow', event_type: 'follow', donor: who(p.follower), message: '' }, message: line(`${who(p.follower)} followed`, 'follow') };
    case 'channel.subscription.new':
    case 'channel.subscription.renewal': {
      const name = who(p.subscriber); const months = Number(p.duration) || 1;
      const renewal = type.endsWith('renewal');
      return { alert: { source: 'subscription', event_type: 'sub', donor: name, message: renewal ? `Resubscribed (${months} months)` : 'New subscriber' }, message: line(renewal ? `${name} resubscribed (${months} months)` : `${name} subscribed`, 'sub'), subscriber: name };
    }
    case 'channel.subscription.gifts': {
      const name = p.gifter && !p.gifter.is_anonymous ? who(p.gifter) : 'Anonymous';
      const n = Array.isArray(p.giftees) ? p.giftees.length : 0;
      return { alert: { source: 'gift_sub', event_type: 'gift_sub', donor: name, message: `Gifted ${n} sub${n === 1 ? '' : 's'}`, count: n }, message: line(`${name} gifted ${n} sub${n === 1 ? '' : 's'}`, 'gift_sub'), subscriber: name === 'Anonymous' ? null : name, giftees: (p.giftees || []).map(who) };
    }
    case 'kicks.gifted': {
      const g = p.gift || {}; const name = who(p.sender); const n = Number(g.amount) || 0;
      return { alert: { source: 'kicks', event_type: 'kicks', donor: name, message: String(g.message || '').slice(0, 300), kicks: n, gift: String(g.name || '').slice(0, 64) }, message: line(`${name} sent ${n} KICKs${g.name ? ` (${String(g.name).slice(0, 40)})` : ''}`, 'kicks'), donor: name };
    }
    case 'livestream.status.updated':
      return { live: { live: !!p.is_live, title: String(p.title || '').slice(0, 140) } };
    default:
      return {};
  }
}

module.exports = { handleKickEvent, broadcasterId: bid, KICK_EVENTS: EVENTS };
