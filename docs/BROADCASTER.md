# Desktop broadcaster (first slice)

The broadcaster captures once, encodes once, and opens one uplink to a relay on this machine. The relay copies that same bitstream to every selected local sink. It does not start an encoder per destination.

This is macOS desktop when a Mac build is discussed. It is not an iPhone or iPad app.

The cloud app, alerts, overlays, saved settings, and the existing logo are unchanged. Nothing here is deployed.

## What works on this Linux machine

Measured 8 Nov 2026 on the Linux x64 agent (Ubuntu 24.04, ffmpeg 6.1.1, X11 `DISPLAY=:1`). No GPU node (`/dev/dri` absent), no `libcuda.so.1`, no Intel Quick Sync session, no V4L2 encoder device, no PulseAudio or PipeWire socket, no camera.

| Run | Encode | Wall | ffmpeg CPU | ffmpeg peak RAM | Uplink | Sinks |
|---|---|---|---|---|---|---|
| Test picture + tone, 3 s of 640×360 15 fps media, audio on | explicit `libx264` ultrafast, 400 kbps, AAC 48 kbps mono | 107 ms (generated media encodes faster than realtime) | 0.14 s | 65,152 KB | 169,012 bytes, once | 5 files, byte-identical |
| X11 screen, 640×360, 15 fps, 2 s, audio left out | same explicit `libx264` | 2.1 s (a live grab runs in realtime) | 0.09 s (~4% of one core) | 60,848 KB | 128,592 bytes, once | 2 files, byte-identical |

Both runs had one ffmpeg process and a single `-c:v`. ffprobe saw H.264. The test-media file also had one AAC stream. The muted file had no audio stream. A `-c copy` remux of the test-media file kept the same codecs.

Idle, the relay is two loopback sockets and zero ffmpeg processes. Refreshing the preview grabs one JPEG and exits. The preview button is refused while an encode is running, so a second encoder is not started to draw the window.

CPU and RAM come from Linux `/proc` (utime+stime and VmHWM). GPU time was not measured: no usable GPU encoder was present. The Node process in the test is the test runner plus the byte copy; it is not a second video encoder.

## Codec and transport

- Video: one H.264 encode. Ladder is fixed at 640×360, 15 fps, about 400 kbps, so a software fallback cannot quietly jump to a heavy preset.
- Audio: one AAC stream at 48 kbps mono, or no audio when the mute switch is on at the start of the send. Mute is applied by omitting the audio encoder, not by running a second video encoder.
- Container: MPEG-TS.
- Uplink: one TCP connection to `127.0.0.1`. The relay reads those bytes once and writes the same bytes to each sink file.
- Passthrough: a later destination that can accept H.264/AAC can be a `-c copy` remux on the relay. That remux is not another encode. Server-side transcoding is a later phase, only for a destination that cannot take this bitstream.
- HEVC and AV1 encoders that happen to be installed (`libx265`, `libaom-av1`, `libsvtav1`, `librav1e`, `hevc_*`, `av1_*`, `libvpx`) are detected and left unused. Picking one of them would force a second encode or a server transcode before ordinary RTMP-style destinations could carry it.

## Hardware encoder, then an explicit software fallback

On open, the app asks ffmpeg which H.264 encoders can actually start. The first usable one wins, in this order: `h264_videotoolbox`, `h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_mf`, `h264_vaapi`, `h264_v4l2m2m`.

On this machine the probe result was:

| Encoder | Result |
|---|---|
| `h264_nvenc` | not usable (`Cannot load libcuda.so.1`) |
| `h264_qsv` | not usable (MFX session -9) |
| `h264_vaapi` | not usable (no `/dev/dri` render node) |
| `h264_v4l2m2m` | not usable (no device) |

`libx264` is not selected unless the sender turns on **Software H.264**. The tests and the demo turn that on because this machine has no usable hardware encoder. A machine with a working hardware encoder uses that encoder even if the software switch is on.

VideoToolbox, AMF, and Media Foundation are in the probe list for macOS and Windows. They were not executed here.

## Capture by operating system

