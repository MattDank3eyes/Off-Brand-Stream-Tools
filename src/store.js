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

// v2: tips history (never pruned, for statistics), public profile / tip page, uploaded media, pending tips
// (PayPal / Stripe Checkout), custom alert rules. Existing alerts are copied into `tips`.
const SCHEMA_V2 = `
ALTER TABLE alerts ADD COLUMN event_type TEXT NOT NULL DEFAULT 'tip';
ALTER TABLE alerts ADD COLUMN gif_id TEXT NOT NULL DEFAULT '';
CREATE TABLE tips (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'tip',
  platform   TEXT NOT NULL,
  source     TEXT NOT NULL,
  donor      TEXT NOT NULL,
  amount     REAL NOT NULL,
  currency   TEXT NOT NULL,
  message    TEXT NOT NULL DEFAULT '',
  gif_id     TEXT NOT NULL DEFAULT '',
  is_test    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX tips_user_ts ON tips(user_id, ts);
INSERT INTO tips (user_id, ts, platform, source, donor, amount, currency, message, is_test)
  SELECT user_id, ts, platform, source, donor, amount, currency, message, CASE WHEN platform = 'test' THEN 1 ELSE 0 END FROM alerts ORDER BY id;
CREATE TABLE profiles (
  user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name   TEXT NOT NULL DEFAULT '',
  bio            TEXT NOT NULL DEFAULT '',
  accent         TEXT NOT NULL DEFAULT '#8b5cf6',
  avatar_media   TEXT,
  banner_media   TEXT,
  links          TEXT NOT NULL DEFAULT '{}',     -- JSON {rumble, kick, x, antislave}: https URLs
  live_manual    TEXT NOT NULL DEFAULT '{}',     -- JSON {rumble, kick, x, antislave}: manual "live now" flags
  socials        TEXT NOT NULL DEFAULT '[]',     -- JSON [{label, url}]
  tip_enabled    INTEGER NOT NULL DEFAULT 0,
  presets        TEXT NOT NULL DEFAULT '3,5,10,25',
  currency       TEXT NOT NULL DEFAULT 'USD',
  min_amount     REAL NOT NULL DEFAULT 1,
  max_amount     REAL NOT NULL DEFAULT 500,
  show_recent    INTEGER NOT NULL DEFAULT 0,
  show_messages  INTEGER NOT NULL DEFAULT 0,
  show_top       INTEGER NOT NULL DEFAULT 0,
  gifs_enabled   INTEGER NOT NULL DEFAULT 0,
  giphy_key      TEXT NOT NULL DEFAULT '',       -- public browser key (GIPHY requires client-side calls)
  giphy_rating   TEXT NOT NULL DEFAULT 'pg',
  stripe_link    TEXT NOT NULL DEFAULT '',
  paypal_client_id  TEXT NOT NULL DEFAULT '',
  paypal_webhook_id TEXT NOT NULL DEFAULT '',
  paypal_mode       TEXT NOT NULL DEFAULT 'sandbox'
);
INSERT INTO profiles (user_id) SELECT id FROM users;
CREATE TABLE media (
  id         TEXT PRIMARY KEY,                    -- random, unguessable; served at /media/<id>
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,                       -- avatar | banner | sound | image (image = picture or short video)
  mime       TEXT NOT NULL,                       -- sniffed from magic bytes at upload
  size       INTEGER NOT NULL,
  duration_ms INTEGER,                            -- videos only
  name       TEXT NOT NULL DEFAULT '',            -- original file name (display only); bytes live in DATA_DIR/media/u<user>/<id>
  created_at INTEGER NOT NULL
);
CREATE INDEX media_user ON media(user_id);
CREATE TABLE pending_tips (
  id           TEXT PRIMARY KEY,                  -- sent as PayPal custom_id / Stripe metadata.pending_tip_id
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider     TEXT NOT NULL,                     -- paypal | stripe
  donor        TEXT NOT NULL,
  message      TEXT NOT NULL,
  gif_id       TEXT NOT NULL DEFAULT '',
  amount       REAL NOT NULL,
  currency     TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'created',   -- created | captured | alerted | failed
  order_id     TEXT,
  capture_id   TEXT,
  created_at   INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX pending_user ON pending_tips(user_id, created_at);
CREATE TABLE alert_rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type   TEXT NOT NULL,
  min_amount   REAL NOT NULL DEFAULT 0,
  name         TEXT NOT NULL DEFAULT '',
  template     TEXT NOT NULL,
  tts          INTEGER NOT NULL DEFAULT 1,
  voice        TEXT NOT NULL DEFAULT '',
  duration_ms  INTEGER NOT NULL DEFAULT 6000,
  text_color   TEXT NOT NULL DEFAULT '#ffffff',
  bg_color     TEXT NOT NULL DEFAULT '#14141e',
  accent_color TEXT NOT NULL DEFAULT '#8b5cf6',
  font         TEXT NOT NULL DEFAULT 'system',
  sound_media  TEXT,
  image_media  TEXT,
  giphy_id     TEXT NOT NULL DEFAULT '',
  video_sound  INTEGER NOT NULL DEFAULT 0,        -- uploaded video plays with sound (else muted)
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
);
CREATE INDEX rules_user ON alert_rules(user_id, event_type);
`;

