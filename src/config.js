'use strict';
// Configuration from environment (+ optional .env file, no dotenv dependency).
const fs = require('fs');
const os = require('os');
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
// Per-user writable data dir for local mode (npm run start:local / start-local scripts).
// The project was renamed from stream-alerts to Off-Brand Stream Tools: a data folder created under the old name keeps
// being used (nothing to migrate, nothing lost); new installs get the new folder name.
const DATA_DIR_NAME = 'off-brand-stream-tools';
const LEGACY_DATA_DIR_NAME = 'stream-alerts';
function defaultUserDataDir(env = process.env, platform = process.platform, exists = fs.existsSync) {
  const home = os.homedir();
  const base = platform === 'win32' ? (env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : (env.XDG_DATA_HOME || path.join(home, '.local', 'share'));
  const legacy = path.join(base, LEGACY_DATA_DIR_NAME);
  return exists(legacy) ? legacy : path.join(base, DATA_DIR_NAME);
}

function feePct(env) {
  const raw = env.PLATFORM_FEE_PERCENT !== undefined && String(env.PLATFORM_FEE_PERCENT).trim() !== '' ? env.PLATFORM_FEE_PERCENT
    : env.STRIPE_APP_FEE_PERCENT !== undefined && String(env.STRIPE_APP_FEE_PERCENT).trim() !== '' ? env.STRIPE_APP_FEE_PERCENT : 3;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(50, Math.max(0, n)) : 3;
}

function loadConfig(env = process.env, overrides = {}) {
  const pick = (key, name) => (overrides[key] !== undefined ? overrides[key] : env[name]);
  const mode = String(pick('mode', 'APP_MODE') || 'cloud').trim().toLowerCase();
  if (mode !== 'cloud' && mode !== 'local') throw new Error(`APP_MODE must be "cloud" or "local" (got "${mode}")`);
  const local = mode === 'local';
  const dataDir = path.resolve(String(pick('dataDir', 'DATA_DIR') || (local ? defaultUserDataDir(env) : path.join(__dirname, '..', 'data'))));
  const publicUrl = String(env.PUBLIC_URL || '').replace(/\/+$/, '');
  const cfg = {
    mode, local,
    appSecret: String(env.APP_SECRET || ''),
    port: int(env.PORT, 3000),
    // local: always loopback. cloud: HOST, else 0.0.0.0 when a platform injects PORT (Railway etc.), else loopback.
    host: local ? '127.0.0.1' : (env.HOST || (env.PORT ? '0.0.0.0' : '127.0.0.1')),
    dataDir,
    // DB file name kept from before the rename on purpose: existing installs / volumes / backups keep working
    dbPath: String(pick('dbPath', 'DB_PATH') || path.join(dataDir, 'stream-alerts.db')),
    publicUrl,
    // local mode is single-user: no sign-up, no login screen
    signupEnabled: local ? false : !falsy(env.SIGNUP_ENABLED === undefined || env.SIGNUP_ENABLED === '' ? 'true' : env.SIGNUP_ENABLED),
    maxUsers: local ? 1 : int(env.MAX_USERS, 200, 1),
    // 1 = one reverse proxy appending to X-Forwarded-For; x-real-ip = an edge that sets X-Real-IP (Railway)
    trustProxy: local ? false : String(env.TRUST_PROXY || '').trim().toLowerCase() === 'x-real-ip' ? 'x-real-ip' : truthy(env.TRUST_PROXY),
    // auto = Secure when the request arrived over HTTPS (directly, via TRUST_PROXY + X-Forwarded-Proto,
    // or when PUBLIC_URL is https://). local mode never uses Secure (plain http://127.0.0.1).
    cookieSecure: local ? false : truthy(env.COOKIE_SECURE) ? true : falsy(env.COOKIE_SECURE) ? false : 'auto',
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
    sessionDays: int(pick('sessionDays', 'SESSION_DAYS'), 90, 1),
    sessionIdleDays: int(pick('sessionIdleDays', 'SESSION_IDLE_DAYS'), int(pick('sessionDays', 'SESSION_DAYS'), 90, 1), 1),
    hostedOrigin: String(pick('hostedOrigin', 'DESKTOP_HOSTED_ORIGIN') || 'https://offbrandstreamertools.stream').replace(/\/+$/, ''),
    desktopOAuthMock: truthy(pick('desktopOAuthMock', 'DESKTOP_OAUTH_MOCK')),
    // Stripe Connect: STRIPE_PLATFORM_SECRET_KEY alone = Account Links onboarding (webhook auto-created at startup);
    // with STRIPE_CONNECT_CLIENT_ID = legacy OAuth. Without the key the "Connect with Stripe" button shows
    // "coming soon" and streamers use their own keys. Tips are direct charges on the streamer's account.
    stripeConnect: {
      clientId: String(env.STRIPE_CONNECT_CLIENT_ID || '').trim(),
      platformKey: String(env.STRIPE_PLATFORM_SECRET_KEY || '').trim(),
      webhookSecret: String(env.STRIPE_CONNECT_WEBHOOK_SECRET || '').trim(),
      accountType: String(env.STRIPE_CONNECT_ACCOUNT_TYPE || 'standard').trim().toLowerCase(),   // links mode: standard | express
      // platform service fee on Stripe Connect tips (application_fee_amount). PLATFORM_FEE_PERCENT (default 3, 0 = off);
      // the older STRIPE_APP_FEE_PERCENT still works when PLATFORM_FEE_PERCENT is not set.
      feePercent: feePct(env),
    },
    // "Connect YouTube" (Google OAuth, scope youtube.readonly). Optional: without both values the button shows "not set up".
    // Redirect URI to register in Google Cloud: <PUBLIC_URL>/auth/youtube/callback
    // "Connect Twitch" (follows/subs/bits/viewers). Redirect URI: <PUBLIC_URL>/auth/twitch/callback
    tiktokOAuth: { clientKey: String(env.TIKTOK_CLIENT_KEY || '').trim(), clientSecret: String(env.TIKTOK_CLIENT_SECRET || '').trim() },
    xOAuth: { clientId: String(env.X_CLIENT_ID || '').trim(), clientSecret: String(env.X_CLIENT_SECRET || '').trim(), consumerSecret: String(env.X_CONSUMER_SECRET || '').trim(), bearer: String(env.X_BEARER_TOKEN || '').trim(), webhookId: String(env.X_WEBHOOK_ID || '').trim() },
    twitchOAuth: { clientId: String(env.TWITCH_CLIENT_ID || '').trim(), clientSecret: String(env.TWITCH_CLIENT_SECRET || '').trim() },
    googleOAuth: { clientId: String(env.GOOGLE_CLIENT_ID || '').trim(), clientSecret: String(env.GOOGLE_CLIENT_SECRET || '').trim() },
    // Merch page (/merch). Fourthwall is read-only. STORE_ADMINS is who may open /admin/store.
    // STORE_MANAGER_TOKEN is the bearer token for the store JSON API. Neither can charge money.
    merch: require('./merch').settingsFromEnv(env),
    storeAdmins: String(env.STORE_ADMINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    storeManagerToken: String(env.STORE_MANAGER_TOKEN || '').trim(),
    logger: console,
  };
  Object.assign(cfg, overrides);
  return cfg;
}

// Local mode: if APP_SECRET is not provided, generate one and keep it in <dataDir>/app-secret (0600).
// (Weaker than an env var / OS keychain: anyone who can read the data dir can decrypt the DB.)
function ensureLocalSecret(cfg) {
  if (cfg.appSecret || !cfg.local) return;
  const f = path.join(cfg.dataDir, 'app-secret');
  if (fs.existsSync(path.join(cfg.dataDir, 'app-secret.enc'))) {
    throw new Error(`${cfg.dataDir} belongs to the desktop app: its secret is in the OS keychain. Start the desktop app, or use another DATA_DIR.`);
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(f)) cfg.appSecret = fs.readFileSync(f, 'utf8').trim();
  if (!cfg.appSecret || cfg.appSecret.length < 32) {
    cfg.appSecret = require('crypto').randomBytes(48).toString('base64url');
    fs.writeFileSync(f, cfg.appSecret + '\n', { mode: 0o600 });
  }
}

function validateConfig(cfg) {
  if (!cfg.appSecret || cfg.appSecret.length < 32) {
    throw new Error('APP_SECRET is required and must be at least 32 characters (it encrypts stored API keys; ' +
      'losing or changing it makes them unreadable). Generate one: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"');
  }
}

module.exports = { ensureLocalSecret, defaultUserDataDir, loadConfig, loadDotEnv, validateConfig, truthy };