| Source | Linux | Windows | macOS desktop |
|---|---|---|---|
| Test media | Ran. ffmpeg `testsrc` + `sine`. | Same command, not run there | Same command, not run there |
| Screen | X11 `x11grab` ran (640×360, 15 fps). Wayland with no `DISPLAY` is refused: this build does not open an xdg-desktop-portal ScreenCast / PipeWire session. If both `DISPLAY` and `WAYLAND_DISPLAY` are set, the grab is the X11/XWayland screen only. | `gdigrab` 640×360 at 15 fps is configured. Not run from Linux. | `avfoundation` is configured. Device name must be listed on that Mac. Not run from Linux. |
| Camera | Refused here: no `/dev/video0`. Command is V4L2. | DirectShow placeholder, not run | avfoundation index 0, not run |
| Microphone | Refused here: no Pulse socket and no PipeWire socket. ffmpeg uses the Pulse protocol, so PipeWire needs `pipewire-pulse`. | DirectShow placeholder, not run | avfoundation default input, not run |

X11 needs no extra capability file: the same user who owns `DISPLAY` can read it. Wayland screen capture needs a portal permission dialog and PipeWire; that integration is the next capture increment, and it must feed the same single ffmpeg process.

macOS screen, camera, and microphone prompts are TCC permissions on the app that launches ffmpeg. An unsigned build usually cannot keep Screen Recording permission. See signing below.

## Local sinks and secrets

The sink list is alphabetical: Kick, Rumble, Twitch, X, YouTube. In this milestone each name is a local `.ts` file. The window does not ask for a login or a stream key. Production platform keys are not in the bundle, the ffmpeg arguments, or the status JSON.

The relay listens on `127.0.0.1` only. The control HTTP API requires `Authorization: Bearer <token>`. The token is random per process, compared in constant time, and is not placed on the ffmpeg command line (so it does not show up in `/proc/pid/cmdline`). A second TCP connection while one publisher is connected is dropped.

Remote URLs and anything shaped like a stream key are rejected. Before a destination leaves the machine, the secret for that destination has to live in the OS keychain (the desktop app already does this for its own secret in `desktop/secret.js`) and be read only in the main process at connect time. The renderer would still see destination ids only. That path is not built, because this slice has no public relay and no remote send.

## Packaging

ffmpeg is not bundled. The broadcaster uses `ffmpeg` on `PATH`. Bundling a libx264 build later would be a GPL obligation; this slice does not distribute ffmpeg.

| Target | What CI does | Capture executed there? |
|---|---|---|
| Linux x64 AppImage | Compiled on `ubuntu-latest` for tags, pull requests, and manual runs | No. The ubuntu **test** job runs the relay fan-out tests, which encode with the runner's ffmpeg. |
| Windows x64 NSIS | Compiled on `windows-latest` the same way | No |
| macOS arm64 zip | Configured. The `macos-latest` job runs only when someone starts the workflow by hand with **build_macos**. This repo is private, so a macOS runner is metered and pull requests do not start one. | No |
| macOS Intel x64 zip | Listed in the electron-builder config (`arm64` and `x64`). Not compiled by the manual job, which passes `--arm64` only. | No |

The macOS zip is unsigned (`identity: null`, `hardenedRuntime: false`). `build/entitlements.mac.plist` records the camera and microphone entitlements for a later hardened-runtime build. A release tag still attaches the Windows and Linux installers only.

`npm run broadcaster` opens the window inside Electron. The tray of the existing desktop app has **Open broadcaster**. Closing that window does not change overlays. Quit still stops a running encode.

## Signing, hosting, and the next increment

No certificate was purchased and no hosting was changed. The live site is untouched.

- macOS distribution that other people can run, with Screen Recording permission that survives a relaunch, needs an Apple Developer ID Application certificate and notarization.
- Windows SmartScreen will keep warning on the unsigned installer. An Authenticode certificate is what removes that warning.
- Wayland screen capture: one xdg-desktop-portal / PipeWire source into the same ffmpeg process.
- On a machine with a working NVENC, QSV, VAAPI, AMF, or VideoToolbox device, confirm the probe selects it and that CPU drops versus the libx264 row above.
- Relay-side `-c copy` toward a real destination, only after the keychain secret path exists.
- A server transcode only when a destination cannot accept the one H.264/AAC bitstream.
- Scene changes replace the input of that same encode. They do not start another encoder, and they do not drive OBS.
- A browser broadcaster can use the same relay contract later.

## Commands

```bash
npm test                 # includes test/broadcaster.test.js (needs ffmpeg on PATH)
npm run broadcaster      # Electron window. Software H.264 must be turned on when no hardware encoder opens.
node scripts/broadcaster-demo.js   # one local send plus a screenshot; needs a display and the Electron devDependency
```
