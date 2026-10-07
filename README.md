# stream-alerts

Tip alerts + text-to-speech (TTS) overlay for small streamers on Rumble / Kick / X, shown in an OBS browser source.
One codebase, two modes:

- **Cloud mode** (default): multi-user web app. Open sign-up, login with username **or** email, each user gets their own
  overlay URL, settings, Rumble connection and Stripe webhook. Meant to run on a server behind HTTPS.
- **Local mode** (`APP_MODE=local` / `npm run start:local`): one user, no login screen, bound to `127.0.0.1`, data in your
  user profile. The base for a later Windows/Linux desktop client.

Node >= 20. Two runtime dependencies: [`ws`](https://github.com/websockets/ws) (WebSockets) and
[`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) (SQLite). Everything else (scrypt, AES-GCM, HMAC, HTTP,
cookies, CSRF, rate limiting, templating) uses Node built-ins.

**Status:** working multi-user core. Rumble (rants + optional chat TTS) and Stripe Payment Link tips are implemented.
Kick and X are "coming soon" placeholders. See [What is not done](#what-is-not-done).

## Quick start

```bash
npm install
npm test                      # 27 tests: accounts, CSRF, isolation, Stripe routing, secrets, Rumble, both modes

# Cloud mode (multi-user) on your machine
APP_SECRET=$(node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))") npm start
#   -> http://127.0.0.1:3000  (sign up, then Dashboard / Settings)

# Local mode (single user, no login)
npm run start:local           # -> http://127.0.0.1:3000/ ; APP_SECRET is generated into the data dir
```

Put settings in `.env` (copy `.env.example`; git-ignored) or real environment variables (they win over `.env`).

## Using it

1. **Sign up** (cloud) or just open the app (local).
2. **Dashboard**: copy the **OBS browser source URL** (`/overlay/<token>`). In OBS: Sources -> `+` -> **Browser**, paste the
   URL, width 1280, height 400. Press **Send test tip** to check it. The dashboard also shows connection status per
   integration and the last 20 alerts.
3. **Settings**:
   - Overlay & TTS: TTS on/off, max message length, voice (part of a voice name), hold time, chat TTS mode
     (off / `!tts` command only / all chat). Saved settings are pushed to open overlays immediately.
   - Regenerate overlay URL (the old URL stops working and connected overlays are disconnected).
   - **Rumble**: paste your Live Stream API URL. Stored encrypted; only a masked hint (`...?key=••••abcd`) is shown back.
   - **Stripe**: your personal webhook URL (`/webhook/stripe/<token>`) and a field for its signing secret (`whsec_...`),
     stored encrypted, shown back as `whsec_••••abcd`.
   - **Connect Kick / Connect X**: disabled "coming soon" cards.
   - Account (cloud only): change password (logs out your other sessions).

Overlay URL query params still override your saved settings for one browser source: `?tts=off`, `?maxlen=200`,
`?voice=Zira`, `?hold=6000`, `?filter=off`, `?rate=1&pitch=1&volume=1`, `?debug=1` (status line: ws state, voices count).

### TTS caveat (important)
The overlay uses the browser `speechSynthesis` API. **Speech audio was NOT tested here**
(headless box, no audio). Community reports (links below) say OBS's embedded browser (CEF)
may have no voices, may not speak, or its speech may not be captured when
"Control audio via OBS" is ticked. How to check on your machine: add `?debug=1` to your overlay URL; if
`voices:0`, or you hear nothing, use one of:
- Open your `/overlay/<token>` URL in a normal Chrome/Edge window and capture that window/audio in OBS
  (Window Capture + desktop audio).
- **TODO (not implemented):** server-generated audio. Server calls a cloud TTS, saves
  an MP3, sends `audio_url` in the WebSocket message, overlay plays it with `new Audio(url)`.
  A TODO marker sits in `public/overlay.html`.
- Chat TTS (not tip TTS) already has this: server engines (eSpeak NG / Piper / Google) and automatic fallback when
  the overlay reports no voices. See [docs/CHAT.md](docs/CHAT.md#chat-tts).

The overlay always still shows the card for `hold` ms if speech is unavailable, and has a
timeout so a silent TTS never blocks the queue.

## Modes and configuration

| Variable | Default | Notes |
|---|---|---|
| `APP_MODE` | `cloud` | `cloud` or `local`. `node server.js --local` also selects local. |
| `PORT` | `3000` | Honoured in both modes (Railway and similar platforms inject it). |
| `HOST` | cloud: `127.0.0.1`, or `0.0.0.0` when `PORT` is set by the environment | Local mode ignores it and always binds `127.0.0.1`. |
| `APP_SECRET` | - | **Required in cloud mode**, >= 32 chars. Key material for AES-256-GCM (stored secrets) and CSRF HMAC, derived with HKDF. Changing/losing it makes stored keys unreadable (users re-enter them; the UI says so). Local mode: generated into `DATA_DIR/app-secret` (mode 0600) if unset. |
| `DATA_DIR` | cloud: `./data`; local: `%APPDATA%\stream-alerts` (Windows), `~/Library/Application Support/stream-alerts` (macOS), `$XDG_DATA_HOME/stream-alerts` or `~/.local/share/stream-alerts` (Linux) | Holds `stream-alerts.db` (SQLite, WAL mode). On a PaaS, point it at a mounted volume. |
| `DB_PATH` | `DATA_DIR/stream-alerts.db` | Full override of the DB file. |
| `PUBLIC_URL` | - | e.g. `https://alerts.example.com`. Used to build overlay/webhook links; if it is `https://`, cookies are `Secure` and HSTS is sent. Recommended in cloud deployments. |
| `TRUST_PROXY` | `0` | `1` only behind a reverse proxy you control: client IP = rightmost `X-Forwarded-For`, HTTPS from `X-Forwarded-Proto`, host from `X-Forwarded-Host`. Local mode forces off. |
| `COOKIE_SECURE` | `auto` | `auto` = `Secure` (and `__Host-` cookie prefix) when the request is HTTPS. `true`/`false` force it. Local mode: never Secure (plain `http://127.0.0.1`). |
| `SIGNUP_ENABLED` | `true` | Open sign-up (no invite code). `false` hides/blocks sign-up; existing users can still log in. Local mode: always off. |
| `MAX_USERS` | `200` | Sign-up refuses new accounts beyond this. Local mode: 1. |
| `SESSION_DAYS` | `14` | Absolute session lifetime; sessions also expire after 7 idle days. |
| `MAX_MESSAGE_LEN` | `300` | Server-side cap for donor messages. |
| `MAX_RUMBLE_POLLERS` | `50` | Global cap of running Rumble pollers; users beyond it see an error on the dashboard. |
| `MAX_CONCURRENT_RUMBLE_FETCHES` | `4` | Global cap on simultaneous Rumble HTTP requests. |
| `RUMBLE_POLL_INTERVAL_SEC` | `5` | Per poller; values under 5 s are raised to 5 s for real hosts. |
| `RUMBLE_ALLOWED_HOSTS` | `rumble.com` | Hosts (and subdomains) a user's Rumble URL may point to (SSRF guard). |
| `RUMBLE_ALLOW_LOOPBACK` | `0` | Dev/test only: allow `http://127.0.0.1` Rumble URLs for `scripts/mock-rumble.js`. Never in production. |
| `MAX_OVERLAYS_PER_USER` / `MAX_OVERLAYS_TOTAL` | `5` / `1000` | Concurrent overlay WebSockets. |
| `SCRYPT_LOG_N`, `SCRYPT_P` | `15`, `3` | Password hashing cost (OWASP-listed scrypt option N=2^15, r=8, p=3). Parameters are stored with each hash. |

### Cloud mode

- Login page with username **or** email + password; sign-up with username, email, password.
- Every user gets: random 256-bit overlay token, separate webhook token (both regenerable), settings row, own Rumble poller,
  own Stripe secret. All realtime traffic is keyed by user id; tests prove A's tips never reach B's overlay.
- `/health` -> `{"ok":true,"mode":"cloud"}` (no counts, no user data) for platform health checks.
- `SIGTERM`/`SIGINT`: stops pollers, closes overlay sockets (code 1001, overlays reconnect to the new instance), closes the
  HTTP server and the DB; force-exits after 10 s.

### Local mode

- `npm run start:local` (or `APP_MODE=local npm start`). Binds `127.0.0.1` only, no HTTPS needed.
- A single owner account (`owner`) is created automatically. There is no login screen; the account has no usable password.
- Still protected: CSRF tokens + Origin/`Sec-Fetch-Site` checks on every state-changing request, and a DNS-rebinding guard
  (the UI/API only answers when the `Host` header is `127.0.0.1`, `localhost` or `[::1]`; token-authenticated paths
  `/overlay/`, `/ws/`, `/webhook/` stay reachable so a tunnel can forward Stripe webhooks).
- Any program running as you on the same computer can open the UI (no login): that is the design of local mode.
- Data (DB + generated `app-secret`) lives in the per-user data dir (table above). The generated secret sits next to the DB,
  so encryption at rest only helps if the DB file is copied without that file. A desktop client should move it into the
  OS keychain (not done).
- **Embedding** (later desktop wrapper): the server core has no UI-framework dependency.
  ```js
  const { startServer } = require('./src');          // or createApp() for full control
  const s = await startServer({ mode: 'local', dataDir: '/path/to/userData', port: 0 });  // port 0 = any free port
  // s.url -> "http://127.0.0.1:54321"; load it in a window. await s.close() on quit.
  ```

## Deployment (cloud mode)

The app speaks plain HTTP; put HTTPS in front of it. Stripe webhooks require a public HTTPS URL. Always set `APP_SECRET`
(keep a copy somewhere safe) and back up `DATA_DIR`.

**VPS + Caddy (reverse proxy with automatic HTTPS):**

```
# /etc/caddy/Caddyfile
alerts.example.com {
    reverse_proxy 127.0.0.1:3000
}
```
App env: `HOST=127.0.0.1 PORT=3000 PUBLIC_URL=https://alerts.example.com TRUST_PROXY=1 APP_SECRET=... DATA_DIR=/var/lib/stream-alerts`.
Run `npm ci --omit=dev && npm start` under systemd (or similar) as an unprivileged user. Keep the Node port closed to the
internet so only Caddy can set `X-Forwarded-*` headers. WebSockets pass through Caddy's `reverse_proxy` without extra config.

**Railway (planned):** no Railway config file is included; the default `npm start` is the start command. Railway injects
`PORT`, so the app listens on `0.0.0.0:$PORT`. Attach a volume and set `DATA_DIR` to its mount path (otherwise the SQLite DB
is lost on redeploy), set `APP_SECRET` and `PUBLIC_URL=https://<your domain>` (makes cookies `Secure`). Health check path:
`/health`. Unconfirmed until tried: exactly how Railway's edge sets `X-Forwarded-For` (only turn on `TRUST_PROXY=1` after
checking, otherwise per-IP rate limits see the proxy address), and whether its Node build picks Node 20 (pin it with
`engines`/the platform setting if not).

