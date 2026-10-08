'use strict';
// Chat tables. Created with IF NOT EXISTS on the shared SQLite handle and deliberately NOT tied to
// PRAGMA user_version, so they cannot collide with core schema migrations in src/store.js.
const { newToken, sha256hex } = require('../crypto');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_settings (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- One Kick channel per account. token_enc = AES-256-GCM blob (aad "u<id>:kick") of the OAuth token JSON.
CREATE TABLE IF NOT EXISTS kick_accounts (
  user_id             INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  broadcaster_user_id INTEGER NOT NULL UNIQUE,
  username            TEXT NOT NULL DEFAULT '',
  scopes              TEXT NOT NULL DEFAULT '',
  token_enc           TEXT NOT NULL,
  updated_at          INTEGER NOT NULL
);
-- Relay tokens (cloud side): a local install authenticates with one to receive this user's Kick events.
CREATE TABLE IF NOT EXISTS chat_relay_tokens (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
-- Link catcher (dashboard "Links"): URLs from chat and tip messages, newest ~500 per user.
CREATE TABLE IF NOT EXISTS chat_links (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url      TEXT NOT NULL,
  domain   TEXT NOT NULL,
  sender   TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  source   TEXT NOT NULL DEFAULT 'chat',
  ts       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_links_user ON chat_links(user_id, id);
-- Dashboard statistics for chat (message contents are never stored): per user, hour (ts / 3600000) and platform,
-- the number of chat messages and the peak live viewer count seen in that hour.
CREATE TABLE IF NOT EXISTS chat_stats (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hour         INTEGER NOT NULL,
  platform     TEXT NOT NULL,
  messages     INTEGER NOT NULL DEFAULT 0,
  peak_viewers INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, hour, platform)
);
-- "Monitor by username" (Settings -> Connected accounts): one public channel per platform and account, read-only.
-- meta = JSON cache of public lookups (e.g. Kick chatroom id) so chat keeps working if the lookup gets blocked.
CREATE TABLE IF NOT EXISTS channel_monitors (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform   TEXT NOT NULL,
  channel    TEXT NOT NULL,
  meta       TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, platform)
);
`;
const HOUR = 3600e3;
const LINKS_KEEP = 500;

// One-time move of the retired Rumble-only chat TTS setting (user_settings.chat_tts_mode, Settings -> Overlay)
// into the unified chat TTS settings. Idempotent: migrated rows are set back to 'off'. Only fills in a mode when
// the user has not chosen one on the Chat & TTS page yet.
function migrateLegacyChatTts(db) {
  let rows;
  try { rows = db.prepare("SELECT user_id, chat_tts_mode, max_length FROM user_settings WHERE chat_tts_mode IN ('command','all')").all(); } catch { return 0; }
  if (!rows.length) return 0;
  const get = db.prepare('SELECT data FROM chat_settings WHERE user_id = ?');
  const put = db.prepare('INSERT INTO chat_settings (user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at');
  const off = db.prepare("UPDATE user_settings SET chat_tts_mode = 'off' WHERE user_id = ?");
  db.transaction(() => {
    for (const r of rows) {
      let data = {}; try { data = JSON.parse((get.get(r.user_id) || {}).data || '{}') || {}; } catch { data = {}; }
      const tts = data.tts && typeof data.tts === 'object' ? data.tts : {};
      if (!tts.mode || tts.mode === 'off') {
        data.tts = { ...tts, mode: r.chat_tts_mode, command: tts.command || '!tts', readUsername: true,
          maxChars: Math.max(50, Math.min(300, Number(r.max_length) || 200)) };
        put.run(r.user_id, JSON.stringify(data), Date.now());
      }
      off.run(r.user_id);
    }
  })();
  return rows.length;
}

function openChatStore(db) {
  db.exec(SCHEMA);
  migrateLegacyChatTts(db);
  const q = {
    getSettings: db.prepare('SELECT data FROM chat_settings WHERE user_id = ?'),
    putSettings: db.prepare('INSERT INTO chat_settings (user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at'),
    getKick: db.prepare('SELECT * FROM kick_accounts WHERE user_id = ?'),
    kickByBroadcaster: db.prepare('SELECT * FROM kick_accounts WHERE broadcaster_user_id = ?'),
    putKick: db.prepare(`INSERT INTO kick_accounts (user_id, broadcaster_user_id, username, scopes, token_enc, updated_at) VALUES (@user_id,@broadcaster_user_id,@username,@scopes,@token_enc,@updated_at)
      ON CONFLICT(user_id) DO UPDATE SET broadcaster_user_id=excluded.broadcaster_user_id, username=excluded.username, scopes=excluded.scopes, token_enc=excluded.token_enc, updated_at=excluded.updated_at`),
    setKickToken: db.prepare('UPDATE kick_accounts SET token_enc = ?, scopes = ?, updated_at = ? WHERE user_id = ?'),
    delKick: db.prepare('DELETE FROM kick_accounts WHERE user_id = ?'),
    kickUsers: db.prepare('SELECT user_id FROM kick_accounts ORDER BY user_id'),
    putRelay: db.prepare('INSERT INTO chat_relay_tokens (user_id, token_hash, created_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash, created_at=excluded.created_at'),
    relayByHash: db.prepare('SELECT user_id FROM chat_relay_tokens WHERE token_hash = ?'),
    getRelay: db.prepare('SELECT created_at FROM chat_relay_tokens WHERE user_id = ?'),
    delRelay: db.prepare('DELETE FROM chat_relay_tokens WHERE user_id = ?'),
    addLink: db.prepare('INSERT INTO chat_links (user_id, url, domain, sender, platform, source, ts) VALUES (@user_id,@url,@domain,@sender,@platform,@source,@ts)'),
    recentSame: db.prepare('SELECT id FROM chat_links WHERE user_id = ? AND url = ? AND sender = ? AND ts > ? LIMIT 1'),
    pruneLinks: db.prepare(`DELETE FROM chat_links WHERE user_id = ? AND id <= (SELECT id FROM chat_links WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ${LINKS_KEEP})`),
    listLinks: db.prepare(`SELECT id, url, domain, sender, platform, source, ts FROM chat_links WHERE user_id = @uid AND id > @after
      AND (@q = '' OR url LIKE @like ESCAPE '\\' OR sender LIKE @like ESCAPE '\\' OR platform LIKE @like ESCAPE '\\') ORDER BY id DESC LIMIT @limit`),
    countLinks: db.prepare('SELECT COUNT(*) AS n FROM chat_links WHERE user_id = ?'),
    delLink: db.prepare('DELETE FROM chat_links WHERE user_id = ? AND id = ?'),
    clearLinks: db.prepare('DELETE FROM chat_links WHERE user_id = ?'),
    listMonitors: db.prepare('SELECT platform, channel, meta FROM channel_monitors WHERE user_id = ?'),
    putMonitor: db.prepare(`INSERT INTO channel_monitors (user_id, platform, channel, meta, updated_at) VALUES (?,?,?,'{}',?)
      ON CONFLICT(user_id, platform) DO UPDATE SET channel=excluded.channel, meta=CASE WHEN channel_monitors.channel = excluded.channel THEN channel_monitors.meta ELSE '{}' END, updated_at=excluded.updated_at`),
    setMonitorMeta: db.prepare('UPDATE channel_monitors SET meta = ? WHERE user_id = ? AND platform = ? AND channel = ?'),
    delMonitor: db.prepare('DELETE FROM channel_monitors WHERE user_id = ? AND platform = ?'),
    monitorUsers: db.prepare('SELECT DISTINCT user_id FROM channel_monitors ORDER BY user_id'),
    bumpChat: db.prepare(`INSERT INTO chat_stats (user_id, hour, platform, messages) VALUES (?,?,?,1)
      ON CONFLICT(user_id, hour, platform) DO UPDATE SET messages = messages + 1`),
    bumpPeak: db.prepare(`INSERT INTO chat_stats (user_id, hour, platform, peak_viewers) VALUES (?,?,?,?)
      ON CONFLICT(user_id, hour, platform) DO UPDATE SET peak_viewers = MAX(peak_viewers, excluded.peak_viewers)`),
  };
  return {
    getSettingsRaw(userId) { const r = q.getSettings.get(userId); if (!r) return null; try { return JSON.parse(r.data); } catch { return null; } },
    putSettingsRaw(userId, obj) { q.putSettings.run(userId, JSON.stringify(obj), Date.now()); },
    getKick: (userId) => q.getKick.get(userId),
    kickByBroadcaster: (bid) => (Number.isSafeInteger(Number(bid)) ? q.kickByBroadcaster.get(Number(bid)) : undefined),
    putKick: (row) => q.putKick.run({ ...row, updated_at: Date.now() }),
    setKickToken: (userId, enc, scopes) => q.setKickToken.run(enc, scopes, Date.now(), userId),
    deleteKick: (userId) => q.delKick.run(userId).changes > 0,
    kickUsers: () => q.kickUsers.all().map((r) => r.user_id),
    newRelayToken(userId) { const t = 'rly_' + newToken(32); q.putRelay.run(userId, sha256hex(t), Date.now()); return t; },
    userByRelayToken: (t) => (typeof t === 'string' && t.length >= 20 && t.length <= 200 ? (q.relayByHash.get(sha256hex(t)) || {}).user_id : undefined),
    relayInfo: (userId) => q.getRelay.get(userId),
    deleteRelay: (userId) => q.delRelay.run(userId).changes > 0,
    // links: the same URL from the same sender within 10 minutes is stored once
    addLink(userId, l) {
      const ts = l.ts || Date.now();
      if (q.recentSame.get(userId, l.url, l.sender, ts - 10 * 60e3)) return null;
      const id = Number(q.addLink.run({ user_id: userId, ...l, ts }).lastInsertRowid);
      q.pruneLinks.run(userId, userId);
      return { id, ...l, ts };
    },
    listLinks(userId, { q: search = '', after = 0, limit = LINKS_KEEP } = {}) {
      const s = String(search || '').slice(0, 100).trim();
      return q.listLinks.all({ uid: userId, after: Number(after) || 0, q: s, like: '%' + s.replace(/[\\%_]/g, (c) => '\\' + c) + '%', limit: Math.max(1, Math.min(LINKS_KEEP, Number(limit) || LINKS_KEEP)) });
    },
    countLinks: (userId) => q.countLinks.get(userId).n,
    deleteLink: (userId, id) => q.delLink.run(userId, Number(id) || 0).changes > 0,
    clearLinks: (userId) => q.clearLinks.run(userId).changes,
    // username monitors
    listMonitors(userId) {
      const out = {};
      for (const r of q.listMonitors.all(userId)) { let meta = {}; try { meta = JSON.parse(r.meta) || {}; } catch { meta = {}; } out[r.platform] = { channel: r.channel, meta }; }
      return out;
    },
    putMonitor: (userId, platform, channel) => { q.putMonitor.run(userId, platform, channel, Date.now()); },
    setMonitorMeta: (userId, platform, channel, meta) => q.setMonitorMeta.run(JSON.stringify(meta || {}).slice(0, 2000), userId, platform, channel).changes > 0,
    deleteMonitor: (userId, platform) => q.delMonitor.run(userId, platform).changes > 0,
    monitorUsers: () => q.monitorUsers.all().map((r) => r.user_id),
    // chat statistics (counts only)
    countChatMessage: (userId, platform, ts = Date.now()) => { q.bumpChat.run(userId, Math.floor(ts / HOUR), String(platform).slice(0, 20)); },
    notePeakViewers: (userId, platform, count, ts = Date.now()) => {
      const n = Math.floor(Number(count));
      if (Number.isSafeInteger(n) && n > 0) q.bumpPeak.run(userId, Math.floor(ts / HOUR), String(platform).slice(0, 20), n);
    },
  };
}

module.exports = { openChatStore };
