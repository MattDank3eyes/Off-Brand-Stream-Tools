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
`;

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
  };
}

module.exports = { openChatStore };
