# Desktop broadcaster (first slice)

The broadcaster captures once, encodes once, and opens one uplink to a relay on this machine. The relay copies that same bitstream to every selected local sink. It does not start an encoder per destination.

This is macOS desktop when a Mac build is discussed. It is not an iPhone or iPad app.

The cloud app, alerts, overlays, saved settings, and the existing logo are unchanged. Nothing here is deployed.

## What works on this Linux machine

Measured 8 Nov 2026 on the Linux x64 agent (Ubuntu 24.04, ffmpeg 6.1.1 at `/usr/bin/ffmpeg`, X11 `DISPLAY=:1`). The ladder is 1280×720 at 30 fps, about 2.5 Mbps. No GPU node (`/dev/dri` absent), no `libcuda.so.1`, no Intel Quick Sync session, no V4L2 encoder device, no PulseAudio or PipeWire socket, no camera. This ffmpeg build has no `pipewire` input device.

| Run | Encode | Wall | ffmpeg CPU | ffmpeg peak RAM | Uplink | Sinks |
|---|---|---|---|---|---|---|
| Test picture + tone, 3 s of 1280×720 30 fps media, audio on | explicit `libx264` ultrafast, 2.5 Mbps, AAC 48 kbps mono | 314 ms (generated media encodes faster than realtime) | 0.63 s | 106,524 KB | 602,540 bytes, once | 5 files, byte-identical |
| X11 screen, xrandr output `VNC-0` is 1920×1200, grab 1280×720 at 30 fps from 0,0, 2 s, audio left out | same explicit `libx264` | 2.2 s (a live grab runs in realtime) | 0.40 s (~18% of one core) | 83,348 KB | 600,096 bytes, once | 2 files, byte-identical |

Both runs had one ffmpeg process and a single `-c:v`. ffprobe saw H.264. The test-media file also had one AAC stream. The muted file had no audio stream. A `-c copy` remux of the test-media file kept the same codecs.

Idle, the relay is two loopback sockets and zero ffmpeg processes. Refreshing the preview grabs one JPEG and exits. The preview button is refused while an encode is running, so a second encoder is not started to draw the window.

CPU and RAM come from Linux `/proc` (utime+stime and VmHWM). GPU time was not measured: no usable GPU encoder was present. The Node process in the test is the test runner plus the byte copy; it is not a second video encoder.

## Codec and transport

- Video: one H.264 encode. Ladder is fixed at 1280×720, 30 fps, about 2.5 Mbps. A probe that cannot open at that size is not selected.
- Audio: one AAC stream at 48 kbps mono, or no audio when the mute switch is on at the start of the send. Mute is applied by omitting the audio encoder, not by running a second video encoder.
- Container: MPEG-TS.
- Uplink: one TCP connection to `127.0.0.1`. The relay reads those bytes once and writes the same bytes to each sink file.
- Passthrough: a later destination that can accept H.264/AAC can be a `-c copy` remux on the relay. That remux is not another encode. Server-side transcoding is a later phase, only for a destination that cannot take this bitstream.
- HEVC and AV1 encoders that happen to be installed (`libx265`, `libaom-av1`, `libsvtav1`, `librav1e`, `hevc_*`, `av1_*`, `libvpx`) are detected and left unused. Picking one of them would force a second encode or a server transcode before ordinary RTMP-style destinations could carry it.

## Hardware encoder, then an explicit software fallback

On open, the app tries to open each H.264 encoder for 0.15 s at 1280×720. Being listed by `ffmpeg -encoders` is not enough. The first one that actually opens wins: `h264_videotoolbox`, `h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_mf`, `h264_vaapi`, `h264_v4l2m2m`.

On this machine every encoder that belongs to Linux was opened or rejected by a real ffmpeg process:

