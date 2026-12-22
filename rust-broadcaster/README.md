# Off-Brand Studio (Rust)

Native rebuild of the Off-Brand Stream Tools desktop broadcaster.

## Stack

- **eframe / egui 0.38** with the wgpu renderer for the studio window
- **ffmpeg** for the one H.264 encode, recording copy, and destination remux
- A local TCP relay that copies that encode to every destination that is on

GStreamer was considered. ffmpeg stays because the current app already proved one-encode fan-out with it, CachyOS already expects ffmpeg on PATH, and this rebuild can keep the same CBR / NVENC / Rumble-solo rules.

## Run

```bash
cd rust-broadcaster
cargo test
cargo run --release
```

`--click-through DIR` walks the studio and writes screenshots. `--self-test` runs a short encode into local sink files.

## AppImage

```bash
bash rust-broadcaster/scripts/build-appimage.sh
```

CI uploads `obst-studio-linux-appimage`, `obst-studio-windows-x64`, and `obst-studio-macos`. This does not publish a GitHub release.

Scene transitions run in the shared compositor, so preview, stream, and recording see the same frames. Studio Mode keeps Preview and Program apart until Transition.