// v3: event quantity (KICKs sent, subs gifted, months subscribed) for non-money events; onboarding checklist
// state (dismissed, overlay seen in OBS); the old Rumble-only
// chat TTS setting moves into the unified chat TTS settings (src/chat/store.js migrates the values).
const SCHEMA_V3 = `
ALTER TABLE alerts ADD COLUMN qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tips ADD COLUMN qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_settings ADD COLUMN onboarding_dismissed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_settings ADD COLUMN overlay_seen INTEGER NOT NULL DEFAULT 0;
`;

// v4: tip page extras. audience = which follower/sub counts to show; embed = live player settings.
const SCHEMA_V4 = `
ALTER TABLE profiles ADD COLUMN audience TEXT NOT NULL DEFAULT '{}';
ALTER TABLE profiles ADD COLUMN embed TEXT NOT NULL DEFAULT '{}';
`;

// v5: hold-and-approve card tips (Stripe manual capture). pending_tips.status gains held | declined.
const SCHEMA_V5 = `
ALTER TABLE profiles ADD COLUMN hold_tips INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pending_tips ADD COLUMN stripe_account TEXT;
`;

// v6: AI voice / media share tips, verified (signed-in) tippers.
const SCHEMA_V6 = `
ALTER TABLE profiles ADD COLUMN voice_cfg TEXT NOT NULL DEFAULT '{}';
ALTER TABLE pending_tips ADD COLUMN tip_type TEXT NOT NULL DEFAULT 'alert';
ALTER TABLE pending_tips ADD COLUMN voice TEXT NOT NULL DEFAULT '';
ALTER TABLE pending_tips ADD COLUMN media TEXT NOT NULL DEFAULT '';
ALTER TABLE pending_tips ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
`;

// v7: chargeback protection per streamer: card_safety JSON { require_3ds: 0|1 (default 1), hold_over: amount (0 = off) }
const SCHEMA_V7 = `
ALTER TABLE profiles ADD COLUMN card_safety TEXT NOT NULL DEFAULT '{}';
`;

// v8: page background (custom image / pattern / colors), alert style (themes, sounds, animations, tiers),
// all-in-one overlay layout, tip goal, first-run setup wizard progress.
const SCHEMA_V8 = `
ALTER TABLE profiles ADD COLUMN bg_media TEXT;
ALTER TABLE profiles ADD COLUMN page_bg TEXT NOT NULL DEFAULT '{}';
ALTER TABLE profiles ADD COLUMN alert_style TEXT NOT NULL DEFAULT '{}';
ALTER TABLE profiles ADD COLUMN overlay_cfg TEXT NOT NULL DEFAULT '{}';
ALTER TABLE profiles ADD COLUMN goal TEXT NOT NULL DEFAULT '{}';
ALTER TABLE profiles ADD COLUMN wizard TEXT NOT NULL DEFAULT '{}';
`;

