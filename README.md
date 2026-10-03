# stream-alerts (prototype)

Minimal overlay for a small streamer on Kick / Rumble / X: tip alerts shown in an OBS
browser source, with the donor message read aloud by text-to-speech (TTS).
Plain Node `http` + [`ws`](https://github.com/websockets/ws). One dependency. Node >= 20.

**Status: prototype.** Only manual/test tips and a generic webhook exist. No platform
or tip-provider connectors are implemented yet (see the table and roadmap).

## Run

```bash
npm install
cp .env.example .env     # optional; set WEBHOOK_SECRET to enable /webhook/tip
npm start                # http://127.0.0.1:3000
```

- Control/test page: http://127.0.0.1:3000/control
- Overlay: http://127.0.0.1:3000/overlay

Try it from a terminal:

```bash
curl -X POST localhost:3000/api/test-tip -H 'Content-Type: application/json' \
  -d '{"donor":"Alice","amount":5,"currency":"USD","message":"hello!"}'

# generic webhook (needs WEBHOOK_SECRET in .env)
curl -X POST localhost:3000/webhook/tip -H "X-Webhook-Secret: $WEBHOOK_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{"platform":"kick","source":"powerchat","donor":"Bob","amount":10,"currency":"USD","message":"hi"}'
```

## Add to OBS

1. Sources -> `+` -> **Browser**.
2. URL: `http://127.0.0.1:3000/overlay`, width 1280, height 400 (or your canvas size).
3. Leave "Custom CSS" default (the page already has a transparent background).
4. Open `/control`, press **Send test tip**.

Overlay URL options: `?tts=off`, `?maxlen=200`, `?filter=off`, `?voice=Zira`,
`?rate=1&pitch=1&volume=1`, `?hold=6000`, `?debug=1` (shows ws state + voice count).

### TTS caveat (important)
The overlay uses the browser `speechSynthesis` API. **Speech audio was NOT tested here**
(headless box, no audio). Community reports (links below) say OBS's embedded browser (CEF)
may have no voices, may not speak, or its speech may not be captured when
"Control audio via OBS" is ticked. How to check on your machine: add `?debug=1`; if
`voices:0`, or you hear nothing, use one of:
- Open `/overlay` in a normal Chrome/Edge window and capture that window/audio in OBS
  (Window Capture + desktop audio).
- **TODO (not implemented):** server-generated audio. Server calls a cloud TTS, saves
  an MP3, sends `audio_url` in the WebSocket message, overlay plays it with `new Audio(url)`.
  A TODO marker sits in `public/overlay.html`.

The overlay always still shows the card for `hold` ms if speech is unavailable, and has a
timeout so a silent TTS never blocks the queue.

## Architecture

```
 test form / curl --> POST /api/test-tip ----+
 tip provider/relay -> POST /webhook/tip ----+--> normalize() -> enqueue()
   (X-Webhook-Secret)                                              |
                                              no overlay connected? buffer (max 100)
                                              overlay connected?    broadcast over WS /ws
                                                                    |
                                       public/overlay.html (OBS) <--+
                          client-side sequential queue: card in -> speak -> card out
```

- `server.js` - HTTP routes, `.env` loader, input validation (body <= 10 KB, field
  length caps), shared-secret check (timing-safe), WebSocket broadcast, in-memory buffer.
  Binds to `127.0.0.1` by default. `/api/test-tip` has no secret (local testing) but rejects
  cross-origin browser requests; do not expose it publicly.
- Normalized event: `{ platform, source, donor, amount, currency, message }`
  (+ `id`, `ts` added by the server).
- `public/overlay.html` - alert card (text inserted via `textContent`, so donor/message
  can't inject HTML), URL stripping, length cap, **placeholder** profanity filter
  (small word list + simple leetspeak; easy to evade, e.g. `f#ck`; replace with a real
  list/service). Masked words are spoken as "beep".
- `public/control.html` - test-tip form.
- State is in memory only; restart loses buffered alerts.

## Platform / tip-source support (researched 2026-10-03)

"Verified" = stated on an official doc page I read. "Unconfirmed" = not found in official
docs, or only seen via third-party/secondary sources.

| Source | What is verified | URL | Unconfirmed / limits |
|---|---|---|---|
| **Kick** (events) | Public API + OAuth 2.1 (`id.kick.com`, PKCE S256, app & user tokens). Webhooks (POST to a public HTTPS URL) for `chat.message.sent`, `channel.followed`, `channel.subscription.new/renewal/gifts`, `kicks.gifted` (amount, gift name, message), `livestream.status.updated`, `moderation.banned`, `channel.reward.redemption.updated`. Chat can be read via the `chat.message.sent` webhook; chat can be sent via `POST /public/v1/chat` (scope `chat:write`, 500 chars). Webhook sender is verified with `Kick-Event-Signature` + Kick public key. Scope `events:subscribe`. | https://docs.kick.com/ , https://docs.kick.com/events/event-types.md , https://docs.kick.com/events/subscribe-to-events.md , https://docs.kick.com/events/webhook-security.md , https://docs.kick.com/getting-started/generating-tokens-oauth2-flow.md | Webhook needs a public URL (docs suggest tunnels like Cloudflare Tunnel/ngrok; localhost won't work). Unverified apps limited to 1,000 `chat.message.sent` subscriptions (fine for one channel). Failing webhooks for >1 day get auto-unsubscribed. Whether `kicks.gifted` amount maps to money: unconfirmed (units not stated). No documented WebSocket/pull API for chat: unconfirmed. |
| **Rumble** | Official Live Stream API (v1.1): you generate a URL containing your key at the account page; **no auth; polled HTTP JSON**. Includes recent chat messages, **rants** (username, text, `amount_cents/dollars`), followers, subscribers, gifted subs, viewer count. Values under `livestreams` only populated while live; max 50 recent chat/rants. | https://rumble.support/help/how-to-use-rumble-s-live-stream-api , key page: https://rumble.com/account/livestream-api | No push/webhooks documented -> must poll. Rate limits: unconfirmed. Rant IDs not in the sample payload, so de-duplicating means comparing `created_on`+username+text (my inference). Treat the URL as a secret. Endpoint path used by community tools (`https://rumble.com/-livestream-api/get-data?...`) seen only in third-party sources: unconfirmed. |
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

1. Real TTS fallback: server-side cloud TTS -> MP3 -> `audio_url` in WS message.
2. Better moderation: maintained blocklist, per-donor/min-amount rules, mute/skip button on `/control`.
3. **Rumble connector:** poll the Live Stream API (no auth, 50-item window), de-duplicate rants, emit `{platform:"rumble", source:"rant"}` + subs/follows.
4. **Kick connector:** register a Kick app, OAuth (PKCE), subscribe to webhooks (`kicks.gifted`, subs, follows, chat) behind a tunnel/hosted URL, verify `Kick-Event-Signature`.
5. **Chat TTS per platform:** Kick `chat.message.sent`, Rumble `recent_messages`, X `broadcast.chat` (requires whitelisting) with per-viewer cooldowns and opt-in commands/rewards.
6. **Tip providers:** ask Powerchat/Beacons whether webhooks exist; if not, relay through a provider that does (e.g. a processor with webhooks) -> `/webhook/tip`. Venmo/Cash App personal: no official path found.
7. Persistence (SQLite) for history, goal bars, replay, auth on `/control`.
8. Packaging: Docker/systemd, HTTPS via a tunnel when public webhooks are needed.
