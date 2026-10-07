# Chat, Kick, chat TTS and chat widgets

Everything here lives in `src/chat/` (server) and `public/static/chat-*` (browser). The core app is touched in a
few places only: `src/app.js` (install/start/stop), `src/pollers.js` + `src/rumble.js` (a chat/viewer sink),
`src/routes/pages.js` + `src/views.js` (dashboard cards and links).

## What you get

| URL | What |
|---|---|
| `/chat/<overlay-token>` | Transparent chat overlay for OBS: platform icons, coloured names, badges, emote images, fade-out, max lines, font size. **Also the chat TTS player** (see below). |
| `/widget/viewers/<overlay-token>` | Viewer count: total + per platform (Rumble `watching_now`, Kick `viewer_count`). |
| `/widget/emotes/<overlay-token>` | Emote wall: emotes used in chat float/bounce across the screen. |
| `/dashboard/chat` | Live chat log, adapter status + reconnect, viewer counts, TTS skip / clear queue / pause / resume, test message, Kick moderation buttons (when the scopes were granted). |
| `/settings/chat` | Overlay URLs, TTS settings, overlay / emote-wall / Kick alert settings (platform status only). |
| `/settings#accounts` | **Connected accounts**: Rumble API URL, Kick connect/disconnect + relay token, X, AntiSlave. Kick OAuth returns here. |
| `/dashboard` | Command center: combined live chat, events feed with replay, TTS controls, viewers per platform, stats with platform filter. |

The overlay token is the same one as for `/overlay/<token>`; regenerating it (Settings) invalidates every chat URL too.

Overlay query parameters (override the saved settings for one browser source):

| Page | Parameters |
|---|---|
| `/chat/...` | `lines=12` `font=22` `fade=1\|0` `fadeAfter=30` (seconds) `badges=1\|0` `icons=1\|0` `cmds=0` (hide `!commands`) `platforms=kick,rumble` `tts=1\|0\|only` (`only` = invisible TTS player) `debug=1` |
| `/widget/viewers/...` | `platforms=kick,rumble` `total=1\|0` `offline=1\|0` (show offline platforms) `font=28` |
| `/widget/emotes/...` | `max=40` `size=64` `duration=8` `style=float\|bounce` |

## Unified chat model

Every adapter emits the same object (`src/chat/model.js`):

```js
{ platform: 'rumble'|'kick'|'x'|'antislave'|'test', id, user, displayName, color: '#rrggbb',
  badges: [{ type, text, count? }], text, fragments: [{ type: 'text', text } | { type: 'emote', name, url }],
  ts, kind: 'chat'|'event', userId? }
```

Text is capped (500 chars), control/bidi characters are stripped, colours are validated (fallback: stable palette
colour per name) and emote URLs are only accepted from an allow-list (`files.kick.com`); anything else becomes text.
The overlay renders with DOM APIs only (no `innerHTML`), under a CSP without inline script.

## Adapters

`src/chat/adapter.js`: `start() / stop() / reconnect() / status()`; failures retry with exponential backoff and
jitter (1 s -> 60 s by default), a successful connect resets it, `lost(err)` (dropped connection) reconnects,
"fatal" errors (not configured, needs re-auth) stop retrying until the user acts. A generation counter makes late
callbacks from an old connection harmless. Status per adapter: `connected / connecting / reconnecting /
not_configured / needs_reauth / unavailable / awaiting_approval / stopped`, last error, attempts, next retry.

| Adapter | How |
|---|---|
| **Rumble** | Reuses the existing per-user poller (`src/rumble.js`): same dedupe and first-poll skip; every new chat message goes to the chat hub. `watching_now` (summed over `livestreams[]`) is the viewer count. "Reconnect" re-syncs the poller. Rumble badges are mapped as-is; Rumble emotes are not parsed (no documented format). |
| **Kick** | OAuth + webhooks + viewer polling, below. |
| **X** | Stub: status "awaiting API approval". `X_CLIENT_ID` is a placeholder; nothing is called. The Livestream API / Activity API (`broadcast.chat`) is limited to whitelisted apps. |
| **AntiSlave** | Status "unavailable - no public API, use AntiSlave's built-in overlay". Its private backend is deliberately not scraped. |