| Encoder | Vendor | Result |
|---|---|---|
| `h264_nvenc` | NVIDIA | did not open. `libcuda.so.1` did not load. Install the NVIDIA driver and probe again. |
| `h264_qsv` | Intel | did not open. Media SDK session -9. Needs an Intel GPU and, on Linux, `/dev/dri`. |
| `h264_amf` | AMD | not in this ffmpeg build. On Linux, AMD H.264 is VAAPI, not AMF. |
| `h264_vaapi` | Intel or AMD | did not open. No `/dev/dri` render node. |
| `h264_v4l2m2m` | V4L2 | did not open. No encoder device. |

`h264_videotoolbox` (Apple) and `h264_mf` (Windows) were not probed. An Intel Mac and an Apple Silicon Mac are separate opens. One of them does not cover the other.

`libx264` is not selected unless the sender turns on **Software H.264**. The tests and the demo turn that on because nothing above opened. A machine whose probe opens a hardware encoder uses that encoder even if the software switch is on.

## Capture by operating system

| Source | What was executed | What was not |
|---|---|---|
| Test media | 1280×720 30 fps `testsrc` + tone, through the one encode and five identical sinks. | |
| X11 screen | `xrandr` listed `VNC-0` at 1920×1200. ffmpeg `x11grab` then encoded 1280×720 at 30 fps from 0,0. | A smaller or headless CI runner with no `DISPLAY` records the xrandr error instead of encoding. |
| Wayland | `gdbus` called `NameHasOwner` on `org.freedesktop.portal.Desktop`. The session bus answered `(false,)`. `ffmpeg -devices` has no `pipewire` input. | CreateSession / SelectSources / Start, the permission dialog, and a PipeWire node were not opened. This ffmpeg could not encode a node even if the portal were up. |
| Camera | `/dev/video*` was scanned. None exist. | No V4L2 open. |
| Microphone | Pulse and PipeWire sockets were checked. Neither exists. | No Pulse open. |
| Windows | DirectShow and gdigrab command builders, plus a parser for a DirectShow device list fixture. | No Windows process. `executed` is false. |
| macOS desktop | avfoundation command builder and a parser for an avfoundation device list fixture. Intel and Apple Silicon are called out as separate runs. | No Mac process. `executed` is false. Not iOS. |

X11 needs no extra capability file: the user who owns `DISPLAY` can read it. Wayland still needs a running portal, a PipeWire socket, a permission dialog, and an ffmpeg build with the pipewire demuxer. Ubuntu 24.04's ffmpeg 6.1.1 package is not that build (`--enable-libpulse` is present; libpipewire is not).

macOS screen, camera, and microphone prompts are TCC permissions on the app that launches ffmpeg. An unsigned build usually cannot keep Screen Recording permission. See signing below. Packaging both `arm64` and `x64` does not mean either capture was run.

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
- Wayland: install a desktop portal and a PipeWire socket, and replace ffmpeg with a build that has the pipewire input. Then CreateSession / SelectSources / Start can feed the same single encode. The node-id parser is already covered by a fixture, not by a live frame.
- On a machine with a working NVENC, QSV, VAAPI, AMF, or VideoToolbox device, confirm the probe selects it and that CPU drops versus the libx264 row above.
- Relay-side `-c copy` toward a real destination, only after the keychain secret path exists.
- A server transcode only when a destination cannot accept the one H.264/AAC bitstream.
- Scene changes replace the input of that same encode. They do not start another encoder, and they do not drive OBS.
- A browser broadcaster can use the same relay contract later.

## Background removal (next effect, not this slice)

The effect that matters after capture is reliable is person segmentation without a green screen, in the spirit of NVIDIA Broadcast or AMD Software: Adrenalin. Those products are quality examples only. They are not dependencies, and nothing here claims their look or that every GPU runs them.

The mask belongs to the camera, not to a scene. One camera is opened once. One segmentation pass produces a mask. Every scene reuses that mask and only changes the composite. The encode above then runs once on the composited frames. The relay still copies that one uplink.