**Fly.io** works the same way in principle (Fly volume -> `DATA_DIR`, secrets -> `APP_SECRET`); no config is provided and it
was not tried.

Notes: one process only (rate limits, offline alert queue and WebSocket hub are in memory; SQLite is a single file), so do
not scale to several instances. `better-sqlite3` is pinned to **12.9.0**: newer 12.x releases ship no prebuilt binary for
Node 20 (checked against the GitHub release assets on 2026-10-04) and 13.x requires Node 22. Prebuilt 12.9.0 binaries exist for
Linux x64 (glibc and musl), Linux arm64 (glibc), Windows x64 and macOS x64/arm64; elsewhere `npm install` needs Python, `make` and a C++ compiler.
Moving to Node 22 later allows upgrading.

**Forgot password?** There is no reset email. On the server: `npm run reset-password -- <username-or-email>` (same env/
`DATA_DIR` as the app; prompts for the new password, logs that user out everywhere).

## Security notes

- **Passwords:** scrypt (Node `crypto`), random 16-byte salt per hash, parameters stored in the hash, constant-time compare,
  async with a small concurrency cap. Unknown usernames cost the same scrypt work (no timing hint), and the login error is
  generic. Sign-up does reveal whether a username/email is taken (unavoidable without email verification).
- **Sessions:** 256-bit random token in an `HttpOnly; SameSite=Lax` cookie (`Secure` + `__Host-` prefix over HTTPS); only
  its SHA-256 is stored. New session on login/sign-up; all sessions dropped on password change. 14-day absolute / 7-day idle.