## Kick

### Register the Kick app (once per deployment)

1. Kick account with **2FA enabled** (Account Settings -> Security). Developer tools require it.
2. Open **https://kick.com/settings/developer** (Account Settings -> Developer) and create an app.
3. **Redirect URL**: `https://<your PUBLIC_URL>/auth/kick/callback` (cloud), or `http://localhost:3000/auth/kick/callback`
   for local testing. It must match `KICK_REDIRECT_URI` exactly (default: `${PUBLIC_URL}/auth/kick/callback`).
4. Edit the app -> **Enable Webhooks** -> Webhook URL: `https://<your PUBLIC_URL>/webhook/kick`. One URL serves every
   user; events are routed by `broadcaster.user_id`. It must be reachable from the internet (see local mode below).
5. Scopes the app asks each streamer for: `user:read events:subscribe` (always). Optional, ticked by the streamer when
   connecting: `moderation:chat_message:manage` (delete messages), `moderation:ban` (ban / timeout), `chat:write`
   (requested only - sending chat is not implemented).
6. Put the credentials in the environment and restart:
   ```
   KICK_CLIENT_ID=...
   KICK_CLIENT_SECRET=...
   PUBLIC_URL=https://alerts.example.com
   #KICK_REDIRECT_URI=https://alerts.example.com/auth/kick/callback   (default derived from PUBLIC_URL)
   ```

Each streamer then clicks **Settings -> Connected accounts -> Connect Kick**, approves on id.kick.com, and is back on the Settings page. The
app subscribes the channel to `chat.message.sent`, `channel.followed`, `channel.subscription.new|renewal|gifts`,
`kicks.gifted`, `livestream.status.updated` and re-checks the subscriptions every 30 minutes (Kick auto-unsubscribes
webhooks that fail for more than a day). Disconnect unsubscribes and revokes the token.

### How it works

- OAuth 2.1 authorization code + **PKCE (S256)** + `state` (random, single use, bound to the user *and* session, 10 min).
  The client secret is only used server-side. Tokens (access + refresh) are stored **encrypted** (AES-256-GCM, AAD
  `u<id>:kick`) in `kick_accounts`; refreshed when < 2 minutes remain (single flight), retried once after a 401; a refused
  refresh puts the adapter into `needs_reauth` (no retry storm).
- If the redirect URL starts with `http://127.0.0.1`, the authorize URL gets a sacrificial `redirect=127.0.0.1` parameter
  first (Kick's docs: their front end rewrites the first `127.0.0.1` to `localhost`).
- **Webhook verification**: RSA PKCS#1 v1.5 / SHA-256 over `Kick-Event-Message-Id + "." + Kick-Event-Message-Timestamp +
  "." + raw body`, base64 signature in `Kick-Event-Signature`. The public key comes from `GET /public/v1/public-key`,
  cached 24 h, re-fetched when a signature fails (max once a minute, so forged requests cannot hammer Kick); if the key
  cannot be fetched at all the webhook answers 503 so Kick retries. Then dedupe by `Kick-Event-Message-Id`
  (memory + DB, 7 days), route by broadcaster id, unknown broadcasters are acknowledged and ignored.
- Chat: `[emote:<id>:<name>]` tokens become emote fragments with `https://files.kick.com/emotes/<id>/fullsize`.
  **That URL pattern is undocumented** (works today; see unconfirmed list). Sender colour and badges come from
  `sender.identity`.
- Alerts: subs, gifted subs and KICKs are published to the normal alert overlay (`event_type` `sub` / `gift_sub` /
  `kicks`, amount 0, `kicks` = number of KICKs). Follows are off by default. Toggle per type on the Alerts tab (`/alerts#types`).
  They also appear as event lines in the chat overlay, feed custom alert rules (count tiers; `{count}`/`{amount}` in
  templates; KICKs keep amount 0 and use the count), and are counted in Statistics. Kick `livestream.status.updated`
  also drives the tip page's LIVE badge.
- Subscriber count (tip page, optional): `GET /public/v1/channels` with the streamer's token (scope `channel:read`)
  -> `active_subscribers_count`. Only the slug and that number are kept; the response's other fields (including
  `stream.key`) are discarded. Kick's public API documents no follower count, so none is shown. Cached 10 minutes.
  Accounts connected before this scope was added must reconnect once.