The current ffmpeg command captures and encodes in the same process. That is the right shape for this slice. Applying a matte by decoding that H.264, segmenting, and encoding again would bill the PC for two video encoders. Opening the camera again for each scene would duplicate capture as well.

A later bounded milestone, after Wayland and the hardware-encoder opens above:

1. Split only the camera path into grab, optional composite, then the same single encoder. Screen and test-media sends stay on the direct ffmpeg path.
2. Run one open segmentation model per camera, at a smaller inference size than 1280×720, and scale the mask up. Do not default to a heavy model at full encode resolution on the CPU.
3. Measure before enabling it: added CPU or GPU time and latency against the X11 row above (0.40 s of CPU for 2 s of 720p30), plus hair, fingers, and fast motion. Ship it off until that cost is known.
4. Use a hardware device only when a real open succeeds, the same rule as the encoders: Apple's person-segmentation API on macOS when that Mac reports it, an open runtime such as ONNX on Linux and Windows, CUDA only when `libcuda` loads, DirectML or OpenVINO only when that device opens. No NVIDIA Maxine, no Adrenalin install, no paid SDK.
5. Confirm the model license before bundling. Some stronger video-matting weights are GPL. Do not vendor those, and do not download a vendor SDK in the build.

Quality, stated without a vendor comparison claim: small models lose flyaway hair and translucent edges first. Fingers thicken or disappear when they move or cross the torso. A fresh mask every frame shimmers; a temporal model holds the edge and adds latency and memory. Motion blur and low light move the edge. Those are the measurements the milestone has to publish. They are not a promise of Broadcast-class output.

## Linux x86_64 test build

The current Linux x86_64 alpha is [broadcaster-alpha-0.2.21](https://github.com/MattDank3eyes/Off-Brand-Stream-Tools-Releases/releases/tag/broadcaster-alpha-0.2.21). It is not a stable release and it has no Windows or macOS installer. Confirm `uname -m` is `x86_64`. CachyOS needs `ffmpeg` on `PATH` and FUSE 2 (`fuse2`) for the AppImage; this app does not install them. The C920 opens as MJPEG at 1080p30 or 720p30. The MiraBox opens as BGR3 through libv4l2 at 1080p60 or 1080p30. On the MS2109 USB 2 chip, 1080p60 delivers about 30 fps and the self-test says so instead of failing. The preview is a 960x540 MJPEG canvas. Dashboard is a sidebar page in the same window as Broadcast. Browser sources and Off-Brand overlays are transparent and paint into that preview and into the encode. No MiraBox or C920 was attached here. `--self-test-preview bgr` painted color bars in the Broadcast tab and the Dashboard tab of the same window. `--self-test-overlays` put a red box over a blue pattern and the pattern stayed visible outside the box, in the window and in the H.264 frame. The AppImage SHA256 is `0e76b2a62d4161f2494663db80f2594a05afdaa725ef8e7edb8f9dda0ea2fba0` and the file is 154359462 bytes. Tag `broadcaster-alpha-0.2.21` is commit `e1a4edcbcd944043a4f01029c6d4d2f096afa9f5`. Tags `broadcaster-alpha-0.2.18`, `broadcaster-alpha-0.2.19`, and `broadcaster-alpha-0.2.20` were not moved.

Updates use electron-updater against the public releases repository. The Linux AppImage path was tested with a loopback feed: version 0.2.5 accepted 0.2.6 when the sha512 matched, a wrong sha512 was rejected, and a live send blocked restart. Windows NSIS and macOS would use the same updater (`latest.yml`, `latest-mac.yml`). Those installers were not built or tested. Settings stay in `~/.config/Off-Brand Stream Tools`. See the top of the README.

## Commands

```bash
npm test                 # includes test/broadcaster.test.js (needs ffmpeg on PATH)
npm run broadcaster      # Electron window. Software H.264 must be turned on when no hardware encoder opens.
node scripts/broadcaster-demo.js   # one local send plus a screenshot; needs a display and the Electron devDependency
```
