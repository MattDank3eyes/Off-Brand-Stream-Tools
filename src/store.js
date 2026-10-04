'use strict';
// SQLite storage (better-sqlite3, synchronous). All queries are prepared statements with bound params.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { newToken, sha256hex } = require('./crypto');

const SCHEMA_V1 = `
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  overlay_token TEXT NOT NULL UNIQUE,
  webhook_token TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL
);
CREATE TABLE user_settings (
  user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tts_enabled   INTEGER NOT NULL DEFAULT 1,
  max_length    INTEGER NOT NULL DEFAULT 200,
  voice         TEXT NOT NULL DEFAULT '',
  hold_ms       INTEGER NOT NULL DEFAULT 6000,
  chat_tts_mode TEXT NOT NULL DEFAULT 'off'
);
-- provider: 'rumble' | 'stripe' (later 'kick', 'x'). secret_enc = AES-256-GCM blob, never plaintext.
CREATE TABLE integrations (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,           -- sha256 of the cookie token (a DB leak cannot be replayed as a cookie)
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE alerts (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts       INTEGER NOT NULL,
  platform TEXT NOT NULL,
  source   TEXT NOT NULL,
  donor    TEXT NOT NULL,
  amount   REAL NOT NULL,
  currency TEXT NOT NULL,
  message  TEXT NOT NULL
);
CREATE INDEX alerts_user ON alerts(user_id, id);
CREATE TABLE processed_events (   -- webhook de-duplication, per user
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ext_id  TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  PRIMARY KEY (user_id, ext_id)
);
`;

const DEFAULT_SETTINGS = { tts_enabled: 1, max_length: 200, voice: '', hold_ms: 6000, chat_tts_mode: 'off' };
const KEEP_ALERTS = 200;