// v9: platform service fee on Stripe Connect tips (fee in major units, fee_covered = tipper paid it on top)
const SCHEMA_V9 = `
ALTER TABLE pending_tips ADD COLUMN fee REAL NOT NULL DEFAULT 0;
ALTER TABLE pending_tips ADD COLUMN fee_covered INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tips ADD COLUMN fee REAL NOT NULL DEFAULT 0;
ALTER TABLE tips ADD COLUMN fee_covered INTEGER NOT NULL DEFAULT 0;
`;

const SCHEMA_V10 = `
ALTER TABLE profiles ADD COLUMN ui_prefs TEXT NOT NULL DEFAULT '{}';
`;

const SCHEMA_V11 = `
ALTER TABLE profiles ADD COLUMN stats_reset TEXT NOT NULL DEFAULT '{}';
`;

const SCHEMA_V12 = `
ALTER TABLE users ADD COLUMN ref_code TEXT;
ALTER TABLE users ADD COLUMN referred_by INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS users_ref_code ON users(ref_code);
CREATE INDEX IF NOT EXISTS users_referred_by ON users(referred_by);
CREATE TABLE IF NOT EXISTS team_members (owner_id INTEGER NOT NULL, member_id INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  invited_by INTEGER, created_at INTEGER NOT NULL, accepted_at INTEGER, PRIMARY KEY (owner_id, member_id));
CREATE TABLE IF NOT EXISTS team_invites (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, owner_id INTEGER NOT NULL, role TEXT NOT NULL,
  created_by INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS team_invites_owner ON team_invites(owner_id);
`;

const SCHEMA_V13 = `
CREATE TABLE IF NOT EXISTS desktop_errors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS desktop_errors_user ON desktop_errors(user_id, id);
`;

const PROFILE_JSON = ['stats_reset', 'ui_prefs', 'links', 'live_manual', 'socials', 'audience', 'embed', 'card_safety', 'page_bg', 'alert_style', 'overlay_cfg', 'goal', 'wizard'];
const PROFILE_COLUMNS = new Set(['stats_reset', 'ui_prefs', 'display_name', 'bio', 'accent', 'avatar_media', 'banner_media', 'links', 'live_manual', 'socials', 'audience', 'embed',
  'tip_enabled', 'presets', 'currency', 'min_amount', 'max_amount', 'show_recent', 'show_messages', 'show_top', 'gifs_enabled',
  'giphy_key', 'giphy_rating', 'hold_tips', 'card_safety', 'voice_cfg', 'stripe_link', 'paypal_client_id', 'paypal_webhook_id', 'paypal_mode',
  'bg_media', 'page_bg', 'alert_style', 'overlay_cfg', 'goal', 'wizard']);
