# Early access guide

Off-Brand Stream Tools (formerly Stream Alerts) is ready for a small group of early-access streamers. This page covers how to run it (desktop app,
local scripts, Docker or Railway), what to check on day one, how to back up, and what is **not** proven yet.
For feature details, see [README.md](../README.md) and [docs/CHAT.md](CHAT.md).

## 1. Pick how to run it

| Option | Best for | Accounts | Data lives in |
|---|---|---|---|
| **Desktop app** (Windows `.exe`, Linux AppImage) | One streamer on their own PC | none (no login) | `%APPDATA%\Off-Brand Stream Tools\data` / `~/.config/Off-Brand Stream Tools/data` (installs from before the rename keep `...\Stream Alerts\data`) |
| **Local scripts** (`start-local.bat` / `start-local.sh`) | Same, without installing the app; fallback if the app will not start | none | `%APPDATA%\off-brand-stream-tools` / `~/.local/share/off-brand-stream-tools` (an existing `stream-alerts` folder is kept in use) |
| **Cloud** (Docker / Railway / VPS) | Several streamers, webhooks (Stripe, PayPal, Kick) that need a public URL | sign-up + login | `DATA_DIR` (a volume, e.g. `/data`) |

Local mode (the desktop app and the scripts) only listens on `127.0.0.1`. Stripe, PayPal and Kick webhooks cannot reach it
directly. For those, use cloud mode, or point local mode at a cloud deployment as a relay (`KICK_RELAY_URL`, docs/CHAT.md).

### Desktop app

Builds come from GitHub Actions (`.github/workflows/desktop.yml`). A version tag (`v*`) builds the Windows installer and the
Linux AppImage on `windows-latest` / `ubuntu-latest` and attaches them to a GitHub **pre-release**. Pull requests and manual
runs build the same files as workflow artifacts.

- **Windows:** run `Off-Brand-Stream-Tools-Setup-<version>.exe`. The installer is **not code-signed**, so Windows SmartScreen shows
  "Windows protected your PC". Click **More info** -> **Run anyway**. Some antivirus tools also flag unsigned installers.
- **Linux:** `chmod +x Off-Brand-Stream-Tools-<version>-x86_64.AppImage && ./Off-Brand-Stream-Tools-<version>-x86_64.AppImage`. AppImages
  need FUSE 2 (`sudo apt install libfuse2`, called `libfuse2t64` on Ubuntu 24.04+). Without FUSE, run it with
  `--appimage-extract-and-run`.
- The app runs the same local-mode server as `npm run start:local` and shows the dashboard in its own window. Closing the
  window keeps it running in the **tray** (alerts keep working). Quit from the tray menu. The tray menu also has: open in
  browser, open data folder, open log file, and (Windows) start with Windows.
- **Port:** fixed at 3000 so OBS overlay URLs stay valid. If something else already uses 3000, the app takes the next free
  port and says so. Set a fixed port in `<app data>/desktop.json` with `{"port": 3100}`.
- **Secret:** the app's `APP_SECRET` (it encrypts your stored API keys) is kept in the OS keychain via Electron
  `safeStorage` (Windows DPAPI; Linux GNOME Keyring/KWallet). On Linux without a keychain service, it falls back to a
  0600 file in the data folder. The tray shows which one is in use.
- Logs: `<app data>/logs/main.log`.

### Local scripts (no installer)

Needs Node.js. **Node 22 LTS or newer is recommended.** On Node 20, the SQLite module has no prebuilt binary and is
compiled during install, which needs Python, make and a C++ compiler (Windows: Visual Studio C++ Build Tools).

- Windows: double-click `start-local.bat`.
- Linux/macOS: `./start-local.sh`.

The script installs the runtime dependencies on first run, starts the server and opens `http://127.0.0.1:3000/` in your
browser. To use another port, run `PORT=3001 ./start-local.sh` or `set PORT=3001` before `start-local.bat`.

### Cloud: Docker

```bash
docker build -t off-brand-stream-tools .
docker run -d --name off-brand-stream-tools -p 3000:3000 -v off-brand-stream-tools-data:/data \
  -e APP_SECRET="$(node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))")" \
  -e PUBLIC_URL=https://alerts.example.com off-brand-stream-tools
```