function openStore(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (db.pragma('user_version', { simple: true }) < 1) {
    db.transaction(() => { db.exec(SCHEMA_V1); db.pragma('user_version = 1'); })();
  }

  const q = {
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByLogin: db.prepare('SELECT * FROM users WHERE username = @v OR email = @v'),
    userByUsername: db.prepare('SELECT id FROM users WHERE username = ?'),
    userByEmail: db.prepare('SELECT id FROM users WHERE email = ?'),
    userByOverlay: db.prepare('SELECT * FROM users WHERE overlay_token = ?'),
    userByWebhook: db.prepare('SELECT * FROM users WHERE webhook_token = ?'),
    countUsers: db.prepare('SELECT COUNT(*) AS n FROM users'),
    insUser: db.prepare('INSERT INTO users (username, email, password_hash, overlay_token, webhook_token, created_at) VALUES (?,?,?,?,?,?)'),
    insSettings: db.prepare('INSERT INTO user_settings (user_id) VALUES (?)'),
    setPassword: db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
    setOverlayToken: db.prepare('UPDATE users SET overlay_token = ? WHERE id = ?'),
    setWebhookToken: db.prepare('UPDATE users SET webhook_token = ? WHERE id = ?'),
    getSettings: db.prepare('SELECT * FROM user_settings WHERE user_id = ?'),
    updSettings: db.prepare('UPDATE user_settings SET tts_enabled=@tts_enabled, max_length=@max_length, voice=@voice, hold_ms=@hold_ms, chat_tts_mode=@chat_tts_mode WHERE user_id=@user_id'),
    getInteg: db.prepare('SELECT * FROM integrations WHERE user_id = ? AND provider = ?'),
    listInteg: db.prepare('SELECT user_id, provider, updated_at FROM integrations WHERE user_id = ?'),
    listProvider: db.prepare('SELECT user_id FROM integrations WHERE provider = ? ORDER BY user_id'),
    putInteg: db.prepare('INSERT INTO integrations (user_id, provider, secret_enc, updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id, provider) DO UPDATE SET secret_enc=excluded.secret_enc, updated_at=excluded.updated_at'),
    delInteg: db.prepare('DELETE FROM integrations WHERE user_id = ? AND provider = ?'),
    insSession: db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen) VALUES (?,?,?,?,?)'),
    getSession: db.prepare('SELECT s.*, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?'),
    touchSession: db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?'),
    delSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
    delUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
    insAlert: db.prepare('INSERT INTO alerts (user_id, ts, platform, source, donor, amount, currency, message) VALUES (?,?,?,?,?,?,?,?)'),
    pruneAlerts: db.prepare('DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)'),
    recentAlerts: db.prepare('SELECT id, ts, platform, source, donor, amount, currency, message FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
    lastAlertBySource: db.prepare('SELECT MAX(ts) AS ts FROM alerts WHERE user_id = ? AND source = ?'),
    insProcessed: db.prepare('INSERT OR IGNORE INTO processed_events (user_id, ext_id, ts) VALUES (?,?,?)'),
    pruneProcessed: db.prepare('DELETE FROM processed_events WHERE ts < ?'),
  };

  const isUnique = (e) => e && typeof e.code === 'string' && e.code.startsWith('SQLITE_CONSTRAINT');
  const SESSION_TOUCH_MS = 3600e3;

  return {
    db,
    close: () => db.close(),

    // ---- users ----
    // returns { user } or { error: 'username_taken' | 'email_taken' | 'user_limit' }
    createUser({ username, email, passwordHash, maxUsers }) {
      const tx = db.transaction(() => {
        if (maxUsers && q.countUsers.get().n >= maxUsers) return { error: 'user_limit' };
        if (q.userByUsername.get(username)) return { error: 'username_taken' };
        if (q.userByEmail.get(email)) return { error: 'email_taken' };
        const info = q.insUser.run(username, email, passwordHash, newToken(), newToken(), Date.now());
        q.insSettings.run(info.lastInsertRowid);
        return { user: q.userById.get(info.lastInsertRowid) };
      });
      try { return tx(); } catch (e) {
        if (isUnique(e)) return { error: /email/.test(e.message) ? 'email_taken' : 'username_taken' };
        throw e;
      }
    },
    getUser: (id) => q.userById.get(id),
    findUserByLogin: (ident) => q.userByLogin.get({ v: ident }),   // username OR email, both NOCASE
    getUserByOverlayToken: (t) => (typeof t === 'string' && t.length >= 20 ? q.userByOverlay.get(t) : undefined),
    getUserByWebhookToken: (t) => (typeof t === 'string' && t.length >= 20 ? q.userByWebhook.get(t) : undefined),
    userCount: () => q.countUsers.get().n,
    setPasswordHash(userId, hash) { db.transaction(() => { q.setPassword.run(hash, userId); q.delUserSessions.run(userId); })(); },
    regenerateOverlayToken(userId) { const t = newToken(); q.setOverlayToken.run(t, userId); return t; },
    regenerateWebhookToken(userId) { const t = newToken(); q.setWebhookToken.run(t, userId); return t; },

    // ---- settings ----
    getSettings: (userId) => q.getSettings.get(userId) || { user_id: userId, ...DEFAULT_SETTINGS },
    saveSettings(userId, s) { q.updSettings.run({ user_id: userId, ...s }); },

    // ---- integrations (secret_enc is ciphertext) ----
    getIntegration: (userId, provider) => q.getInteg.get(userId, provider),
    listIntegrations: (userId) => q.listInteg.all(userId),
    usersWithIntegration: (provider) => q.listProvider.all(provider).map((r) => r.user_id),
    putIntegration: (userId, provider, enc) => { q.putInteg.run(userId, provider, enc, Date.now()); },
    deleteIntegration: (userId, provider) => q.delInteg.run(userId, provider).changes > 0,

    // ---- sessions ----
    createSession(userId, ttlMs) {
      const token = newToken(); const now = Date.now();
      q.insSession.run(sha256hex(token), userId, now, now + ttlMs, now);
      return token;
    },
    getSession(token, idleMs) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
      const id = sha256hex(token); const s = q.getSession.get(id); const now = Date.now();
      if (!s) return null;
      if (s.expires_at < now || now - s.last_seen > idleMs) { q.delSession.run(id); return null; }
      if (now - s.last_seen > SESSION_TOUCH_MS) q.touchSession.run(now, id);
      return s;
    },
    deleteSession: (token) => { if (typeof token === 'string') q.delSession.run(sha256hex(token)); },
    deleteUserSessions: (userId) => q.delUserSessions.run(userId),
    pruneSessions: () => q.pruneSessions.run(Date.now()),

    // ---- alerts ----
    addAlert(userId, ev) {
      const info = q.insAlert.run(userId, ev.ts, ev.platform, ev.source, ev.donor, ev.amount, ev.currency, ev.message);
      if (info.lastInsertRowid % 20 === 0) q.pruneAlerts.run(userId, userId, KEEP_ALERTS);
      return Number(info.lastInsertRowid);
    },
    recentAlerts: (userId, n = 20) => q.recentAlerts.all(userId, n),
    lastAlertTs: (userId, source) => (q.lastAlertBySource.get(userId, source) || {}).ts || null,

    // ---- webhook de-duplication: true when ANY id was already seen ----
    markProcessed(userId, ids) {
      return db.transaction(() => {
        let dup = false; const now = Date.now();
        for (const id of ids) if (id && q.insProcessed.run(userId, String(id), now).changes === 0) dup = true;
        return dup;
      })();
    },
    pruneProcessed: () => q.pruneProcessed.run(Date.now() - 7 * 864e5),
  };
}

module.exports = { openStore, DEFAULT_SETTINGS };
