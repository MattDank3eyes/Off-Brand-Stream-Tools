# Off-Brand Stream Tools

## Download the Linux broadcaster test

**Alpha. Not a stable release.** This pre-release is a Linux **x86_64** AppImage only. It does not include a Windows or macOS installer.

Confirm `uname -m` prints `x86_64` before you download. Another architecture will not run this file.

[Broadcaster alpha 0.2.32 for Linux x86_64](https://github.com/MattDank3eyes/Off-Brand-Stream-Tools-Releases/releases/tag/broadcaster-alpha-0.2.32)

The file is `Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage`.

SHA256: `2a9af80ba7de46b369b036194e04f82ccae27a998fa4b49b1d820d3da05403f5`

Size: 154531671 bytes. `SHA256SUMS` and `latest-linux.yml` (version `0.2.32`) are on that same release page. Tag `broadcaster-alpha-0.2.32` is commit `72ae94a1fa3da1508f807e0e7ce5e604d8197982`. Alphas that published an AppImage before this one are still there and were not replaced. Tags 0.2.6, 0.2.9, 0.2.17, and 0.2.29 did not publish an AppImage. Tags 0.2.18 through 0.2.31 were not moved.

The first window is **Log in** on https://offbrandstreamertools.stream. Use the existing website account. There is no address bar. After a real sign-in, Broadcast opens on this computer. Broadcast is above Dashboard. Twitch, X, and YouTube lines that say they are not set up are this computer's own server. They are not the website login, and website connections are not copied into the app.

**Screen and Window** are scenes next to Gameplay and Camera. On X11 they use `x11grab`, and a window is opened by its X id. On Wayland they use the desktop portal through Electron's PipeWire capturer, at 1280x720 and 15 fps, then the same single H.264 encode. X11 grab on a Wayland session only sees XWayland clients. A face camera can be overlaid on a screen or window. A USB capture card is not blocked by Wayland. This machine grabbed one X11 frame. It did not open a Wayland portal, a MiraBox, or a C920.

The Gameplay scene lists picture nodes and skips metadata nodes. A MiraBox is labeled a capture card. A C920 is labeled a camera. Cameras and capture cards open only at 720p or 1080p, 30 or 60 fps, MJPEG. The app picks 1080p60, then 1080p30, then 720p60, then 720p30. 640x480 and 640x360 are not used. The mode menu is the override, and the source badge shows the resolution and fps. The preview copies the camera JPEG into the window so Chromium decodes it at the source rate. Empty MJPEG packets are ignored. The FPS shown while live is the rate ffmpeg decoded, which can be lower than the mode you asked for. Choosing a capture mode opens the preview; if that fails, the window and `main.log` show the ffmpeg command, stderr, and exit code. `ffmpeg -list_formats` exiting after it prints formats is normal. MiraBox audio is paired when a Pulse source name contains MiraBox or MACROSILICON, and the list says MiraBox audio, Blue Snowball mic, fifine SC3 mic, or C920 mic. A raw ALSA device that Pulse already has is hidden. The built-in microphone is not selected for you. Audio is resampled to 48 kHz. **Copy diagnostics** puts a device report on the clipboard. It does not include a stream URL or a stream key. This build machine had no MiraBox, no `/dev/video` node, and no NVIDIA GPU. A fixture stream of empty JPEG packets still produced a JPEG. Matt's card and nvdec were not opened here.

Capture-card audio and a microphone are separate choices, with their own volume and mute. The meters move only when the encode writes a real RMS sample. Master mute removes audio from the encode. Nothing is played back on this PC.

**Cut out the face camera** is off until you turn it on, and it requires a camera that is not the capture card. The mask is the Apache-2.0 MediaPipe selfie model at 256x144, then scaled up for a 480x270 overlay. The capture card is not segmented. A synthetic oval scored as more foreground than the background around it, in about a third of a second on this CPU. Hair, fingers, motion, a real person, and Matt's GPU were not measured. This is not a claim of NVIDIA Broadcast quality.

On CachyOS the app does not install anything. You need `ffmpeg` already on `PATH` (Arch package name `ffmpeg`). Running the AppImage needs FUSE 2 (Arch package name `fuse2`). If FUSE is missing:

```bash
chmod +x Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage
./Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage --appimage-extract-and-run
```

Otherwise:

```bash
chmod +x Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage
./Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage
```

If an older alpha is already open, quit it from the tray before this file will start. The account menu has **Log in with Off-Brand account** next to the local-mode badge. It opens the website login in the system browser. Signed in, the menu shows that account name, a Linked badge, and Log out. Inside this AppImage the log line is `alpha 0.2.32 (package 0.2.32)`. Each output has its own toggle and Start/Stop button. Add custom output adds named RTMP and RTMPS destinations, more than three, with the stream key stored in the OS keychain. They share the one encode unless a bitrate cap is below the main bitrate, which starts a second encode for that output. Stopping one while live leaves the encode and the other outputs running. Studio Mode keeps a Preview scene and a Program scene until you press Transition. The microphone filters are RNNoise, a noise gate, a compressor, and monitor. Game hook is an OpenGL preload, with the window portal and a screen crop behind it. Preview scaling uses CUDA or VAAPI when that encoder is active. The encode is CBR with a 2 second keyframe (3 seconds on the X preset), 2 B-frames, high profile, and AAC at 48 kHz and 160 kbps. NVENC uses p5 or p6. x264 veryfast is the fallback. A dropped RTMP output reconnects without stopping capture. Start Recording writes an MKV of that same encode. Broadcast is a single window: the preview is on top, and Scenes, Sources, the audio mixer, transitions, and controls are the row under it. Choose window opens the desktop picker and can be cancelled. Game capture is the full screen, cropped to the window. A webcam is not opened as the capture card. The camera and capture-card preview stays open as one process and paints continuously. Clicking a scene changes that scene. Screen and Window are listed only from Choose. Capture cards and cameras are listed by product name, remembered by USB id, and hot-plugged. The first launch asks for the card, the camera, and the mic. Startup writes a KDE menu entry whose TryExec is `~/.local/bin/Off-Brand-Stream-Tools.AppImage`. Dashboard, Chat, and Settings are sidebar pages in the same window as Broadcast. Switching them does not stop a preview or a live send. Browser sources and one-click Off-Brand overlays stay transparent and paint into the preview and the encode. A test tone from an overlay page reaches the mixer. Selected scene elements show a red box and can be moved, resized, and cropped. Turn on Software H.264 if NVENC does not open. On Broadcast, Gameplay is the capture card, Camera is a camera such as the C920, and Screen and Window are desktop sources. A face camera can be overlaid on Gameplay, Screen, or Window. MJPEG from a capture card or camera is decoded in software. The MiraBox opens as BGR3 through libv4l2. The C920 opens as MJPEG. The preview is a 960x540 canvas. The status FPS is the decoded rate. Pick the Blue Snowball or the fifine as the microphone. Open Stream settings, paste one Rumble Studio RTMP URL and stream key, then press Go Live. That is one upload from this PC. Turn on **Cut out the face camera** only for a separate camera such as the C920.

**Replacing 0.2.31.** Download 0.2.32 and run it. Quit OBS first if it has the MiraBox open. To check the preview pixels:

```bash
./Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage --self-test-preview /dev/video6
./Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage --self-test-preview /dev/video4
./Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage --self-test-overlays
```

To check devices without a window:

```bash
./Off-Brand-Stream-Tools-broadcaster-alpha-0.2.32-linux-x86_64.AppImage --self-test
```

That prints JSON and writes the same JSON to `main.log`, then exits. `steadyFps` is decoded frames after the first second, and `cpuPercent` is the ffmpeg process. A camera or card with no 720p30 MJPEG mode fails the test. A peak of 0 dB is `clipping/too loud`. A reading near -91 dB is `no sound detected`, with a hint to play something on the console. An installed 0.2.13 can also offer this file from the public releases repo. Quit any older alpha that is still in the tray first. Settings stay in `~/.config/Off-Brand Stream Tools`, or in `~/.config/Stream Alerts` if that older data folder already exists. Do not delete either folder. `OffBrandStreamTools` is not a settings folder.

**Updates.** The app checks `MattDank3eyes/Off-Brand-Stream-Tools-Releases` on launch and about every four hours, and only when a send is not live. It allows prereleases. The public copy of 0.2.32 is a prerelease and is the newest entry in that repo's release feed, with `latest-linux.yml` version `0.2.32`. An installed 0.2.8 or 0.2.13 compares that version and can download it. The app shows **Update ready — restart**. That button, or quitting while idle, replaces the AppImage. A live send is not restarted. The download is checked with the sha512 in `latest-linux.yml`. No GitHub token is in the app. Windows NSIS and macOS would use the same updater with `latest.yml` and `latest-mac.yml`. Those installers are not in this release and were not tested.

(Formerly **stream-alerts**. Repo: https://github.com/MattDank3eyes/Off-Brand-Stream-Tools; the old GitHub URL redirects here.)

Tip alerts + text-to-speech (TTS) overlay for small streamers on Rumble / Kick / X, shown in an OBS browser source.
One codebase, two modes:

- **Cloud mode** (default): multi-user web app. Open sign-up, login with username **or** email, each user gets their own
  overlay URL, settings, Rumble connection and Stripe webhook. Meant to run on a server behind HTTPS.
- **Local mode** (`APP_MODE=local` / `npm run start:local`, the launch scripts, or the **desktop app** for Windows and
  Linux): one user, no login screen, bound to `127.0.0.1`, data in your user profile.

Node >= 20. Two runtime dependencies: [`ws`](https://github.com/websockets/ws) (WebSockets) and
[`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) (SQLite). Everything else (scrypt, AES-GCM, HMAC, HTTP,
cookies, CSRF, rate limiting, templating) uses Node built-ins.

**Status: early access.** Tips via Stripe (Payment Link or Checkout), PayPal (Orders v2 + verified webhooks) and Rumble
rants all work. Kick works: chat, follows, subs, gift subs, KICKs, live status and viewer count. There is unified chat
and chat TTS with dashboard controls, custom alert rules with tiers, and a public profile/tip page with an optional
live player and follower/sub counts. You also get a Links menu, statistics, and a desktop app. X is waiting for API
approval. Read [docs/EARLY_ACCESS.md](docs/EARLY_ACCESS.md) before inviting testers. It lists the
[known limitations](docs/EARLY_ACCESS.md#5-known-limitations-read-before-inviting-testers).

## Early access quickstart

**On your own PC (one streamer):**

- **Desktop app:** download `Off-Brand-Stream-Tools-Setup-<version>.exe` (Windows) or
  `Off-Brand-Stream-Tools-<version>-x86_64.AppImage` (Linux) from the GitHub Releases page. CI
  (`.github/workflows/desktop.yml`) builds them on a version tag (`v*`). The builds are unsigned: on Windows click
  *More info -> Run anyway* at the SmartScreen prompt, and on Linux `chmod +x` the file (needs `libfuse2`). The
  dashboard opens in the app. Closing the window keeps it running in the tray. The tray also opens the
  desktop broadcaster (one encode, one local relay uplink). See [docs/BROADCASTER.md](docs/BROADCASTER.md).
- **Without installing:** install Node.js (22 LTS recommended; Node 20 compiles SQLite and needs build tools), then
  double-click `start-local.bat` (Windows) or run `./start-local.sh` (Linux/macOS). The script opens
  http://127.0.0.1:3000/.
- In both cases, follow the dashboard's **Get started** checklist: add the overlay URL to OBS as a Browser source, then
  send a test alert.

**In the cloud (several streamers, public webhooks):**

```bash
docker build -t off-brand-stream-tools .
docker run -d -p 3000:3000 -v off-brand-stream-tools-data:/data -e APP_SECRET=<48+ random chars> \
  -e PUBLIC_URL=https://alerts.example.com off-brand-stream-tools   # put HTTPS in front; health check: /health
# upgrading from stream-alerts? keep mounting your existing volume (e.g. stream-alerts-data); the DB file name is unchanged
```

Railway: `.railway/railway.ts` (Railway IaC) builds the Dockerfile with a `/health` check and 1 replica. Add a Volume at `/data` and set
`APP_SECRET`, `PUBLIC_URL` and `TRUST_PROXY=x-real-ip`. Back up with `npm run backup` (`docker exec <container> node scripts/backup.js`). Full
steps, restore and limitations: [docs/EARLY_ACCESS.md](docs/EARLY_ACCESS.md).

## Quick start

```bash
npm install
npm test                      # accounts, CSRF, security sweep, isolation, Stripe/PayPal/Kick/Rumble (mocked), chat, TTS, links, tip page, alerts, desktop helpers, broadcaster relay
npm run smoke                 # headless Chrome end-to-end run, screenshots in /workspace/screens (needs Chrome)

# Cloud mode (multi-user) on your machine
APP_SECRET=$(node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))") npm start
#   -> http://127.0.0.1:3000  (sign up, then Dashboard / Settings)

# Local mode (single user, no login)
npm run start:local           # -> http://127.0.0.1:3000/ ; APP_SECRET is generated into the data dir
```

Put settings in `.env` (copy `.env.example`; git-ignored) or real environment variables (they win over `.env`).

## Using it

1. **Sign up** (cloud) or just open the app (local).
2. **Dashboard** (the landing page after login, `/dashboard`): your live command center. Stats across the top (tips,
   viewers now + peak, chat messages, follows, subs, KICKs, rants) for Today / This week / This month / All time with a
   platform filter (All / Rumble / Kick / X / AntiSlave / Stripe / PayPal) and a per-platform breakdown; below it the
   combined live chat (all platforms, platform badges), the events feed (tips, rants, follows, subs, KICKs; **Replay**
   re-shows one on the overlay without storing or counting it again) with the chat TTS controls, live viewers per
   platform, the newest caught links, connection status, and the **OBS browser source URL** (`/overlay/<token>`; in OBS:
   Sources -> `+` -> **Browser**, width 1280, height 400) with **Send test tip**. Desktop: multi-column grid; phones:
   one panel at a time behind a Stats / Chat / Events / More tab bar. It can be installed as an app (PWA, see below).
   **Navigation:** a sidebar with icons on desktop (Live: Dashboard, Alerts, Chat, Links, Stats; Setup: Chat & TTS,
   Media, Profile, Settings). Under 768 px wide it collapses into a top bar showing the current page and a **Menu**
   button (a dropdown; `aria-expanded`, Escape closes it, keyboard friendly; without JavaScript the links are listed).
3. **Alerts** (`/alerts`, its own top-level tab; the old `/settings/alerts` address still works): everything about the
   alert overlay in one place.
   - **Alert overlay URL** with a Copy button, *Open in a new tab*, connected-overlay count and *Regenerate URL* (the old
     URL stops working and connected overlays are disconnected).
   - **Alert types**: tips (Stripe, PayPal, test) and Rumble rants always alert; Kick follows, subs, gifted subs and
     KICKs can be switched on/off (switched-off events are still recorded for the Dashboard). Each type has a **Test**
     button that sends a sample event to your connected overlays only (not stored, not counted).
   - **Default alert card & voice**: read alerts aloud (TTS) on/off, hold time, max message length, voice.
   - **Custom alerts**: per-type rules with your own image/video/GIF, sound, TTS, voice, duration, colours and font.
     See [Custom alerts](#custom-alerts-alerts-tab).
   - **GIFs (GIPHY)**: your own GIPHY key, content rating, and whether donors may attach a GIF.
4. **Settings**:
   - **Connected accounts** (`/settings#accounts`): link every platform in one place. **Rumble**: paste your Live Stream
     API URL (stored encrypted; only a masked hint `...?key=••••abcd` is shown back). **Kick**: Connect / Disconnect
     (OAuth) and, on a cloud server, the relay token for a local install. **X**: awaiting API approval. **AntiSlave**: no
     public API (link + manual LIVE badge are set on the Profile page).
   - **Stripe**: your personal webhook URL (`/webhook/stripe/<token>`) and a field for its signing secret (`whsec_...`),
     stored encrypted, shown back as `whsec_••••abcd`.
   - **Profile** (`/settings/profile`): public tip page, banner/avatar, bio, accent colour, platform and social links,
     tip box options, supporter lists, PayPal and Stripe Checkout credentials. See [Tip page](#tip-page-tipusername).
   - If the server has no Kick app (`KICK_CLIENT_ID` / `KICK_CLIENT_SECRET` unset), the Kick card says **"Kick isn't set up
     on this server yet"** with a disabled Connect button and the steps for the server admin, instead of a link that fails.
   - **Media** (`/settings/media`): your uploaded images, videos and sounds. See [Uploads and media library](#uploads-and-media-library).
5. **Stats** (`/stats`): tip totals, top donors and a chart, with the same platform filter (`?platform=kick`).
   - Account (cloud only): change password (logs out your other sessions).

**Install as an app (PWA):** open the dashboard in Chrome/Edge/Android and choose *Install app* (iOS Safari: Share ->
*Add to Home Screen*). The manifest (`/manifest.webmanifest`) opens `/dashboard` in a standalone window. The service
worker (`/sw.js`) caches only the static shell (`/static/*` and an offline page); pages, `/api/*`, login, webhooks,
overlays and media are never cached. Service workers need HTTPS (or `http://127.0.0.1` / `localhost`).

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
| `DATA_DIR` | cloud: `./data`; local: `%APPDATA%\off-brand-stream-tools` (Windows), `~/Library/Application Support/off-brand-stream-tools` (macOS), `$XDG_DATA_HOME/off-brand-stream-tools` or `~/.local/share/off-brand-stream-tools` (Linux). A `stream-alerts` folder from before the rename is used instead if it exists. | Holds `stream-alerts.db` (SQLite, WAL mode; file name kept from before the rename). On a PaaS, point it at a mounted volume. |
| `DB_PATH` | `DATA_DIR/stream-alerts.db` | Full override of the DB file. |
| `PUBLIC_URL` | - | e.g. `https://alerts.example.com`. Used to build overlay/webhook links; if it is `https://`, cookies are `Secure` and HSTS is sent. Recommended in cloud deployments. |
| `TRUST_PROXY` | `0` | `1` only behind a reverse proxy you control: client IP = rightmost `X-Forwarded-For`, HTTPS from `X-Forwarded-Proto`, host from `X-Forwarded-Host`. `x-real-ip` (Railway): client IP from `X-Real-IP`, which Railway's edge overwrites on every request (its `X-Forwarded-For` can carry extra hops); proto/host as with `1`. Local mode forces off. |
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
| `STRIPE_CONNECT_CLIENT_ID` | - | Stripe Connect platform `ca_...` id (Settings -> Connect -> Onboarding options -> OAuth). With the next two it turns on **Connect with Stripe**; without them the button shows "coming soon". |
| `STRIPE_PLATFORM_SECRET_KEY` | - | Platform account secret key (`sk_live_...`/`sk_test_...`, same mode as the client id). Used only for OAuth token/deauthorize and for Checkout Sessions created *on* connected accounts (`Stripe-Account` header). |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | - | Signing secret of the platform's Connect webhook (`/webhook/stripe-connect`, event `checkout.session.completed`, "Connected accounts"). |
| `STRIPE_APP_FEE_PERCENT` | `0` | Optional platform fee on Connect tips (0-50). 0 = no `application_fee_amount`: the whole tip goes to the streamer (minus Stripe's own fees). |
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
(keep a copy somewhere safe) and back up `DATA_DIR` (database **and** the `media/` folder with uploads).

**VPS + Caddy (reverse proxy with automatic HTTPS):**

```
# /etc/caddy/Caddyfile
alerts.example.com {
    reverse_proxy 127.0.0.1:3000
}
```
App env: `HOST=127.0.0.1 PORT=3000 PUBLIC_URL=https://alerts.example.com TRUST_PROXY=1 APP_SECRET=... DATA_DIR=/var/lib/off-brand-stream-tools` (keep your existing directory if you already have one).
Run `npm ci --omit=dev && npm start` under systemd (or similar) as an unprivileged user. Keep the Node port closed to the
internet so only Caddy can set `X-Forwarded-*` headers. WebSockets pass through Caddy's `reverse_proxy` without extra config.

**Docker / Railway:** the `Dockerfile` (Node 20 bookworm-slim; better-sqlite3 is compiled in a build stage; eSpeak NG;
`tini`; `HEALTHCHECK` on `/health`; `DATA_DIR=/data`; no `VOLUME` instruction because Railway rejects it, so mount one with
`-v <name>:/data`) and `.railway/railway.ts` (Railway IaC) (Dockerfile builder, health check `/health`, 1 replica, restart on failure) are
included. The app runs as the non-root user `node`: `scripts/docker-entrypoint.sh` starts as root only to hand the
(root-owned) volume to `node`, then drops privileges with `setpriv`. Deployed and verified on Railway (Oct 2026): Railway
injects `PORT`, so the app listens on `0.0.0.0:$PORT`. Attach a volume at `/data`, then set `APP_SECRET`,
`PUBLIC_URL=https://<your domain>` (which makes cookies `Secure`) and `TRUST_PROXY=x-real-ip` (Railway's edge overwrites
`X-Real-IP` with the client address; `X-Forwarded-For` may carry extra hops, so don't use `TRUST_PROXY=1` there).

**Fly.io** works the same way in principle (Fly volume -> `DATA_DIR`, secrets -> `APP_SECRET`); no config is provided and it
was not tried.

Notes: one process only (rate limits, offline alert queue and WebSocket hub are in memory; SQLite is a single file), so do
not scale to several instances. `better-sqlite3` is **12.11.1**: the desktop app needs its Electron 42 prebuilds. 12.11.1
ships prebuilt binaries for Node 22+ (ABI 127/137/141) but **not for Node 20**, so on Node 20 `npm install` compiles it
(needs Python, `make` and a C++ compiler; the Dockerfile's build stage has them). Checked against the GitHub release
assets on 2026-10-07. Node 22 LTS avoids the compile step.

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
  therefore lock an account for 15 min: accepted trade-off), sign-up 10 / hour per IP, test tips and previews 20 / min per
  user, settings 60 / min per user, webhooks 300 / min per user, invalid overlay/webhook tokens 30 / min per IP, tip page
  views 120 / min per IP, tip checkouts 10 / 10 min per IP and 120 / hour per streamer, uploads 30 / 10 min per user.
- **Secrets at rest:** Rumble URL, Stripe signing secret, Stripe secret key and PayPal client secret are encrypted with AES-256-GCM (key from `APP_SECRET` via HKDF;
  random IV; the user id + provider are authenticated data, so a ciphertext copied to another user's row fails). Never sent
  back in full (last 4 characters only), never logged (Rumble errors are redacted; tests scan logs, pages and API responses).
  Anyone with both the DB and `APP_SECRET` can decrypt them.
- **Tokens in URLs:** overlay/webhook URLs are bearer secrets. `Referrer-Policy: no-referrer`, request paths are never logged,
  regenerating invalidates the old URL immediately.
- **SSRF:** user-supplied Rumble URLs must be `https://` on `rumble.com` (or subdomain, or `RUMBLE_ALLOWED_HOSTS`), no
  credentials, no odd ports, and redirects are not followed.
- **Headers:** strict CSP (no inline scripts/styles), `X-Frame-Options: DENY`, `nosniff`, HSTS over HTTPS. The CSP is
  widened per page only where needed: GIPHY media/API on the tip page, the overlay and the alerts editor, and `form-action`
  PayPal/Stripe on the tip page. Rule colours are set from script via CSSOM, which CSP allows. Nothing else is inline.
- **Public tip page:** shows only what you opt into. Donor input is length-capped, stripped of control characters and
  escaped. The amount shown in the alert always comes from PayPal's capture or Stripe's session, never from the form.
- **Uploads:** magic-byte type detection, size/type/duration limits, per-user quota, no SVG/MOV/MKV, per-user directories
  with paths built only from the numeric user id + a server-generated id (no user-controlled paths), sandboxed CSP on
  `/media/*`.
- **PayPal:** webhook verified by PayPal's verify API with the user's own credentials; de-duplicated by event id and
  capture id; matched only to the user's own pending tips.
- **Stripe:** each user's events are verified with that user's own secret (HMAC-SHA256 over the raw body, 5-minute tolerance,
  timing-safe), de-duplicated per user in SQLite by event id and Checkout Session id.

## Stripe for streamers (Settings > Payments)

Every streamer is paid into **their own** Stripe account. The Stripe card in Settings > Payments (owner-only; team members
never see it) offers, top to bottom:

1. **Connect with Stripe** (recommended, when the server has the `STRIPE_CONNECT_*` variables): Stripe Connect with
   **Standard accounts via OAuth**. The button posts to `/settings/stripe/connect`, which redirects to
   `connect.stripe.com/oauth/authorize?response_type=code&scope=read_write&client_id=...&state=...&redirect_uri=<PUBLIC_URL>/auth/stripe/callback`.
   The `state` is single-use, expires after 10 minutes and is bound to the user and login session. The callback exchanges
   the code at `connect.stripe.com/oauth/token` with the platform key and stores only the connected `acct_...` id (the
   returned access/refresh tokens are discarded). Tips become **direct charges**: the Checkout Session is created with
   the platform key plus `Stripe-Account: acct_...`, so the payment, payout and Stripe fees belong to the streamer's
   account; no application fee unless `STRIPE_APP_FEE_PERCENT` > 0. Paid sessions arrive at the one platform endpoint
   `POST /webhook/stripe-connect` (verified with `STRIPE_CONNECT_WEBHOOK_SECRET`) and are routed by `event.account` to
   that streamer only. **Disconnect** calls `oauth/deauthorize`; an `account.application.deauthorized` event (the
   streamer revoked access in Stripe) also removes the link.
2. **Advanced: use your own keys** (always available, the only option while Connect is not configured):
   1. *Secret key*: [dashboard.stripe.com/apikeys](https://dashboard.stripe.com/apikeys), ideally a restricted key with
      only **Checkout Sessions: Write**. **Test Stripe connection** does `GET /v1/checkout/sessions?limit=1` with it.
   2. *Webhook URL*: [dashboard.stripe.com/webhooks](https://dashboard.stripe.com/webhooks) -> add the personal
      `/webhook/stripe/<token>` URL with event `checkout.session.completed` (both have Copy buttons).
   3. *Signing secret*: paste the endpoint's `whsec_...`.
   - Optional: a Payment Link (see below), which works without a key.

If both are set, Connect is used for new tips. Both webhooks share the per-user de-duplication (pending-tip status
transition + processed event/session ids), so the same payment delivered to both endpoints raises one alert.
Keys/secrets are encrypted per user (AES-256-GCM, context `u<id>:<provider>`), shown only as hints (`sk_live_...1234`),
and never logged: Stripe API failures are logged as `status type code` only. Donors see a generic error; the streamer
looking at their own tip page also sees Stripe's reason and a pointer to "Test Stripe connection".
There is no server-wide fallback key: a streamer without Connect or a key simply has no card button.

### One-time platform setup for "Connect with Stripe" (site owner)

1. Stripe Dashboard (platform account) -> **Settings -> Connect**: activate Connect (platform/marketplace profile).
2. **Settings -> Connect -> Onboarding options -> OAuth**: enable **OAuth for Standard accounts**, add the redirect URI
   `<PUBLIC_URL>/auth/stripe/callback`, copy the **client ID** (`ca_...`; test and live ids differ).
3. **Developers -> Webhooks -> Add destination**: events from **Connected accounts**, event `checkout.session.completed`
   (optionally `account.application.deauthorized`), URL `<PUBLIC_URL>/webhook/stripe-connect`; copy its signing secret.
4. Set `STRIPE_CONNECT_CLIENT_ID`, `STRIPE_PLATFORM_SECRET_KEY`, `STRIPE_CONNECT_WEBHOOK_SECRET` (all from the same
   mode, test or live) and redeploy. Stripe notes that OAuth is a legacy path for new platforms and that `read_write`
   OAuth cannot attach Standard accounts controlled by another platform.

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

## Tip page (`/tip/<username>`)

A public profile page in the style of a small X / Steam profile, with a tip box. It is **off by default**. Turn it on in
Settings -> **Profile** -> *Tip page*.

- **Header:** banner and avatar (your uploads), display name, `@username`, a short bio (max 300 chars), and an accent colour.
  The page uses a dark theme. The accent colour is served as `/tip/<u>/theme.css`, so the CSP still allows no inline styles.
- **Platforms:** Rumble, Kick, X and AntiSlave links (https only; Rumble must be on `rumble.com`, Kick on `kick.com`, X on
  `x.com` or `twitter.com`). Each link shows a LIVE/offline badge. The Rumble badge follows your Rumble poller and the
  Kick badge follows Kick's live-status events, both automatically. For X and AntiSlave you tick "I'm live" by hand.
- **Follower/sub counts** (optional, **off by default**): a master switch plus one switch per platform and metric.
  Rumble followers and subscribers come from the Live Stream API; Kick active subscribers come from the public API
  (`channel:read`). Kick documents no follower count, and X and AntiSlave have none. A platform without a number simply
  shows no count. Counts are cached and refreshed at most every 10 minutes, and keys and tokens never reach the page.
- **Live player** (optional, off by default): pick Kick (the official `player.kick.com/<channel>` player, from your Kick
  link) or Rumble (paste the embed URL or `<iframe>` code from Rumble's *Embed* option; only
  `https://rumble.com/embed/<id>/` is accepted). Show it only while that platform is live, or always. The iframe is
  sandboxed, and the page's CSP allows frames only from `player.kick.com` and `rumble.com`.
- **Socials:** up to 6 extra https links, each with a label.
- **Tip box:** amount presets (e.g. `3,5,10,25`), min/max amount, currency (USD/EUR/GBP/CAD/AUD), name, message, and an
  optional GIPHY picker. It shows a **PayPal** button if PayPal is configured and a **Stripe** button if a Stripe secret key is
  saved. A plain **Stripe Payment Link** is shown as a separate button. That path has no prefilled name or message, and the
  alert comes from the old custom-field webhook.
- **Recent supporters** and **top supporters** are both opt-in and **off by default**. They show names and amounts only.
  Messages appear only if you also enable "show messages". Test tips and "Anonymous" are excluded from top supporters.
- **Abuse limits:** checkout is limited to 10 per 10 min per IP and 120 per hour per streamer. Page views are limited to
  120/min per IP. Checkout needs a CSRF token (tied to an anonymous cookie), Origin/`Sec-Fetch-Site` checks and a honeypot
  field. Inputs are validated server-side: the amount within your min/max with at most 2 decimals, the name ≤ 40 chars, and
  the message ≤ `MAX_MESSAGE_LEN`. GIF ids must match `^(s:)?[A-Za-z0-9]{2,64}$`.
- **Design:** dark glass cards with an accent-coloured gradient edge, a banner (or animated colour mesh) behind the
  header, an avatar ring that pulses while live, platform chips with counts, and subtle reveal/hover animations
  (disabled under `prefers-reduced-motion`). **Mobile:** single column. At ≥ 880 px the supporter lists move to a
  sticky side column.

Flow: on submit, the server stores a **pending tip** (`tip_<random>`: donor, message, GIF id, amount). It then creates a
PayPal order or Stripe Checkout Session that carries the pending tip id, and redirects the donor there with 303. When the
payment is confirmed, the pending tip moves to `alerted` in one atomic SQLite update. That means the webhook and the
return/capture path can never both raise the alert. Pending tips are pruned after 4 days, or after 30 days once alerted.

## PayPal (Business account, REST)

Settings -> Profile -> **PayPal**: client id, secret (encrypted like other secrets and shown back masked), webhook id, and
mode (`sandbox` = `api-m.sandbox.paypal.com`, `live` = `api-m.paypal.com`).

1. In developer.paypal.com -> Apps & Credentials, create a REST app in the matching mode. Copy its client id and secret.
2. In that app, add a webhook. URL: `https://<host>/webhook/paypal/<webhook token>`. This uses the same token as your Stripe
   webhook URL; Settings shows both. Event: **Payment capture completed** (`PAYMENT.CAPTURE.COMPLETED`). Copy the **webhook
   id** into Settings.
3. Use a sandbox personal account to test. Then switch to live credentials.

What the server does:
- Gets an OAuth2 `client_credentials` token (cached until shortly before it expires). Creates an Orders v2 order (`intent:
  CAPTURE`) with `custom_id = <pending tip id>` and `payment_source.paypal.experience_context`: return/cancel URL,
  `user_action: PAY_NOW`, `NO_SHIPPING`, and your display name as brand. It then redirects to the `payer-action` link (or
  `approve`).
- On return (`/tip/<u>/paypal/return?tip=<id>`), it captures the **order id stored with the pending tip**, not anything from
  the query string. It sends a `PayPal-Request-Id` so retries are idempotent.
- `POST /webhook/paypal/<token>`: requires the `paypal-transmission-*`, `paypal-auth-algo` and `paypal-cert-url` headers.
  It verifies the event with `POST /v1/notifications/verify-webhook-signature` using *your* credentials and webhook id. The
  original raw body is spliced in byte-for-byte, because PayPal warns that re-serialising it can break verification. Only
  `verification_status: SUCCESS` is accepted. Events are de-duplicated by event id and capture id. A tip is matched by
  `resource.custom_id`. Unknown ids are ignored, so other sales on the same app don't raise alerts. The amount and currency
  come from the capture.
- **Source of truth:** if a webhook id is saved, only the verified webhook raises the alert, and the return page just says
  "thanks". Without a webhook id (e.g. local mode with no public URL), the authenticated capture response raises it.
- Responses: 404 unknown token, 503 no PayPal settings/webhook id, 400 missing headers or failed verification, 502 when
  PayPal's verify API fails (PayPal retries), 200 handled/ignored/duplicate.
- Limits: refunds/reversals don't retract alerts. PayPal's "simulator" mock events cannot be verified by postback (PayPal
  says so), so test with real sandbox payments.

## Stripe Checkout (optional, prefilled name/message/GIF)

The Payment Link flow below still works. For a fully integrated button, save a Stripe secret key in Settings -> Profile ->
**Stripe**. Use a **restricted key** with only *Checkout Sessions: write*. It is stored encrypted, shown masked and never
logged. The tip page then creates a Checkout Session server-side: `POST /v1/checkout/sessions`, form-encoded, with an
`Idempotency-Key`. The session uses `mode=payment`, `submit_type=donate`, one `price_data` line item for the chosen amount,
and `client_reference_id = <pending tip id>`. It also sets `metadata` and `payment_intent_data.metadata` to `pending_tip_id`,
`donor`, `message` (truncated to Stripe's 500-char limit) and `gif_id`. Your existing Stripe webhook
(`checkout.session.completed`) matches `metadata.pending_tip_id` (or `client_reference_id`) to the pending tip. The amount
comes from `amount_total`, so a tampered form can't change what is shown.

## Custom alerts (Alerts tab)

Rules per event type (`tip`, `rant`, `follow`, `sub`, `gift_sub`, `kicks`) with a **minimum amount**. When an event arrives,
the overlay uses the enabled rule of that type with the highest `min_amount` ≤ the event amount. Ties go to the newest rule.
With no matching rule, the classic card is shown. Each rule (max 50 per user) has:

- **Text template:** placeholders `{donor} {amount} {currency} {message} {platform} {source} {type}`. Values are inserted as
  text, never as HTML.
- **TTS** on/off and a voice (part of a voice name), and a duration (1-60 s).
- **Text/background/accent colours** and a font from a fixed list.
- **Sound:** none, or an upload (wav/ogg/mp3, ≤ 1 MB).
- **Image or video:** none, an uploaded image (png/jpeg/gif/webp, ≤ 5 MB), an uploaded **short video** (mp4/webm,
  ≤ 20 MB, ≤ 15 s), or a **GIPHY GIF id** chosen with the picker (only if you saved your own GIPHY key). Pick the file from
  your media library or upload a new one in the editor. **Video sound per rule:** muted videos loop for the whole alert.
  With "play the video's own sound" ticked, the video plays once with sound at the overlay volume. If the browser blocks
  unmuted autoplay, the overlay falls back to muted. OBS allows unmuted autoplay; a normal Chrome tab without a click
  blocks it. Works for every event type (tips, rants, follows, subs, …).
- **"Preview on overlay"** sends a sample event, rendered with that rule, to your connected overlays. It is not stored.

If the donor attached a GIF on the tip page, that GIF replaces the rule's image for that alert.

**GIPHY: every streamer uses their own API key, in both cloud and local mode. There is no app-wide key.** The key and
content rating (`g`/`pg`/`pg-13`/`r`) live in Settings -> Profile -> *GIFs (GIPHY)*, along with short steps for getting
a free key at developers.giphy.com. With no key, the GIF picker on the tip page, the GIPHY option in alert rules and
donor GIFs in alerts are all hidden or ignored. The server also refuses GIPHY rules and drops a donor `gif_id` in that
case. When a donor picks a GIF on the tip page, it is stored with the pending tip and plays in the alert in place of the
rule's own image/video. All GIPHY calls happen **in the browser**, as
GIPHY's terms require (no server proxying). The server stores only GIF ids (`s:` prefix = sticker). At play time the
overlay calls `GET /v1/gifs/<id>` and plays `images.original.mp4` as a muted, looping `<video>` (stickers: `.webp`). The
picker shows "Powered by GIPHY" and the overlay credits "via GIPHY". The key is a *public browser key*: it is visible in
your tip page and overlay HTML. It is never logged and never sent to PayPal/Stripe. The free beta key allows about 100
calls/hour across all your viewers. The picker debounces searches (450 ms) and caches "trending" per session.

## Uploads and media library

| Kind | Types (detected from magic bytes) | Max |
|---|---|---|
| Avatar | png, jpeg, gif, webp | 1 MB |
| Banner | png, jpeg, gif, webp | 2 MB |
| Alert image | png, jpeg, gif, webp | 5 MB |
| Alert video | mp4 (ISO-BMFF brands isom/mp41/mp42/avc1/iso2-6/dash/M4V), webm (EBML DocType `webm`) | 20 MB, ≤ 15 s |
| Alert sound | mp3, ogg, wav | 1 MB |

- **Validation:** the client's Content-Type and file extension are ignored. The type comes from the first bytes. SVG,
  QuickTime `.mov`, Matroska `.mkv` and HEIC/AVIF stills are refused. The **video duration** is read from the container
  header (MP4 `moov/mvhd`, or `mvex/mehd` for fragmented files; WebM `Segment/Info` Duration × TimecodeScale) without
  ffmpeg or other dependencies. A video whose header has no duration is refused, with a hint to remux it (`ffmpeg -i in.webm
  -c copy out.webm`). Browser `MediaRecorder` WebMs and `empty_moov` fragmented MP4s without `mehd` are typical cases.
  Checked against real ffmpeg output (H.264/AAC MP4, faststart MP4, VP9 WebM, fragmented MP4, piped WebM, MOV, MKV,
  20 s clip). Codecs and dimensions are **not** checked. For OBS, H.264 MP4 or VP8/VP9 WebM are the safe choices; use
  "Preview on overlay" to confirm.
- **Storage:** files live on disk under `DATA_DIR/media/u<user id>/<random id>` (dirs 0700, files 0600, written atomically
  via temp file + rename). SQLite keeps only metadata: owner, kind, sniffed type, size, duration, original file name (display
  only; slashes/control characters stripped; always HTML-escaped). **Back up `DATA_DIR/media` together with the DB.**
- **Quota:** 60 files / 100 MB per user. At most 30 uploads per 10 min per user, and 4 uploads buffered at once
  server-wide (each body is held in memory, ≤ 20 MB, for sniffing and duration parsing).
- **Upload API:** the raw body goes to `POST /api/media?kind=avatar|banner|image|sound` with `X-CSRF-Token` and an optional
  URL-encoded `X-File-Name`, so no multipart parser was needed. `GET /api/media?kind=` lists your own files (JSON).
- **Serving:** `GET /media/<random id>` streams the file with single-range `Range` support (206/416, needed for `<video>`
  seeking), `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Cross-Origin-Resource-Policy:
  same-origin`. Ids are 144-bit random; files are public to anyone with the URL (the overlay and tip page need that).
- **Media library** (Settings -> **Media**): quota meter, uploads for alert images/videos/sounds, and a list of every file
  with preview (image / muted looping video / audio player), type, duration, size, date and **where it is used** (avatar,
  banner, rule names). Files in use can't be deleted (409 with the list of users). Deleting removes the DB row and the file.
  Deleting an alert rule keeps its files in the library. Replacing or removing the avatar/banner deletes the old file.

## Statistics (`/stats`, `/api/stats`)

Totals for today, this week (ISO, Monday start), this month and all time, each broken down by source (stripe, paypal,
rumble, …) and by currency. Also: number of tips, average, largest, top 10 donors, and a 30-day bar chart (inline SVG, no
library). Day boundaries use your browser's time zone (`?tz=<minutes east of UTC>`). `/api/stats` returns the same data as
JSON (login required, `Cache-Control: no-store`). History comes from the new `tips` table. It is never pruned, unlike the
200-row `alerts` list, and was back-filled from `alerts` by the migration. Test tips are excluded. Averages and charts use
the most common currency; other currencies are listed separately.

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
  Kick delete/ban/timeout when granted). Settings: **Chat & TTS** (`/settings/chat`); platform accounts are linked under
  **Settings -> Connected accounts**.
- **Chat TTS**: off / all / `!tts` / subs + donors, per-platform toggles, ignored users, read-username, per-minute and
  per-user limits, queue cap (drop oldest), max chars, profanity filter (leetspeak, repeated letters), link and emote
  handling. Tip alerts always win (chat waits, an interrupted message is replayed). Browser `speechSynthesis` by default;
  server engines eSpeak NG, Piper or Google Cloud TTS, with automatic fallback when OBS has no voices.
- **X**: awaiting API approval (stub). **AntiSlave**: no public API - use AntiSlave's built-in overlay.

### Monitor by username (no login, no API key)

Settings → Connected accounts has one card per platform. Each platform is **one entry** that can be connected by
**channel username** (read-only), by **full login / API key**, or both; everything feeds the same combined chat, TTS,
link catcher, alerts, dashboard and stats.

| Platform | By username | Needs full login / key |
| --- | --- | --- |
| Kick | chat (public chat socket), live status, viewers, followers | follows, subs, gifted subs, KICKs alerts, moderation |
| Rumble | live status, viewers, followers (public channel page) | chat and Rants (Live Stream API key) |
| X | username saved, *pending API approval* | everything (Livestream API is whitelist-only) |
| AntiSlave | not available (no public API) | – |

How it works: `src/chat/monitor.js`. Kick: `GET kick.com/api/v2/channels/<slug>` (public, undocumented; Cloudflare may
block it → status **blocked** with backoff, chat keeps running from the cached chatroom id) plus Kick's public Pusher
chat socket (`chatrooms.<id>.v2`, chat messages and deletions only; gift/sub events were not reliable there).
Rumble: the public `rumble.com/c/<name>/livestreams` page (allowed by robots.txt); Rumble's chat host disallows
crawling, so chat needs the key. One shared watcher per channel however many users monitor it, one websocket per 100
chatrooms, a single outbound HTTP queue (1 request/second, 2 in flight). When the Kick login is connected for the same
channel its webhook chat wins (no double messages). Env: `MONITOR_ENABLED=0` turns it off, `MONITOR_KICK_POLL_SEC`
(60), `MONITOR_RUMBLE_POLL_SEC` (120), `MONITOR_MAX_CHANNELS` (300), `KICK_PUSHER_URL` (override if Kick moves its socket).

### Sign in / sign up with Kick

With the Kick app configured (`KICK_CLIENT_ID`/`KICK_CLIENT_SECRET`), the login and sign-up pages show **Sign in with
Kick** (same OAuth 2.1 + PKCE flow and callback as linking). A linked Kick channel logs into its account; an unknown
channel gets a new account (username from the Kick name, de-duplicated, Kick already linked) if `SIGNUP_ENABLED` allows.
Accounts are never merged by email. Kick-created accounts have no password until one is set in Settings → Account
(and Kick cannot be disconnected before that). Without the Kick app the button shows "coming soon".

### Kick app registration

1. Enable **2FA** on the Kick account, then open **https://kick.com/settings/developer** and create an app
   (gives a Client ID and Client Secret).
2. **Redirect URL**: `https://<PUBLIC_URL>/auth/kick/callback` (local test: `http://localhost:3000/auth/kick/callback`).
3. Edit the app -> **Enable Webhooks** -> **Webhook URL** `https://<PUBLIC_URL>/webhook/kick` (one URL for all users;
   must be public - in local mode use a tunnel or the cloud relay, see docs/CHAT.md).
4. Scopes requested from each streamer: `user:read events:subscribe`; optional `moderation:chat_message:manage`,
   `moderation:ban`, `chat:write` (ticked on the connect form).
5. Set `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`, `PUBLIC_URL` (and `KICK_REDIRECT_URI` if it differs) and restart. Each
   streamer clicks **Settings -> Connected accounts -> Kick -> Connect Kick**.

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
src/validate.js        input validation, Rumble URL allow-list, secret masking, profile/tip/PayPal/Stripe fields
src/hub.js             per-user WebSocket hub: config push, offline queue, heartbeat
src/pollers.js         one Rumble poller per user, global limits
src/rumble.js          Rumble Live Stream API poller (dedupe, backoff, redaction, chat filter)
src/stripe.js          Stripe-Signature verification, Checkout Session -> tip, createCheckoutSession()
src/paypal.js          PayPal REST client: OAuth token cache, Orders v2 create/capture, verify-webhook-signature
src/tips.js            pending tip -> alert (shared by PayPal + Stripe), per-user payment credentials
src/media.js           upload sniffing (magic bytes), MP4/WebM duration parsing, size/type/duration limits, quota, files on disk
src/rules.js           alert rule validation, rules/GIPHY config sent to overlays
src/stats.js           period totals, top donors, daily series, inline SVG chart
src/events.js          tip normalisation (event_type, gif_id)
src/views.js           server-rendered HTML (escaped, no inline JS)
src/views-tips.js      tip page, profile settings; views-alerts.js, views-media.js, views-stats.js
src/routes/auth.js     /login /signup /logout
src/routes/pages.js    /dashboard /settings/* /api/status /api/test-tip
src/routes/overlay.js  /overlay/<token>  /ws/<token>  /webhook/stripe/<token>
src/routes/tips.js     /tip/<u> (+ theme.css, checkout, paypal/return)  /webhook/paypal/<token>  /media/<id>
src/routes/profile.js  /settings/profile, /settings/tip-page|paypal|stripe-checkout|media/remove, /api/media
src/routes/media.js    /media/<id> (Range)  /api/media (upload, list)  /settings/media (+ delete)
src/routes/alerts.js   /alerts (+ /settings/alerts, rules, delete, /settings/giphy)  /api/alerts/preview  /api/alerts/test
src/routes/stats.js    /stats  /api/stats
public/overlay.html    OBS page (+ static/alert-core.js, overlay.js, overlay.css)
public/static/         dashboard.js, style.css, tip.js, tip.css, giphy-picker.js, uploads.js, stats.js,
                       alert-core.js (rule matching + templates, shared with Node tests)
testlib/               helpers.js, mock-payments.js (mock PayPal + Stripe API), media-fixtures.js (synthetic MP4/WebM)
scripts/               mock-rumble.js, fake-stripe-event.js, reset-password.js
test/                  node:test suites; testlib/helpers.js
```

DB tables: `users` (username/email unique case-insensitive, scrypt hash, overlay + webhook tokens), `user_settings`,
`integrations` (user, provider, encrypted secret), `sessions` (SHA-256 of token), `alerts` (last 200 per user),
`processed_events` (Stripe/PayPal de-duplication, 7 days). Schema v2 (migration in `src/store.js`) adds `alerts.event_type`
and `alerts.gif_id`, `tips` (full tip history for stats, back-filled from `alerts`), `profiles` (public page + tip settings),
`media` (upload metadata; bytes in `DATA_DIR/media`), `pending_tips` (checkout state) and `alert_rules`
(incl. `video_sound`).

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
- **Desktop app**: Windows and Linux installers come from CI. They are unsigned and have no auto-update. A macOS arm64
  zip is configured and is compiled only when the desktop workflow is run by hand with `build_macos` (private-repo
  macOS runners are metered). Intel macOS is configured and not compiled there. Capture was not run on Windows or macOS.
  The broadcaster slice is [docs/BROADCASTER.md](docs/BROADCASTER.md). The Electron rebuild of better-sqlite3 was
  verified on Linux; the Windows installer has not been run by us.
- **Railway** deploy verified (health, sign-up, volume persistence across redeploys). Plain Docker outside Railway was not run.
- Server-side TTS audio fallback (OBS's embedded browser may not speak; see TTS caveat). Speech was never heard in testing.
- Rumble follows/subs/gifted subs; Stripe async payments/refunds; PayPal refunds/reversals/disputes; a generic per-user tip
  webhook.
- PayPal and Stripe Checkout were tested against **mocked APIs only**, never against real sandbox accounts.
- GIPHY: no analytics pingbacks (GIPHY recommends them), "Powered by GIPHY" is text rather than the official logo image,
  and sticker detection via `/v1/gifs/<id>` is unconfirmed (the `s:` prefix is used instead).
- Image/video dimensions and video codecs are not checked (no decoding dependency). CSS scales them. No transcoding:
  videos without a duration in the header must be remuxed by the user. Orphaned files of deleted users are not cleaned up
  (there is no account deletion yet).
- Follow/sub/gift-sub/KICKs alerts come from Kick only (tested against a mock). Rumble follows/subs are not emitted.
- Live badges: Kick and Rumble are automatic; X and AntiSlave are manual.
- Single process only (in-memory rate limits, queue and hub). Offline-queued alerts are lost on restart (history stays in DB).
- Browser checks: headless Chrome screenshots of the tip page (desktop + mobile), an overlay rule card with an image, an
  overlay follow alert playing an uploaded WebM, the media library and the rule editor. No automated browser test suite.
  TTS audio and video sound were never heard.

### Payment / GIPHY API facts (re-checked 2026-10-07)

| Fact used in code | Status | Source |
|---|---|---|
| Orders v2 `POST /v2/checkout/orders`: requires `intent` + `purchase_units`; `custom_id` 1-255 chars; `payment_source.paypal.experience_context` has `return_url`, `cancel_url`, `user_action` (`CONTINUE`/`PAY_NOW`), `shipping_preference` (`NO_SHIPPING`); response links include `payer-action`; `PayPal-Request-Id` and `Prefer: return=representation` headers | Verified (official OpenAPI spec) | https://raw.githubusercontent.com/paypal/paypal-rest-api-specifications/main/openapi/checkout_orders_v2.json |
| Capture `POST /v2/checkout/orders/{id}/capture` returns `purchase_units[].payments.captures[]` with `id`, `status`, `amount`, `custom_id` | Verified (spec) | same as above |
| `application_context` is deprecated in favour of `payment_source.*.experience_context`; buyer returns to `return_url`, then the merchant captures | Verified (docs, via search summary) | https://developer.paypal.com/api/rest/integration/orders-api/ , https://developer.paypal.com/api/rest/integration/orders-api/v1-v2-migration/ |
| `POST /v1/notifications/verify-webhook-signature` requires `auth_algo`, `cert_url`, `transmission_id`, `transmission_sig`, `transmission_time`, `webhook_id`, `webhook_event`; returns `verification_status` `SUCCESS`/`FAILURE` | Verified (spec) | https://raw.githubusercontent.com/paypal/paypal-rest-api-specifications/main/openapi/notifications_webhooks_v1.json |
| Postback must use the raw body exactly; postback doesn't work for simulator events; HTTPS on 443; retries up to 25 times over 3 days; `PAYMENT.CAPTURE.COMPLETED` resource is a capture (`custom_id`, `supplementary_data.related_ids.order_id`) | Verified (docs) | https://developer.paypal.com/api/rest/webhooks/rest/ |
| OAuth2 `POST /v1/oauth2/token`, `grant_type=client_credentials`, Basic auth, `expires_in`; sandbox/live base URLs | Verified (docs) | https://developer.paypal.com/api/rest/authentication/ |
| Exact query params on the PayPal return URL (`token`, `PayerID`) | Unconfirmed (ignored: the stored order id is used) | - |
| Stripe `POST /v1/checkout/sessions`: `mode`, `success_url`, `cancel_url`, `client_reference_id` (≤ 200), `line_items[].price_data` (`currency`, `unit_amount`, `product_data.name`), `metadata`, `payment_intent_data.metadata`, `submit_type=donate`; response `id`, `url` | Verified (official OpenAPI spec, version 2026-09-30) | https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json |
| Stripe metadata: 50 keys, key ≤ 40 chars, value ≤ 500 chars | Verified (docs) | https://docs.stripe.com/api/metadata |
| Stripe `Idempotency-Key` header; restricted key with only Checkout Sessions write is enough | Unconfirmed in this pass (from memory of Stripe docs) | https://docs.stripe.com/api/idempotent_requests , https://docs.stripe.com/keys |
| GIPHY: search/trending/get-by-id (`GET /v1/gifs/{id}`) endpoints, `rating`, called from the client; beta key rate limit; attribution required; no proxying/caching of media | Verified (docs) | https://developers.giphy.com/docs/api/endpoint/ , https://developers.giphy.com/docs/api/ |
| GIF object: `images.original.mp4` / `.webp`, `images.fixed_width`, `user.display_name` | Verified (schema docs) | https://developers.giphy.com/docs/api/schema/ |
| Whether `/v1/gifs/{id}` also returns stickers; whether the overlay needs the logo image (not text) | Unconfirmed | - |
| Getting a key: Developer Dashboard -> "Create an API Key"; all keys start as beta keys (100 calls/hour, `limit` ≤ 50); beta keys are free, Production is a paid upgrade | Verified (docs + support) | https://developers.giphy.com/docs/api/ , https://support.giphy.com/hc/en-us/articles/10389869671322-Is-there-a-fee-for-using-GIPHY-s-API |
| Exact current dashboard button labels / API-vs-SDK prompt shown in the Settings help | Unconfirmed (dashboard needs login) | - |
| MP4 `mvhd`/`mehd` and WebM `Info`/`Duration`/`TimecodeScale` layouts used for duration parsing | Checked against real ffmpeg output on this box, not re-read from the specs | https://www.matroska.org/technical/elements.html (not fetched); ISO/IEC 14496-12 |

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