- Live player (tip page, optional): Kick's official embed `https://player.kick.com/<channel>?autoplay=true&muted=true`,
  in a sandboxed iframe. The page's CSP `frame-src` allows only `https://player.kick.com` and `https://rumble.com`.
- Viewer count: polled from `GET /public/v1/users/livestreams?user_id=` every `KICK_VIEWER_POLL_SEC` (30 s), falling back
  to the deprecated `GET /public/v1/livestreams?broadcaster_user_id=` if the new endpoint answers 404/405.
  `livestream.status.updated` flips live/offline immediately.
- Moderation (dashboard buttons): delete message `DELETE /public/v1/chat/{message_id}` (scope
  `moderation:chat_message:manage`); ban / timeout `POST /public/v1/moderation/bans` (scope `moderation:ban`, timeout
  1-10080 minutes, reason <= 100 chars). Buttons only work if the streamer granted the scope; otherwise a clear error.

### Local mode (no public URL)

Kick has to POST webhooks to a public HTTPS URL (Kick's docs: localhost won't work without Cloudflare Tunnel, ngrok
or similar). Options:

1. **Tunnel**: run `cloudflared tunnel --url http://localhost:3000` (or ngrok), set `PUBLIC_URL` to the tunnel URL,
   use it in the Kick app's redirect + webhook URLs.
2. **Relay from a cloud deployment** (no inbound port at home): connect Kick on the cloud deployment, click
   **Create relay token** in its Chat & TTS page, then start the local app with
   ```
   KICK_RELAY_URL=wss://alerts.example.com/ws/kick-relay
   KICK_RELAY_TOKEN=rly_...
   ```
   The local app opens an outgoing WebSocket (Bearer token, stored hashed on the cloud side, max 3 connections per
   user, revocable). The cloud forwards every verified Kick webhook (original headers + raw body) and the viewer
   count; **the local app verifies Kick's signature again** with Kick's public key, so a compromised relay cannot
   inject chat. Moderation buttons are not available through the relay.

## Chat TTS

Settings (Chat & TTS page, per user):

- **Mode**: off / all messages / only messages starting with the command (default `!tts`, prefix stripped) /
  subscribers + donors only (subscriber or founder badge on Kick/Rumble, Kick subs seen this session, or anyone who
  tipped: names from recent alerts and new tips).
- Per-platform toggles; ignored users (common bots pre-filled); custom blocked words; read the username ("name says: ...").
- Rate limits: global messages per minute + per-user cooldown; queue max length (oldest dropped when full); max characters.
- Filters (`src/chat/tts/filter.js`): profanity with leetspeak folding (`$h1t`, `f*ck`), repeated letters
  (`fuuuuck`), spaced/dotted letters (`f u c k`), a stem list, and an allow-list against false positives (class,
  assassin, Scunthorpe...); mode beep / skip message / off. Links -> "link" / removed / skip. Emotes stripped or read by
  name. Emoji, letter spam and repeated words are squashed. `!other` bot commands are never read.
- **Tip alerts always have priority**: when an alert is shown the chat queue holds for the alert's display + estimated
  speech time; a chat message being read is cancelled and replayed afterwards (once).