- **CSRF:** every state-changing form/JSON request needs an HMAC token tied to the session (or, before login, to an anonymous
  cookie), plus Origin and `Sec-Fetch-Site` checks. Forms need `application/x-www-form-urlencoded`, the test-tip API needs
  JSON + `X-CSRF-Token`.
- **Rate limits (in memory):** login 30 attempts / 10 min per IP and 10 failures / 15 min per account (an attacker can
  therefore lock an account for 15 min: accepted trade-off), sign-up 10 / hour per IP, test tips 20 / min per user, settings
  60 / min per user, webhooks 300 / min per user, invalid overlay/webhook tokens 30 / min per IP.
- **Secrets at rest:** Rumble URL and Stripe signing secret are encrypted with AES-256-GCM (key from `APP_SECRET` via HKDF;
  random IV; the user id + provider are authenticated data, so a ciphertext copied to another user's row fails). Never sent
  back in full (last 4 characters only), never logged (Rumble errors are redacted; tests scan logs, pages and API responses).
  Anyone with both the DB and `APP_SECRET` can decrypt them.
- **Tokens in URLs:** overlay/webhook URLs are bearer secrets. `Referrer-Policy: no-referrer`, request paths are never logged,
  regenerating invalidates the old URL immediately.
- **SSRF:** user-supplied Rumble URLs must be `https://` on `rumble.com` (or subdomain, or `RUMBLE_ALLOWED_HOSTS`), no
  credentials, no odd ports, and redirects are not followed.
- **Headers:** strict CSP (no inline scripts/styles), `X-Frame-Options: DENY`, `nosniff`, HSTS over HTTPS.
- **Stripe:** each user's events are verified with that user's own secret (HMAC-SHA256 over the raw body, 5-minute tolerance,
  timing-safe), de-duplicated per user in SQLite by event id and Checkout Session id.

## Stripe tips (Payment Link -> alert + TTS)

Each user connects their own Stripe account: Settings -> Stripe shows a personal webhook URL
`https://<host>/webhook/stripe/<token>`. Only `checkout.session.completed` with `payment_status: "paid"` raises an alert.
Donor = custom field `name`, else the card holder's name, else `Anonymous`; message = custom field `message`.
Responses: 404 unknown token, 503 no secret saved, 400 bad/old signature, 200 for handled/ignored/duplicate events.

### One-time Stripe setup (start in **test mode**, toggle in the Dashboard)

1. **Payment Link, customer chooses amount.** Dashboard -> Payment Links -> **New** ->
   **Customers choose what to pay**; add a title, optionally a suggested amount and
   min/max (default max is 10,000.00 USD). Click **Create link**. Stripe has requirements
   for accepting tips/donations - read them on their support page before going live.
2. **Two custom text fields with keys `name` and `message`.** In the link editor use
   **Add custom fields** -> **Text** twice (labels e.g. "Your name" and "Message"; label max
   50 chars, text answer max 255 chars, up to 3 fields, mark them optional if you like).
   **Caveat:** Stripe's docs say each field has a `key` but the Dashboard docs don't say you can
   *set* it. After a test payment, look at the event in Workbench/Dashboard: if the keys aren't
   `name` / `message`, the server also matches the **label** (case-insensitive: "Name",
   "Message"), or create the link with the API, where the key is explicit (use *your test
   key*, `sk_test_...`; the price needs `custom_unit_amount`):
   ```bash
   curl https://api.stripe.com/v1/products -u "sk_test_XXX:" -d name="Stream tip"
   curl https://api.stripe.com/v1/prices -u "sk_test_XXX:" -d currency=usd \
     -d "custom_unit_amount[enabled]=true" -d product=prod_XXX
   curl https://api.stripe.com/v1/payment_links -u "sk_test_XXX:" \
     -d "line_items[0][price]=price_XXX" -d "line_items[0][quantity]=1" -d submit_type=donate \
     -d "custom_fields[0][key]=name" -d "custom_fields[0][label][type]=custom" \
     -d "custom_fields[0][label][custom]=Your name" -d "custom_fields[0][type]=text" \
     -d "custom_fields[0][optional]=true" \
     -d "custom_fields[1][key]=message" -d "custom_fields[1][label][type]=custom" \
     -d "custom_fields[1][label][custom]=Message" -d "custom_fields[1][type]=text" \
     -d "custom_fields[1][text][maximum_length]=200" -d "custom_fields[1][optional]=true"
   ```
3. Share the link's `https://buy.stripe.com/...` (or `donate.stripe.com`) URL in your
   stream panels/chat.

### Connect the webhook

1. Settings -> Stripe: copy **Your webhook URL**.
2. Stripe Dashboard -> Developers -> **Workbench -> Webhooks -> Create an event destination** -> *Your account* -> event
   **`checkout.session.completed`** -> *Webhook endpoint* -> paste the URL.
3. Reveal the signing secret (`whsec_...`), paste it into Settings -> Stripe -> Save. Test and live mode have separate
   endpoints and secrets.
4. Make a test payment (card `4242 4242 4242 4242`); the endpoint's *Event deliveries* tab should show `200`.

Local mode / local testing: `stripe listen --events checkout.session.completed --forward-to <your webhook URL>` prints a
`whsec_...` to save in Settings; or expose only `/webhook/stripe/...` with a tunnel (e.g. `cloudflared tunnel --url
http://localhost:3000`, ideally with a path rule).

Without Stripe at all:
```bash
node scripts/fake-stripe-event.js --url http://127.0.0.1:3000/webhook/stripe/<token> --secret whsec_<what you saved> \
  --amount 12.50 --name Alice --message hi      # also --currency jpy, --status unpaid, --bad-sig, --old, --id evt_x
```

Limits: delayed payment methods that complete as `unpaid` are ignored (`checkout.session.async_payment_succeeded` is not
handled); refunds/disputes do not retract alerts; zero/three-decimal currency lists are from memory of Stripe's docs.

## Rumble (rants -> tip alerts, optional chat TTS)

Settings -> Rumble: paste the URL from https://rumble.com/account/livestream-api (it contains your private key; Rumble's
official v1.1 Live Stream API is a key-in-URL JSON endpoint without webhooks, so the server polls it). Each user's poller
runs independently and starts/stops when the URL is saved/removed; chat-mode changes apply without restarting it. After a
server restart pollers resume from the DB, staggered.