const parseJson = (s, d) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : d; } catch { return d; } };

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
  if (db.pragma('user_version', { simple: true }) < 2) {
    db.transaction(() => { db.exec(SCHEMA_V2); db.pragma('user_version = 2'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 3) {
    db.transaction(() => { db.exec(SCHEMA_V3); db.pragma('user_version = 3'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 4) {
    db.transaction(() => { db.exec(SCHEMA_V4); db.pragma('user_version = 4'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 5) {
    db.transaction(() => { db.exec(SCHEMA_V5); db.pragma('user_version = 5'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 6) {
    db.transaction(() => { db.exec(SCHEMA_V6); db.pragma('user_version = 6'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 7) {
    db.transaction(() => { db.exec(SCHEMA_V7); db.pragma('user_version = 7'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 8) {
    db.transaction(() => { db.exec(SCHEMA_V8); db.pragma('user_version = 8'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 9) {
    db.transaction(() => { db.exec(SCHEMA_V9); db.pragma('user_version = 9'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 10) {
    db.transaction(() => { db.exec(SCHEMA_V10); db.pragma('user_version = 10'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 11) {
    db.transaction(() => { db.exec(SCHEMA_V11); db.pragma('user_version = 11'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 12) {
    db.transaction(() => { db.exec(SCHEMA_V12); db.pragma('user_version = 12'); })();
  }
  if (db.pragma('user_version', { simple: true }) < 13) {
    db.transaction(() => { db.exec(SCHEMA_V13); db.pragma('user_version = 13'); })();
  }

  const liveSince = (userId, cat) => { const r = q.getProfile.get(userId); let v = {}; try { v = r ? JSON.parse(r.stats_reset || '{}') : {}; } catch { v = {}; } return require('./stats-reset').since(v, 'live', cat); };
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
    insProfile: db.prepare('INSERT OR IGNORE INTO profiles (user_id, max_amount) VALUES (?, 100)'),   // new tip pages: $100 max (chargeback exposure)
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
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
    insAlert: db.prepare('INSERT INTO alerts (user_id, ts, platform, source, donor, amount, currency, message, event_type, gif_id, qty) VALUES (?,?,?,?,?,?,?,?,?,?,?)'),
    insTip: db.prepare('INSERT INTO tips (user_id, ts, event_type, platform, source, donor, amount, currency, message, gif_id, is_test, qty, fee, fee_covered) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
    recentTips: db.prepare('SELECT ts, donor, amount, currency, message, source FROM tips WHERE user_id = ? AND is_test = 0 AND amount > 0 AND ts >= ? ORDER BY id DESC LIMIT ?'),
    topSupporters: db.prepare(`SELECT MIN(donor) AS donor, currency, COUNT(*) AS count, ROUND(SUM(amount), 2) AS total FROM tips
      WHERE user_id = ? AND is_test = 0 AND amount > 0 AND lower(donor) != 'anonymous' AND ts >= ? GROUP BY lower(donor), currency ORDER BY total DESC, count DESC LIMIT ?`),
    getProfile: db.prepare('SELECT * FROM profiles WHERE user_id = ?'),
    insMedia: db.prepare('INSERT INTO media (id, user_id, kind, mime, size, duration_ms, name, created_at) VALUES (?,?,?,?,?,?,?,?)'),
    mediaMeta: db.prepare('SELECT id, user_id, kind, mime, size, duration_ms, name, created_at FROM media WHERE id = ?'),
    listMedia: db.prepare('SELECT id, user_id, kind, mime, size, duration_ms, name, created_at FROM media WHERE user_id = ? ORDER BY created_at DESC, id'),
    mediaUsage: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM media WHERE user_id = ?'),
    delMedia: db.prepare('DELETE FROM media WHERE id = ? AND user_id = ?'),
    insPending: db.prepare('INSERT INTO pending_tips (id, user_id, provider, donor, message, gif_id, amount, currency, created_at, tip_type, voice, media, verified) VALUES (@id,@user_id,@provider,@donor,@message,@gif_id,@amount,@currency,@created_at,@tip_type,@voice,@media,@verified)'),
    getPending: db.prepare('SELECT * FROM pending_tips WHERE id = ? AND user_id = ?'),
    setPendingOrder: db.prepare('UPDATE pending_tips SET order_id = ? WHERE id = ? AND user_id = ?'),
    setPendingStatus: db.prepare("UPDATE pending_tips SET status = ? WHERE id = ? AND user_id = ? AND status != 'alerted'"),
    setPendingCaptured: db.prepare("UPDATE pending_tips SET capture_id = ?, status = CASE WHEN status = 'alerted' THEN status ELSE 'captured' END WHERE id = ? AND user_id = ?"),
    completePending: db.prepare("UPDATE pending_tips SET status = 'alerted', completed_at = ? WHERE id = ? AND user_id = ? AND status != 'alerted'"),
    prunePending: db.prepare("DELETE FROM pending_tips WHERE (created_at < ? AND status NOT IN ('alerted','held','review')) OR created_at < ?"),
    setHeld: db.prepare("UPDATE pending_tips SET status = 'held', capture_id = ?, stripe_account = ?, amount = ?, currency = ? WHERE id = ? AND user_id = ? AND status = 'created'"),
    setReview: db.prepare("UPDATE pending_tips SET status = 'review' WHERE id = ? AND user_id = ? AND status NOT IN ('alerted','review','approving','declining')"),
    listReview: db.prepare("SELECT * FROM pending_tips WHERE user_id = ? AND status = 'review' ORDER BY created_at ASC LIMIT 50"),
    claimReview: db.prepare("UPDATE pending_tips SET status = 'approving' WHERE id = ? AND user_id = ? AND status = 'review'"),
    listHeld: db.prepare("SELECT * FROM pending_tips WHERE user_id = ? AND status = 'held' AND created_at > ? ORDER BY created_at DESC LIMIT 50"),
    claimHeld: db.prepare("UPDATE pending_tips SET status = ? WHERE id = ? AND user_id = ? AND status = 'held'"),
    listRules: db.prepare('SELECT * FROM alert_rules WHERE user_id = ? ORDER BY event_type, min_amount, id'),
    getRule: db.prepare('SELECT * FROM alert_rules WHERE id = ? AND user_id = ?'),
    countRules: db.prepare('SELECT COUNT(*) AS n FROM alert_rules WHERE user_id = ?'),
    insRule: db.prepare(`INSERT INTO alert_rules (user_id, event_type, min_amount, name, template, tts, voice, duration_ms, text_color, bg_color, accent_color, font, sound_media, image_media, giphy_id, video_sound, enabled, created_at)
      VALUES (@user_id,@event_type,@min_amount,@name,@template,@tts,@voice,@duration_ms,@text_color,@bg_color,@accent_color,@font,@sound_media,@image_media,@giphy_id,@video_sound,@enabled,@created_at)`),
    updRule: db.prepare(`UPDATE alert_rules SET event_type=@event_type, min_amount=@min_amount, name=@name, template=@template, tts=@tts, voice=@voice, duration_ms=@duration_ms,
      text_color=@text_color, bg_color=@bg_color, accent_color=@accent_color, font=@font, sound_media=@sound_media, image_media=@image_media, giphy_id=@giphy_id, video_sound=@video_sound, enabled=@enabled
      WHERE id=@id AND user_id=@user_id`),
    delRule: db.prepare('DELETE FROM alert_rules WHERE id = ? AND user_id = ?'),
    pruneAlerts: db.prepare('DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)'),
    recentAlerts: db.prepare('SELECT id, ts, event_type, platform, source, donor, amount, currency, message, gif_id, qty AS count FROM alerts WHERE user_id = ? AND ts >= ? ORDER BY id DESC LIMIT ?'),
    getAlert: db.prepare('SELECT id, ts, event_type, platform, source, donor, amount, currency, message, gif_id, qty AS count FROM alerts WHERE user_id = ? AND id = ?'),
    lastAlertBySource: db.prepare('SELECT MAX(ts) AS ts FROM alerts WHERE user_id = ? AND source = ?'),
    insProcessed: db.prepare('INSERT OR IGNORE INTO processed_events (user_id, ext_id, ts) VALUES (?,?,?)'),
    pruneProcessed: db.prepare('DELETE FROM processed_events WHERE ts < ?'),
    insDesktopError: db.prepare('INSERT INTO desktop_errors (user_id, ts, source, message, stack) VALUES (?,?,?,?,?)'),
    listDesktopErrors: db.prepare('SELECT id, ts, source, message, stack FROM desktop_errors WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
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
        q.insProfile.run(info.lastInsertRowid);
        return { user: q.userById.get(info.lastInsertRowid) };
      });
      try { return tx(); } catch (e) {
        if (isUnique(e)) return { error: /email/.test(e.message) ? 'email_taken' : 'username_taken' };
        throw e;
      }
    },
    getUser: (id) => q.userById.get(id),
    getUserByUsername: (name) => (typeof name === 'string' && name.length <= 32 ? q.userByName.get(name) : undefined),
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
    // alerts = last 200 for the dashboard; tips = full history for statistics (never pruned)
    addAlert(userId, ev) {
      const type = ev.event_type || 'tip', gif = ev.gif_id || '';
      const qty = Number.isInteger(ev.count) && ev.count > 0 && ev.count <= 1e7 ? ev.count : 0;
      const info = db.transaction(() => {
        const r = q.insAlert.run(userId, ev.ts, ev.platform, ev.source, ev.donor, ev.amount, ev.currency, ev.message, type, gif, qty);
        const fee = Number.isFinite(ev.fee) && ev.fee > 0 ? ev.fee : 0;
        q.insTip.run(userId, ev.ts, type, ev.platform, ev.source, ev.donor, ev.amount, ev.currency, ev.message, gif, ev.platform === 'test' ? 1 : 0, qty, fee, fee && ev.fee_covered ? 1 : 0);
        return r;
      })();
      if (info.lastInsertRowid % 20 === 0) q.pruneAlerts.run(userId, userId, KEEP_ALERTS);
      return Number(info.lastInsertRowid);
    },
    // "Reset stats" baselines (profiles.stats_reset): live leaderboards / history start at the latest reset; nothing is deleted
    recentTips: (userId, n = 10) => q.recentTips.all(userId, liveSince(userId, 'events'), n),
    topSupporters: (userId, n = 5) => q.topSupporters.all(userId, liveSince(userId, 'top'), n),
    topSupportersSince: (userId, since, n = 5) => q.topSupporters.all(userId, Math.max(since, liveSince(userId, 'top')), n),

    // ---- public profile / tip page ----
    getProfile(userId) {
      q.insProfile.run(userId);
      const p = { ...q.getProfile.get(userId) };
      for (const k of PROFILE_JSON) p[k] = parseJson(p[k], k === 'socials' ? [] : {});
      if (!Array.isArray(p.socials)) p.socials = [];
      return p;
    },
    // partial update; only whitelisted columns
    updateProfile(userId, fields) {
      q.insProfile.run(userId);
      const allowed = Object.keys(fields).filter((k) => PROFILE_COLUMNS.has(k));
      if (!allowed.length) return;
      const vals = {};
      for (const k of allowed) vals[k] = PROFILE_JSON.includes(k) ? JSON.stringify(fields[k]) : fields[k];
      db.prepare(`UPDATE profiles SET ${allowed.map((k) => `${k} = @${k}`).join(', ')} WHERE user_id = @user_id`).run({ ...vals, user_id: userId });
    },

    // ---- media metadata (the bytes are files under DATA_DIR/media, see src/media.js) ----
    addMedia(userId, { kind, mime, size, durationMs = null, name = '' }) {
      const id = newToken(18);
      q.insMedia.run(id, userId, kind, mime, size, durationMs, String(name).slice(0, 120), Date.now());
      return id;
    },
    mediaMeta: (id) => (typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id) ? q.mediaMeta.get(id) : undefined),
    getMedia: (id) => (typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id) ? q.mediaMeta.get(id) : undefined),
    listMedia: (userId) => q.listMedia.all(userId),
    mediaUsage: (userId) => q.mediaUsage.get(userId),
    deleteMedia: (userId, id) => (id ? q.delMedia.run(id, userId).changes > 0 : false),
    // where each of the user's files is used: { <mediaId>: ['Avatar', 'Rule "Big tip"', ...] }
    mediaRefs(userId) {
      const refs = {}; const add = (id, what) => { if (id) (refs[id] = refs[id] || []).push(what); };
      const p = q.getProfile.get(userId) || {};
      add(p.avatar_media, 'Avatar'); add(p.banner_media, 'Banner'); add(p.bg_media, 'Page background');
      const st = parseJson(p.alert_style, {});
      const snd = (x) => (typeof x === 'string' && x.startsWith('media:') ? x.slice(6) : null);
      add(snd(st.sound), 'Alert style sound');
      for (const t of Array.isArray(st.tiers) ? st.tiers : []) if (t) add(snd(t.sound), `Alert tier ${t.min}+`);
      for (const r of q.listRules.all(userId)) {
        const label = `Rule "${r.name || r.event_type + ' ≥ ' + r.min_amount}"`;
        add(r.image_media, label); add(r.sound_media, label);
      }
      return refs;
    },

    // ---- pending tips (created before redirecting the donor to PayPal / Stripe Checkout) ----
    createPendingTip(userId, t) {
      const id = 'tip_' + newToken(18);
      q.insPending.run({ id, user_id: userId, provider: t.provider, donor: t.donor, message: t.message, gif_id: t.gif_id || '', amount: t.amount, currency: t.currency, created_at: Date.now(),
        tip_type: t.tip_type || 'alert', voice: t.voice || '', media: t.media ? JSON.stringify(t.media) : '', verified: t.verified ? 1 : 0 });
      return id;
    },
    getPendingTip: (userId, id) => (typeof id === 'string' && /^tip_[A-Za-z0-9_-]{20,40}$/.test(id) ? q.getPending.get(id, userId) : undefined),
    setPendingOrder: (userId, id, orderId) => q.setPendingOrder.run(orderId, id, userId),
    setPendingStatus: (userId, id, status) => q.setPendingStatus.run(status, id, userId),
    setPendingCaptured: (userId, id, captureId) => q.setPendingCaptured.run(captureId, id, userId),
    // true exactly once per pending tip (atomic), so webhook + capture paths can never both alert
    setPendingHeld: (userId, id, { pi, account, amount, currency }) => q.setHeld.run(pi, account || null, amount, currency, id, userId).changes === 1,
    setPendingReview: (userId, id) => q.setReview.run(id, userId).changes === 1,
    listReviewTips: (userId) => q.listReview.all(userId),
    claimReviewTip: (userId, id) => q.claimReview.run(id, userId).changes === 1,
    listHeldTips: (userId) => q.listHeld.all(userId, Date.now() - 7 * 864e5),
    // atomic: held -> approving/declining; only one click wins
    claimHeldTip: (userId, id, status) => q.claimHeld.run(status, id, userId).changes === 1,
    completePendingTip: (userId, id) => q.completePending.run(Date.now(), id, userId).changes === 1,
    prunePending: () => q.prunePending.run(Date.now() - 4 * 864e5, Date.now() - 30 * 864e5),

    // ---- custom alert rules ----
    listRules: (userId) => q.listRules.all(userId),
    getRule: (userId, id) => q.getRule.get(Number(id) || 0, userId),
    countRules: (userId) => q.countRules.get(userId).n,
    saveRule(userId, r) {
      const row = { sound_media: null, image_media: null, giphy_id: '', video_sound: 0, ...r, user_id: userId };
      if (r.id) return q.updRule.run(row).changes > 0 ? Number(r.id) : null;
      return Number(q.insRule.run({ ...row, created_at: Date.now() }).lastInsertRowid);
    },
    deleteRule: (userId, id) => q.delRule.run(Number(id) || 0, userId).changes > 0,
    recentAlerts: (userId, n = 20) => q.recentAlerts.all(userId, liveSince(userId, 'events'), n),
    getAlert: (userId, id) => (Number.isSafeInteger(Number(id)) ? q.getAlert.get(userId, Number(id)) : undefined),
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
    addDesktopError(userId, row) {
      q.insDesktopError.run(userId, Number(row.ts) || Date.now(), String(row.source || 'app').slice(0, 40), String(row.message || '').slice(0, 500), String(row.stack || '').slice(0, 1500));
    },
    listDesktopErrors: (userId, n = 100) => q.listDesktopErrors.all(userId, Math.max(1, Math.min(200, Number(n) || 100))),
  };
}

module.exports = { openStore, DEFAULT_SETTINGS, SCHEMA_V1, SCHEMA_VERSION: 13 };