- Dashboard: skip current, clear queue, pause / resume, queue length and counters, send a test message.

**Where the speech plays**: the chat overlay (`/chat/<token>`) is the player. If several chat overlays are open, only
one (the oldest) speaks; if it closes, the next one takes over and the interrupted message is replayed. Use
`?tts=0` on overlays that must stay silent and `?tts=only` for an invisible player.

**Engines**:

| Engine | Setup | Notes |
|---|---|---|
| Browser `speechSynthesis` (default) | none | Free. OBS's embedded browser may have no voices: the overlay reports its voice count, and with "automatic fallback" on, an overlay without voices gets server audio instead. `?debug=1` shows `voices:N`. |
| eSpeak NG (server) | Debian/Ubuntu `apt install espeak-ng`; macOS `brew install espeak-ng`; Windows installer from github.com/espeak-ng/espeak-ng/releases. Found on PATH or via `ESPEAK_NG_BIN`. | Offline, instant, robotic. Tested here (espeak-ng 1.52, WAV). |
| Piper (server) | `python3 -m venv /opt/tts/venv && /opt/tts/venv/bin/pip install piper-tts`, download a voice (`.onnx` + `.onnx.json`) from https://huggingface.co/rhasspy/piper-voices, set `PIPER_BIN=/opt/tts/venv/bin/piper` and `PIPER_MODEL=/path/en_US-lessac-medium.onnx` | Offline, natural; ~2-3 s per message on a small CPU (one process per message). Tested here (piper-tts 1.8.0). |
| Google Cloud TTS (server) | `GOOGLE_TTS_API_KEY` (API key restricted to the Text-to-Speech API) | MP3; voice name like `en-US-Neural2-C`. Request shape tested against a mock only. |

Server audio is generated on demand, held in memory for 10 minutes (max 30 clips per user) and served at
`/chat-audio/<overlay-token>/<random id>`. Engines are spawned without a shell, with a timeout, size cap and a
concurrency limit (`TTS_MAX_CONCURRENT`, default 2). `TTS_SERVER_DISABLED=1` turns server engines off.

The older Rumble-only "chat TTS" option was removed. A one-time migration (`migrateLegacyChatTts`, idempotent) moves
an existing setting into the unified chat TTS: the Rumble platform is enabled with the same mode, and the old setting
is reset to off, so chat is never read twice.

### Dashboard TTS controls

The dashboard and the Chat & TTS page have the same control strip:

- **Play/pause:** pause holds the queue (nothing is dropped, up to the queue limit), and resume continues where it
  stopped.
- **Skip** (current message) and **Clear** (queue).
- **Speech rate** slider, 0.5x-2x.
- **Interval** slider, 0-30 s between messages.

Changes are saved per user (`tts.paused`, `tts.rate`, `tts.intervalSec`) and pushed live to every connected overlay.
The status line shows the queue length and the time until the next message. API: `POST /api/chat/tts` with `action`
`pause` / `resume` / `skip` / `clear` / `controls` (`rate`, `interval_sec`), CSRF header required.

## Links menu

Every http(s) URL in chat (any platform) and in tip messages is captured into the per-user **Links** page (nav ->
Links; also a card on the dashboard). Each entry shows the URL, its domain, the sender, platform, time and source (chat
or the tip/event type). Links are **never opened automatically**. You get *Copy*, *Open* (new tab,
`rel="noopener noreferrer"`), *Dismiss*, *Clear all* and a search box. Only `http:`/`https:` URLs are kept (bare
domains like `example.com/x` are normalised to https; `javascript:`, `data:`, `ftp:` and e-mail addresses are ignored).
Everything is HTML-escaped. The newest 500 per user are kept, and the same URL from the same sender within 10 minutes is
stored once. TTS still reads links as "link" (or removes/skips them, per the TTS setting). API: `GET /api/links?q=`;
dismiss/clear are CSRF-protected form POSTs.