Behaviour (unchanged from the single-user version): the first successful poll only records history (nothing replayed);
later polls emit unseen items. No item ids exist, so items are keyed by `created_on + username + text (+ amount)` as a
multiset. Not live is a normal state. Failures back off exponentially (max 5 min, `Retry-After` honoured). Rants during
downtime are not recovered. The dashboard shows `live / not_live / error / ...`, last error (redacted) and last poll time.

**Chat TTS** (per user, default off): `command` mode reads messages starting with `!tts ` (prefix stripped), `all` reads
every message. Rate limited to 6 messages/min and one per viewer per 30 s; control chars stripped, links -> "link",
placeholder profanity mask (easy to evade). Chat is never queued: dropped if no overlay is connected.

**Test without Rumble:** `scripts/mock-rumble.js` serves the documented JSON shape with fake data.
```bash
npm run mock:rumble -- --auto 6            # mock API on :9099
RUMBLE_ALLOW_LOOPBACK=1 npm run start:local  # then Settings -> Rumble:
#   http://127.0.0.1:9099/-livestream-api/get-data?key=mockkey
curl 'localhost:9099/mock/rant?user=Alice&cents=500&text=hi'   # also /mock/chat /mock/offline /mock/fail?code=500&n=3
```

## Chat, Kick, chat TTS and chat widgets