The image uses Node 20 (bookworm-slim) and runs as the unprivileged `node` user under `tini`. It stores data in the
`/data` volume and checks health at `/health`. It includes eSpeak NG for free server-side TTS. Put HTTPS in front of it
(Caddy, nginx, or the platform's edge). Keep your `APP_SECRET` somewhere safe: if you lose it, the stored API keys
cannot be read.

### Cloud: Railway

`.railway/railway.ts` (Railway IaC) builds the Dockerfile, uses `/health` as the health check, and runs exactly **1 replica** (the app is
single-process: in-memory hub, rate limits and queue). Deployed and verified on Railway. Steps:

1. New project -> deploy from this GitHub repo (branch `master`). The Railway GitHub app needs access to the repo (GitHub ->
   Settings -> Applications -> Railway -> Configure -> Repository access); without it, deploy with `railway up`.
2. Add a **Volume** mounted at `/data` (otherwise the database is lost on every redeploy).
3. Variables: `APP_SECRET` (48+ random chars), `PUBLIC_URL=https://<your-domain>`. Optional: `SIGNUP_ENABLED=false` after
   your testers have signed up, `MAX_USERS`, Kick/PayPal/Stripe variables (see `.env.example`).
4. `TRUST_PROXY=x-real-ip`: Railway's edge overwrites `X-Real-IP` with the client address on every request (its
   `X-Forwarded-For` may carry extra hops, so `TRUST_PROXY=1` is wrong there). Without it, per-IP rate limits see the proxy.

## 2. First run checklist

The dashboard shows a **Get started** checklist. Steps tick themselves off as you complete them:

1. **Add the overlays to OBS.** Copy the overlay URL from the dashboard and add it in OBS as a Browser source (1280x400).
   Add the chat overlay from Chat & TTS too if you want it. Tick "Control audio via OBS" on the source if TTS should be
   part of your stream audio.
2. **Send a test alert** from the dashboard and watch it appear in OBS.
3. Optional sources (Settings -> Connected accounts): **Connect Kick**, add your **Rumble Live Stream API** URL, set up **Stripe or PayPal** tips, and add
   a **GIPHY** key for GIFs on the tip page.
4. Then set up the tip page (Settings -> Profile), alert rules (Settings -> Alerts), and chat TTS (Chat & TTS).

Overlay URLs carry a secret token. Do not show them on stream. Regenerate the token in Settings if one leaks.

## 3. Backups and restore

```bash
npm run backup                         # DATA_DIR/backups/stream-alerts-<UTC time>.db, keeps the newest 14
npm run backup -- --keep 30 --media    # keep 30 and also copy uploaded sounds/images (DATA_DIR/media)
npm run backup -- --out /mnt/backup/sa.db
```

It is safe while the app is running: it uses SQLite's online backup and checks the copy's integrity. In Docker:
`docker exec off-brand-stream-tools node scripts/backup.js`. **Restore:** stop the app, copy the `.db` file back to `DB_PATH`
(default `DATA_DIR/stream-alerts.db`), delete any leftover `-wal`/`-shm` files next to it, then start the app. Stored
API keys stay encrypted in the backup and need the **same** `APP_SECRET`. Keep that secret separately, never next to
the backup.

## 4. What changed for existing users

- **v0.1.4: Monitor by username, Sign in with Kick, tip page pop.** Watch Kick (public chat, live, viewers) and Rumble (live, viewers) by channel username, merged with full logins in one card per platform; Sign in / sign up with Kick (OAuth PKCE, no email merging, set a password later); tip page auto-picks the live player (Kick/Rumble) or shows an offline card, bigger hero; setup checklist and overlay URLs moved to Settings > Overlays & setup, dashboard shows only live content.
- **v0.1.3: Alerts tab + new look.** All alert-overlay settings moved to their own **Alerts** tab (`/alerts`): overlay URL
  (copy / regenerate), alert types with a **Test** button per type, the default card + TTS (was on Settings), the Kick
  follow/sub/gift/KICKs alert switches (were on Chat & TTS), GIPHY key and donor GIFs (were on Profile) and the custom
  alert rules. Nothing is lost: the stored values are the same, only the pages moved. The whole app has a new dark look
  with a sidebar (icons) on desktop and a **Menu** button on phones. When a server has no Kick app configured, Settings
  says "Kick isn't set up on this server yet" instead of offering a link that fails.
- **v0.1.2: new Dashboard + Settings -> Connected accounts.** The dashboard (landing page after login) is now a live
  command center: stats with a platform filter, combined live chat, events feed with **Replay**, TTS controls, viewers
  per platform and links; on phones it switches to tabs, and it can be installed as an app (PWA). Linking Rumble, Kick
  (incl. the relay token), X and AntiSlave moved from the Chat & TTS page to **Settings -> Connected accounts**; existing
  connections keep working. Kick follows are now always recorded in the events feed and stats, even while the follow
  overlay alert is off (they still do not appear on the overlay). Chat message counts and peak viewers are counted
  from this version on.
- **Renamed to Off-Brand Stream Tools** (v0.1.1; was Stream Alerts / stream-alerts). Nothing to do: the desktop app
  keeps using an existing `Stream Alerts` profile folder (data, keychain secret, `desktop.json` port, logs), the local
  scripts keep using an existing `stream-alerts` data folder, and the database file is still `stream-alerts.db`, so OBS
  overlay URLs and stored API keys keep working. Only new installs use the new folder names. The Windows installer keeps
  the same app id as before, so it should replace the old Stream Alerts install rather than add a second app (if both
  show up in Apps & features, uninstall the old one; your data is kept). Docker/Railway: keep the same volume and
  `APP_SECRET`.
