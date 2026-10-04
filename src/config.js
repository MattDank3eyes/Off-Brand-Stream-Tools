'use strict';
// Configuration from environment (+ optional .env file, no dotenv dependency).
const fs = require('fs');
const path = require('path');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const truthy = (v) => /^(1|on|true|yes|enabled?)$/i.test(String(v == null ? '' : v).trim());
const falsy = (v) => /^(0|off|false|no|disabled?)$/i.test(String(v == null ? '' : v).trim());
const int = (v, d, min = 0) => { const n = Number(v); return Number.isFinite(n) && n >= min ? Math.floor(n) : d; };

// `overrides` is for tests / embedding; it wins over env.
function loadConfig(env = process.env, overrides = {}) {
  const appSecret = String(env.APP_SECRET || '');
  const cfg = {
    appSecret,
    port: int(env.PORT, 3000),
    host: env.HOST || '127.0.0.1',
    dbPath: env.DB_PATH || path.join(__dirname, '..', 'data', 'stream-alerts.db'),
    publicUrl: String(env.PUBLIC_URL || '').replace(/\/+$/, ''),
    signupEnabled: !falsy(env.SIGNUP_ENABLED === undefined || env.SIGNUP_ENABLED === '' ? 'true' : env.SIGNUP_ENABLED),
    maxUsers: int(env.MAX_USERS, 200, 1),
    trustProxy: truthy(env.TRUST_PROXY),
    // auto = Secure when the request arrived over HTTPS (directly, or via TRUST_PROXY + X-Forwarded-Proto)
    cookieSecure: truthy(env.COOKIE_SECURE) ? true : falsy(env.COOKIE_SECURE) ? false : 'auto',
    maxMessageLen: int(env.MAX_MESSAGE_LEN, 300, 10),
    maxPollers: int(env.MAX_RUMBLE_POLLERS, 50, 0),
    maxConcurrentFetches: int(env.MAX_CONCURRENT_RUMBLE_FETCHES, 4, 1),
    rumblePollIntervalSec: Number(env.RUMBLE_POLL_INTERVAL_SEC) > 0 ? Number(env.RUMBLE_POLL_INTERVAL_SEC) : 5,
    rumbleAllowedHosts: String(env.RUMBLE_ALLOWED_HOSTS || 'rumble.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    rumbleAllowLoopback: truthy(env.RUMBLE_ALLOW_LOOPBACK), // dev/test only (mock server); keep off in production
    maxOverlaysPerUser: int(env.MAX_OVERLAYS_PER_USER, 5, 1),
    maxOverlaysTotal: int(env.MAX_OVERLAYS_TOTAL, 1000, 1),
    // scrypt cost (OWASP-listed: N=2^15, r=8, p=3). Tests lower it.
    scrypt: { N: 2 ** int(env.SCRYPT_LOG_N, 15, 4), r: 8, p: int(env.SCRYPT_P, 3, 1) },
    sessionDays: int(env.SESSION_DAYS, 14, 1),
    sessionIdleDays: 7,
    logger: console,
  };
  Object.assign(cfg, overrides);
  return cfg;
}

function validateConfig(cfg) {
  if (!cfg.appSecret || cfg.appSecret.length < 32) {
    throw new Error('APP_SECRET is required and must be at least 32 characters (it encrypts stored API keys; ' +
      'losing or changing it makes them unreadable). Generate one: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"');
  }
}

module.exports = { loadConfig, loadDotEnv, validateConfig, truthy };