Details, environment and verified/unconfirmed facts: **[docs/CHAT.md](docs/CHAT.md)**. Code: `src/chat/`.

- **Chat overlay** `/chat/<overlay-token>` (Rumble + Kick in one unified model: platform icons, coloured names, badges,
  emote images, fade-out, max lines, font size), **viewer widget** `/widget/viewers/<token>` (total + per platform),
  **emote wall** `/widget/emotes/<token>`, **chat dashboard** `/dashboard/chat` (status, reconnect, TTS skip/clear,
  Kick delete/ban/timeout when granted). Settings: **Chat & TTS** (`/settings/chat`).
- **Chat TTS**: off / all / `!tts` / subs + donors, per-platform toggles, ignored users, read-username, per-minute and
  per-user limits, queue cap (drop oldest), max chars, profanity filter (leetspeak, repeated letters), link and emote
  handling. Tip alerts always win (chat waits, an interrupted message is replayed). Browser `speechSynthesis` by default;
  server engines eSpeak NG, Piper or Google Cloud TTS, with automatic fallback when OBS has no voices.
- **X**: awaiting API approval (stub). **AntiSlave**: no public API - use AntiSlave's built-in overlay.

### Kick app registration

1. Enable **2FA** on the Kick account, then open **https://kick.com/settings/developer** and create an app
   (gives a Client ID and Client Secret).
2. **Redirect URL**: `https://<PUBLIC_URL>/auth/kick/callback` (local test: `http://localhost:3000/auth/kick/callback`).
3. Edit the app -> **Enable Webhooks** -> **Webhook URL** `https://<PUBLIC_URL>/webhook/kick` (one URL for all users;
   must be public - in local mode use a tunnel or the cloud relay, see docs/CHAT.md).