- The old Rumble-only "chat TTS" setting was merged into the unified chat TTS (Chat & TTS page). A schema migration
  carries the setting over once (Rumble platform enabled, same mode), so chat is never read twice.
- **Kick:** reconnect Kick once (Settings -> Connected accounts -> Kick) to grant the new `channel:read` scope. Without it, the tip
  page cannot show your Kick subscriber count. Everything else keeps working.
- New per-user features: dashboard TTS controls (play/pause, skip, clear, rate 0.5x-2x, 0-30 s between messages), the
  **Links** menu (links from chat and tip messages; never opened automatically), follower/sub counts and an embedded
  live player on the tip page (both **off by default**, Settings -> Profile).

## 5. Known limitations (read before inviting testers)

- **Real PayPal, Stripe and Kick were not tested live.** Every PayPal, Stripe (Payment Link webhook and Checkout) and Kick
  (OAuth, webhooks, chat, follows/subs/KICKs, live status, subscriber count) path was tested only against local mocks
  that follow the documented APIs. Do one real low-value test per provider first (Stripe and PayPal sandbox/test mode,
  Kick with your own channel).
- **X is awaiting API approval.** X shows as "coming soon": no chat, no events, no counts. The X link and manual LIVE
  badge on the tip page work.
- **AntiSlave has no API.** It is a link with a manual LIVE badge only: no chat, tips, events, live detection or counts.
- **TTS audio has not been heard in OBS.** Every TTS path (browser speechSynthesis, eSpeak NG, Piper, Google) was checked
  only by logs, voice counts and generated audio files in headless browsers and tests. Nobody has listened to it inside
  OBS yet. OBS's embedded browser may have no speech voices. If tips appear but are silent, set the chat TTS engine to a
  server engine (eSpeak NG is in the Docker image) or turn on "Use server audio automatically when the overlay has no speech voices" (Chat & TTS), and tick "Control audio via OBS" on
  the Browser Source.
- **Follower/sub counts:** Rumble provides followers and subscribers (Live Stream API). Kick's public API documents
  only the active subscriber count, so Kick followers are not shown. X and AntiSlave show nothing. A platform without
  a number shows no count at all. Counts refresh at most every 10 minutes.
- **Embedded player:** the Kick player is Kick's official `player.kick.com/<channel>`. Kick shows "This embed seems to be
  misconfigured" for a channel name that does not exist (as in the smoke-test screenshot, which uses a made-up channel).
  For Rumble, paste the embed URL or embed code from the video/livestream's *Embed* option. A Rumble channel page URL
  cannot be embedded, and the embed URL changes per stream. Only `player.kick.com` and `rumble.com` may be framed
  (CSP `frame-src`), and the iframe is sandboxed.
- **Desktop builds are unsigned.** Expect SmartScreen/antivirus warnings on Windows. There is no auto-update (download
  the new release by hand). A macOS arm64 zip is configured and stays off pull-request CI; run the desktop workflow by
  hand with `build_macos` to compile it. It is unsigned, so Screen Recording permission will not stick for other people
  until the app is notarized. Intel macOS is configured and not compiled by that job. The Linux build needs FUSE 2.
  The Windows installer is compiled by CI and has not been run by us. The desktop broadcaster (one encode, local relay
  fan-out) is [BROADCASTER.md](BROADCASTER.md). Linux X11 and a generated test picture were encoded here. Wayland portal
  capture, Windows capture, and macOS capture were not.
- **Single instance only:** do not scale the cloud app beyond 1 replica. Offline-queued alerts are lost on restart
  (history stays).
- No password-reset email or account deletion UI yet (the owner CLI `npm run reset-password -- <username-or-email>` exists).
- Rumble follows/subs as alerts, Stripe/PayPal refunds and disputes, and sending chat messages to Kick are not
  implemented.

## 6. Security notes for operators

Covered by tests (`test/security.test.js` walks every route): authentication on every non-public route, CSRF on every
state-changing POST (token plus Origin/`Sec-Fetch-Site` check), per-user isolation, upload type sniffing with random
server-side file names (no user-controlled paths, path traversal rejected), escaping of all user content, a strict CSP
(no inline scripts or styles; `frame-src` only on the tip page, for the two player hosts), and rate limits on login,
sign-up, checkout, webhooks and tip pages. The cloud app stores third-party keys AES-256-GCM-encrypted with `APP_SECRET`,
never sends them to the browser, and redacts the Rumble key from logs and status.

Report problems with steps to reproduce, your mode (desktop/local/cloud), OS, browser/OBS version, and the relevant
log lines (desktop: tray -> Open log file).