## Environment

| Variable | Default | |
|---|---|---|
| `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET` | - | Kick app credentials. Kick is "unavailable" without them. |
| `KICK_REDIRECT_URI` | `${PUBLIC_URL}/auth/kick/callback` | Must match the app's redirect URL. |
| `PUBLIC_URL` | - | Needed for the webhook URL shown in the UI. |
| `KICK_VIEWER_POLL_SEC` | 30 | Kick viewer count poll interval. |
| `KICK_RELAY_URL`, `KICK_RELAY_TOKEN` | - | Local mode: receive Kick events through a cloud deployment. |
| `X_CLIENT_ID` | - | Placeholder only. |
| `ESPEAK_NG_BIN` | `espeak-ng` on PATH | |
| `PIPER_BIN`, `PIPER_MODEL` | - | |
| `GOOGLE_TTS_API_KEY` | - | |
| `TTS_MAX_CONCURRENT` | 2 | Server synthesis processes at once. |
| `TTS_SERVER_DISABLED` | 0 | |
| `MAX_CHAT_SOCKETS_PER_USER` | 12 | Chat overlay/widget WebSockets per user. |

## Testing without Kick

`scripts/mock-kick.js` is a local mock of id.kick.com + api.kick.com (OAuth with PKCE check, subscriptions,
users/livestreams, public key, moderation) that also signs webhooks with its own RSA key. Tests: `test/kick.test.js`,
`test/chat.test.js`, `test/chat-unit.test.js` (`npm test`).

## Verified vs unconfirmed (checked 2026-10-07)

Verified on docs.kick.com:
- App setup: 2FA, Developer tab at https://kick.com/settings/developer, Client ID/Secret/redirect URL -
  https://docs.kick.com/getting-started/kick-apps-setup.md
- OAuth endpoints, PKCE S256, `state`, refresh, revoke, the 127.0.0.1 workaround -
  https://docs.kick.com/getting-started/generating-tokens-oauth2-flow.md ; scopes -
  https://docs.kick.com/getting-started/scopes.md
- Webhook URL configured under "Enable Webhooks" in the app, must be public -
  https://docs.kick.com/events/introduction.md
- Signature scheme, headers, key endpoint, "do not hardcode, can rotate" - https://docs.kick.com/events/webhook-security.md ,
  https://docs.kick.com/apis/public-key.md (the key endpoint answered without auth in a live request)
- Subscribe/list/delete subscriptions, user token infers the broadcaster, 1,000 `chat.message.sent` limit for unverified
  apps - https://docs.kick.com/events/subscribe-to-events.md
- Payload shapes (chat emotes, identity colour/badges, follow, subs, gifts, kicks, livestream status) -
  https://docs.kick.com/events/event-types.md
- `GET /public/v1/livestreams` deprecated (changelog 23/06/2026) and `GET /public/v1/users/livestreams` added
  (03/07/2026) - https://docs.kick.com/changelog.md , https://docs.kick.com/apis/livestreams.md
- `GET /public/v1/channels` (scope `channel:read`, `active_subscribers_count`, no follower field) -
  https://docs.kick.com/apis/channels.md
- Delete chat message + scope - https://docs.kick.com/apis/chat.md ; bans/timeouts + scope -
  https://docs.kick.com/apis/moderation.md

Unconfirmed:
- Emote image URL `https://files.kick.com/emotes/<id>/fullsize`: not in the docs (requested in
  https://github.com/KickEngineering/KickDevDocs/issues/323); a live request returned an image.
- Exact `users/livestreams` response fields (implementation also accepts the v1 shape); whether KICKs map to money.
- Rumble: badge format and any emote syntax (not documented), rate limits.
- Real Kick traffic was never received: everything Kick was tested against the local mock only.
- Speech was never heard: browser TTS in OBS is untested here; server engines produced valid WAV files.