4. Scopes requested from each streamer: `user:read events:subscribe`; optional `moderation:chat_message:manage`,
   `moderation:ban`, `chat:write` (ticked on the connect form).
5. Set `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`, `PUBLIC_URL` (and `KICK_REDIRECT_URI` if it differs) and restart. Each
   streamer clicks **Chat & TTS -> Connect Kick**.

**Test without Kick:** `scripts/mock-kick.js` (mock id.kick.com + api.kick.com that also signs webhooks); see
`test/kick.test.js`.

## Architecture

```
server.js              entry: .env, --local, startServer(), graceful SIGTERM/SIGINT
src/index.js           embeddable API: createApp(), startServer()
src/app.js             wiring, router, static files, WebSocket upgrade, /health, local-mode Host guard
src/config.js          env -> config (modes, data dir, limits), local APP_SECRET generation
src/store.js           SQLite schema (PRAGMA user_version migrations) + prepared queries
src/crypto.js          scrypt, AES-256-GCM secret box (HKDF from APP_SECRET), CSRF HMAC, tokens
src/auth.js            sessions, cookies, CSRF, Origin checks (local mode: implicit owner session)
src/limits.js          in-memory rate limiter
src/validate.js        input validation, Rumble URL allow-list, secret masking
src/hub.js             per-user WebSocket hub: config push, offline queue, heartbeat
src/pollers.js         one Rumble poller per user, global limits
src/rumble.js          Rumble Live Stream API poller (dedupe, backoff, redaction, chat filter)
src/stripe.js          Stripe-Signature verification, Checkout Session -> tip
src/events.js          tip normalisation
src/views.js           server-rendered HTML (escaped, no inline JS)
src/routes/auth.js     /login /signup /logout
src/routes/pages.js    /dashboard /settings/* /api/status /api/test-tip
src/routes/overlay.js  /overlay/<token>  /ws/<token>  /webhook/stripe/<token>
public/overlay.html    OBS page (+ static/overlay.js, overlay.css)
public/static/         dashboard.js, style.css
scripts/               mock-rumble.js, fake-stripe-event.js, reset-password.js
test/                  node:test suites; testlib/helpers.js
```

DB tables: `users` (username/email unique case-insensitive, scrypt hash, overlay + webhook tokens), `user_settings`,
`integrations` (user, provider, encrypted secret), `sessions` (SHA-256 of token), `alerts` (last 200 per user),
`processed_events` (Stripe de-duplication, 7 days).

Realtime: overlay connects to `/ws/<overlay token>`; the server sends `{type:"config"}`, then any queued tips (max 100, max
6 h old, in memory), then `{type:"tip"|"chat"}` events. Heartbeat: protocol ping + `{type:"hb"}` every 20 s; dead sockets
are terminated; the overlay reconnects with exponential backoff (max 30 s) and also if it hears nothing for 50 s.

Removed from the single-user prototype: `/control` (replaced by the dashboard), `/overlay` without a token, the global
`/webhook/tip` generic webhook and `/api/rumble/status`, env-based `RUMBLE_*`/`STRIPE_WEBHOOK_SECRET` settings (now per user
in Settings), `scripts/test-rumble.js` (ported to `test/rumble.test.js`).

## What is not done

- **X** chat (stub: awaiting API approval). **Kick** is implemented (docs/CHAT.md) but was only tested against a local
  mock, never against real Kick; sending chat (`chat:write`) is not implemented.
- **Password-reset email** and email verification (owner CLI `reset-password` exists). No account deletion UI, no admin UI.
- **Desktop client** (Windows/Linux/macOS wrapper, e.g. Electron) - only the local mode it would wrap exists. Local mode was
  tested on Linux only; Windows paths are unit-tested, not run.
- **Railway/Fly.io deployment** has not been performed; only the start script and the env knobs exist.
- Server-side TTS audio fallback (OBS's embedded browser may not speak; see TTS caveat). Speech was never heard in testing.
- Rumble follows/subs/gifted subs; Stripe async payments/refunds; a generic per-user tip webhook.
- Single process only (in-memory rate limits, queue and hub). Offline-queued alerts are lost on restart (history stays in DB).
- No UI screenshot/browser test was run; pages were checked via HTTP tests only.

## Platform / tip-source support (researched 2026-10-03)

"Verified" = stated on an official doc page I read. "Unconfirmed" = not found in official
docs, or only seen via third-party/secondary sources.

| Source | What is verified | URL | Unconfirmed / limits |
|---|---|---|---|
| **Kick** (events) | Public API + OAuth 2.1 (`id.kick.com`, PKCE S256, app & user tokens). Webhooks (POST to a public HTTPS URL) for `chat.message.sent`, `channel.followed`, `channel.subscription.new/renewal/gifts`, `kicks.gifted` (amount, gift name, message), `livestream.status.updated`, `moderation.banned`, `channel.reward.redemption.updated`. Chat can be read via the `chat.message.sent` webhook; chat can be sent via `POST /public/v1/chat` (scope `chat:write`, 500 chars). Webhook sender is verified with `Kick-Event-Signature` + Kick public key. Scope `events:subscribe`. | https://docs.kick.com/ , https://docs.kick.com/events/event-types.md , https://docs.kick.com/events/subscribe-to-events.md , https://docs.kick.com/events/webhook-security.md , https://docs.kick.com/getting-started/generating-tokens-oauth2-flow.md | Webhook needs a public URL (docs suggest tunnels like Cloudflare Tunnel/ngrok; localhost won't work). Unverified apps limited to 1,000 `chat.message.sent` subscriptions (fine for one channel). Failing webhooks for >1 day get auto-unsubscribed. Whether `kicks.gifted` amount maps to money: unconfirmed (units not stated). No documented WebSocket/pull API for chat: unconfirmed. |
| **Rumble** | Official Live Stream API (v1.1): you generate a URL containing your key at the account page; **no auth; polled HTTP JSON**. Includes recent chat messages, **rants** (username, text, `amount_cents/dollars`), followers, subscribers, gifted subs, viewer count. Values under `livestreams` only populated while live; max 50 recent chat/rants. | https://rumble.support/help/how-to-use-rumble-s-live-stream-api , key page: https://rumble.com/account/livestream-api | No push/webhooks documented -> must poll. Rate limits: unconfirmed. Rant IDs not in the sample payload, so de-duplicating means comparing `created_on`+username+text (my inference). Treat the URL as a secret. **Implemented** in `src/rumble.js`. Re-verified 2026-10-03: the official help page documents the JSON (field names below) but does **not** print the endpoint path; `https://rumble.com/-livestream-api/get-data?key=...` comes from third-party tools (Pipedream's Rumble app, a hackathon project, cocorum), not Rumble docs. The account page needs login (Cloudflare/JS), so the URL it displays was not seen: just paste whatever it gives you into Settings -> Rumble. Verified from the help page: `livestreams[].chat.{latest_message,recent_messages,latest_rant,recent_rants}`, message `{username,badges,text,created_on}`, rant adds `{expires_on,amount_cents,amount_dollars}`, ISO-8601 timestamps with offset, max 50 results, values only populated while live, no auth. Unconfirmed: rate limit (cocorum says 5 s minimum "as defined by Rumble", third party), whether `livestreams` is `[]` or just empty-fielded when offline (code handles both), whether rants also appear in `recent_messages` (code skips a message identical to a rant), `badges` type (help page: array; cocorum reads it as an object), rant currency (assumed USD; field is `amount_dollars`), extra fields such as `visibility` seen only via cocorum, behaviour when >50 items arrive between polls. |
| **X (Twitter)** | Official **Livestream API**: stream sources (RTMPS), broadcasts, scheduling, send/moderate chat. Live chat is read via **X Activity API** subscription to `broadcast.chat` (webhook, CRC validation). OAuth 2.0 PKCE, scopes `broadcast.read` / `broadcast.write`. **Access limited to whitelisted apps** via an access form. `GET /2/broadcasts/:id/chat` history only valid after the broadcast ended. | https://docs.x.com/livestream-api/introduction.md , https://docs.x.com/livestream-api/getting-started.md , https://docs.x.com/livestream-api/chat/accessing-live-chat.md , https://docs.x.com/livestream-api/typical-workflow.md | Approval odds / cost / Activity API pricing for a hobby app: unconfirmed. "Events for alerts" beyond chat (e.g. tips): not found in docs I read - unconfirmed. 140-char chat limit seen only in a third-party OpenAPI mirror: unconfirmed. Media Studio / Periscope successor details: secondary news only (netinfluencer.com). |
| **Powerchat** (tips) | Official docs describe an alertbox/TTS overlay URL `https://powerchat.live/<username>/tts` (browser source), Rumble + Kick integrations (shows their chat/subs/rants in Powerchat overlays), and linking to Streamlabs so Powerchat events appear in Streamlabs alerts. | https://learn.powerchat.live/overlay-configuration/paid-text-to-speech-overlay.md , https://learn.powerchat.live/external-integrations/rumble-integration.md , https://learn.powerchat.live/external-integrations/kick-integration.md , https://learn.powerchat.live/external-integrations/streamlabs-integration.md , index: https://learn.powerchat.live/llms.txt | **No public API or webhook documented** in the docs index -> cannot push Powerchat tips into this app officially. Options: run Powerchat's own overlay next to this one, or ask Powerchat support about webhooks (unconfirmed). |
| **Beacons** (tips) | Help center documents only a Zapier "Catch Hook" webhook for the Email & SMS block responses. | https://help.beacons.ai/en/articles/4697857 | No documented API or tip-event webhook found. A read-only OAuth MCP endpoint exists per a third-party survey (https://raw.githubusercontent.com/api-evangelist/beaconsai/refs/heads/main/apis.yml) - not documented by Beacons: unconfirmed. Whether Beacons has a tip-jar webhook at all: unconfirmed. |
| **Venmo** (personal) | Official PayPal developer pages cover Venmo only as a checkout button and as a Payouts destination (US only). PayPal webhook event list is for merchant/payment events. | https://developer.paypal.com/venmo/test , https://developer.paypal.com/payouts/use-payouts/venmo , https://developer.paypal.com/api/rest/webhooks/event-names/ | **No official webhook/API for receiving personal Venmo payments found.** Claim "Venmo's own developer API in maintenance mode since 2016" is from a blog only: unconfirmed. Venmo payments can't carry a reliable machine-readable donor message to us without a merchant account (unconfirmed). |
| **Cash App** (personal) | Official Cash App Pay developer docs: Customer Request / Network / Management APIs; Management API handles API keys and webhooks. This is a merchant payments product (Pay Kit checkout). | https://developers.cash.app/cash-app-pay-partner-api/guides/technical-guides/api-fundamentals/introduction-to-cash-app-pay-ap-is | **No official webhook for personal $cashtag receipts found.** Individual eligibility for the Partner API, and the exact webhook event list (seen only via third-party OpenAPI mirror): unconfirmed. |

### TTS options

| Option | Verified | URL | Notes |
|---|---|---|---|
| Browser Web Speech API (`speechSynthesis`) | MDN marks it Baseline / widely available in browsers; `speak()` queues utterances, `getVoices()` lists device voices. | https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis | Free, no server. Voices vary by OS/browser. **OBS browser source reliability is poor** (forum/GitHub reports, not official docs - treat as unconfirmed for your OBS version): https://obsproject.com/forum/threads/browser-source-unable-to-load-voices-or-speak-with-html5-tts.85257/ , https://github.com/obsproject/obs-browser/issues/404 |
| Google Cloud Text-to-Speech | Pricing page: Standard and WaveNet voices free up to 4M chars/month then $4 per 1M chars; Neural2 1M free then $16/1M; Chirp 3 HD $30/1M. Billing must be enabled. Per-request input limit 5,000 bytes (per quotas page, from search summary). | https://cloud.google.com/text-to-speech/pricing , https://docs.cloud.google.com/text-to-speech/quotas | Needs account + API credentials; returns audio you host and play (the TODO fallback). Other providers not researched. |

Moderation/length: neither the Web Speech API nor Google TTS filters content - the app has to.
Do it server- and overlay-side: length cap (message <= 300 on server, <= 200 spoken by default),
profanity filter, URL stripping, rate limits/queue cap, and ideally a streamer approve/skip control.
Platform limits for reference: Kick chat message <= 500 chars.

## Roadmap

1. Kick: done on branch `features-chat` (docs/CHAT.md); next: test against real Kick, send chat (`chat:write`).
2. Desktop wrapper around local mode (Electron or similar) with the secret in the OS keychain.
3. Password-reset email + email verification; account deletion.
4. Server-side TTS audio fallback for tip alerts (chat TTS has it: docs/CHAT.md).
5. Moderation: real blocklist, min amount, approve/skip queue.
6. X chat via the Livestream/Activity API if app access is granted.
