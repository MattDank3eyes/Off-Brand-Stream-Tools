use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::composite::{self, Sources};
use crate::frames::{FrameSlot, Picture};
use crate::model::{SourceKind, Studio};
use crate::session::{LiveSession, LiveSnapshot, VideoPush};

#[derive(Clone)]
pub struct ProgramBus {
    studio: Arc<Mutex<Studio>>,
    latest: Arc<Mutex<Arc<Vec<u8>>>>,
    preview: Arc<Mutex<Arc<Vec<u8>>>>,
    preview_generation: Arc<AtomicU64>,
    preview_cue: Arc<AtomicU64>,
    preview_from: Arc<Mutex<usize>>,
    preview_to: Arc<Mutex<usize>>,
    preview_playing: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    frames: Arc<AtomicU64>,
    rate_mark: Arc<Mutex<Instant>>,
    rate_frames: Arc<AtomicU64>,
    rate_fps: Arc<Mutex<f32>>,
    camera: FrameSlot,
    screen: FrameSlot,
    window: FrameSlot,
    game: FrameSlot,
    files: crate::media::FileBank,
    cutout: crate::media::CutoutSlot,
    live: Arc<Mutex<Option<LiveView>>>,
    commands: std::sync::mpsc::Sender<LiveCmd>,
    stop: Arc<AtomicBool>,
}

#[derive(Clone)]
struct LiveView {
    snapshot: Arc<Mutex<LiveSnapshot>>,
    push: VideoPush,
    mic_pcm: Arc<Mutex<Option<Arc<Mutex<Vec<i16>>>>>>,
    mic_mix: Arc<Mutex<(f32, bool, bool)>>,
    tap: Arc<dyn Fn() -> Option<std::sync::mpsc::Receiver<Vec<u8>>> + Send + Sync>,
}

enum LiveCmd {
    Start {
        studio: Studio,
        profile: std::path::PathBuf,
        record: bool,
    },
    StopStream { keep_recording: bool },
    StartRecord { profile: std::path::PathBuf },
    StopRecord { live: bool },
    Bitrate { dynamic: bool, kbps: u32 },
    Shutdown,
}

impl ProgramBus {
    pub fn start(
        studio: Studio,
        camera: FrameSlot,
        screen: FrameSlot,
        window: FrameSlot,
        game: FrameSlot,
        files: crate::media::FileBank,
        cutout: crate::media::CutoutSlot,
    ) -> Self {
        let (commands, inbox) = std::sync::mpsc::channel();
        let bus = Self {
            studio: Arc::new(Mutex::new(studio)),
            latest: Arc::new(Mutex::new(Arc::new(vec![
                0;
                (crate::CANVAS_W * crate::CANVAS_H * 4)
                    as usize
            ]))),
            preview: Arc::new(Mutex::new(Arc::new(vec![
                0;
                (crate::CANVAS_W * crate::CANVAS_H * 4)
                    as usize
            ]))),
            preview_generation: Arc::new(AtomicU64::new(0)),
            preview_cue: Arc::new(AtomicU64::new(0)),
            preview_from: Arc::new(Mutex::new(0)),
            preview_to: Arc::new(Mutex::new(0)),
            preview_playing: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU64::new(0)),
            frames: Arc::new(AtomicU64::new(0)),
            rate_mark: Arc::new(Mutex::new(Instant::now())),
            rate_frames: Arc::new(AtomicU64::new(0)),
            rate_fps: Arc::new(Mutex::new(0.0)),
            camera,
            screen,
            window,
            game,
            files,
            cutout,
            live: Arc::new(Mutex::new(None)),
            commands,
            stop: Arc::new(AtomicBool::new(false)),
        };
        let worker = bus.clone();
        thread::spawn(move || worker.run());
        let encoder = bus.clone();
        thread::spawn(move || encoder.encode_loop());
        let control = bus.clone();
        thread::spawn(move || control.control_loop(inbox));
        bus
    }

    fn control_loop(&self, inbox: std::sync::mpsc::Receiver<LiveCmd>) {
        let mut session: Option<LiveSession> = None;
        while !self.stop.load(Ordering::SeqCst) {
            match inbox.recv_timeout(Duration::from_millis(200)) {
                Ok(LiveCmd::Start { studio, profile, record }) => {
                    if let Some(mut old) = session.take() {
                        old.stop_all_bounded();
                    }
                    match LiveSession::start(&studio, &profile, record) {
                        Ok(started) => {
                            *started.published_snapshot().lock() = started.ui_snapshot();
                            *self.live.lock() = Some(view_of(&started));
                            session = Some(started);
                        }
                        Err(err) => {
                            let mut snap = LiveSnapshot::default();
                            snap.error = Some(crate::redact::redact(&err.to_string()));
                            *self.live.lock() = Some(LiveView {
                                snapshot: Arc::new(Mutex::new(snap)),
                                push: VideoPush::idle(),
                                mic_pcm: Arc::new(Mutex::new(None)),
                                mic_mix: Arc::new(Mutex::new((1.0, false, false))),
                                tap: Arc::new(|| None),
                            });
                        }
                    }
                }
                Ok(LiveCmd::StopStream { keep_recording }) => {
                    if let Some(live) = session.as_mut() {
                        if keep_recording {
                            live.stop_outputs();
                        } else {
                            live.stop_all_bounded();
                            session = None;
                            *self.live.lock() = None;
                        }
                    }
                }
                Ok(LiveCmd::StartRecord { profile }) => {
                    if let Some(live) = session.as_mut() {
                        let _ = live.start_recording(&profile);
                    }
                }
                Ok(LiveCmd::StopRecord { live }) => {
                    if let Some(current) = session.as_mut() {
                        current.stop_recording();
                        if !live {
                            current.stop_all_bounded();
                            session = None;
                            *self.live.lock() = None;
                        }
                    }
                }
                Ok(LiveCmd::Bitrate { dynamic, kbps }) => {
                    if let Some(live) = session.as_mut() {
                        live.set_dynamic_bitrate(dynamic);
                        live.set_target_kbps(kbps);
                    }
                }
                Ok(LiveCmd::Shutdown) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    if let Some(mut live) = session.take() {
                        live.stop_all_bounded();
                    }
                    *self.live.lock() = None;
                    return;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            }
            let studio = self.studio.lock().clone();
            if let Some(live) = session.as_mut() {
                live.maintain(&studio);
                *live.published_snapshot().lock() = live.ui_snapshot();
            }
        }
        if let Some(mut live) = session.take() {
            live.stop_all_bounded();
        }
    }

    fn encode_loop(&self) {
        let mut clock = FrameClock::new();
        while !self.stop.load(Ordering::SeqCst) {
            let studio = self.studio.lock().clone();
            let live = self.live.lock().clone();
            let fps = crate::encode::normalize_output_fps(studio.output_fps);
            if let Some(view) = live {
                let rgba = self.latest.lock().clone();
                view.push.write(&rgba);
            }
            clock.wait(fps);
        }
    }

    pub fn publish_studio(&self, studio: &Studio) {
        *self.studio.lock() = studio.clone();
    }

    pub fn post_start(&self, studio: Studio, profile: std::path::PathBuf, record: bool) {
        let _ = self.commands.send(LiveCmd::Start { studio, profile, record });
    }

    pub fn post_stop_stream(&self, keep_recording: bool) {
        let _ = self.commands.send(LiveCmd::StopStream { keep_recording });
    }

    pub fn post_start_record(&self, profile: std::path::PathBuf) {
        let _ = self.commands.send(LiveCmd::StartRecord { profile });
    }

    pub fn post_stop_record(&self, live: bool) {
        let _ = self.commands.send(LiveCmd::StopRecord { live });
    }

    pub fn post_bitrate(&self, dynamic: bool, kbps: u32) {
        let _ = self.commands.send(LiveCmd::Bitrate { dynamic, kbps });
    }

    pub fn live_snapshot(&self) -> Option<LiveSnapshot> {
        self.live.lock().as_ref().map(|view| view.snapshot.lock().clone())
    }

    pub fn live_active(&self) -> bool {
        self.live.lock().is_some()
    }

    pub fn attach_mic(&self, pcm: Arc<Mutex<Vec<i16>>>, volume: f32, muted: bool, master: bool) {
        if let Some(view) = self.live.lock().as_ref() {
            *view.mic_pcm.lock() = Some(pcm);
            *view.mic_mix.lock() = (volume, muted, master);
        }
    }

    pub fn add_tap(&self) -> Option<std::sync::mpsc::Receiver<Vec<u8>>> {
        self.live.lock().as_ref().and_then(|view| (view.tap)())
    }

    pub fn shutdown_live(&self) {
        let _ = self.commands.send(LiveCmd::Shutdown);
    }

    pub fn attach_live(&self, session: LiveSession) {
        *session.published_snapshot().lock() = session.ui_snapshot();
        *self.live.lock() = Some(view_of(&session));
        std::mem::forget(session);
    }

    pub fn live_session(&self) -> Option<LiveSnapshot> {
        self.live_snapshot()
    }

    pub fn latest(&self) -> (u64, Arc<Vec<u8>>) {
        (
            self.generation.load(Ordering::Relaxed),
            self.latest.lock().clone(),
        )
    }

    pub fn latest_preview(&self) -> (u64, Arc<Vec<u8>>) {
        (
            self.preview_generation.load(Ordering::Relaxed),
            self.preview.lock().clone(),
        )
    }

    pub fn play_preview(&self, from_scene: usize, to_scene: usize) {
        *self.preview_from.lock() = from_scene;
        *self.preview_to.lock() = to_scene;
        self.preview_playing.store(true, Ordering::SeqCst);
        self.preview_cue.fetch_add(1, Ordering::SeqCst);
    }

    pub fn preview_playing(&self) -> bool {
        self.preview_playing.load(Ordering::Relaxed)
    }

    pub fn fps(&self) -> f32 {
        let frames = self.frames.load(Ordering::Relaxed);
        let mut mark = self.rate_mark.lock();
        let elapsed = mark.elapsed().as_secs_f32();
        if elapsed >= 1.0 {
            let before = self.rate_frames.load(Ordering::Relaxed);
            let fps = frames.saturating_sub(before) as f32 / elapsed;
            *self.rate_fps.lock() = fps;
            self.rate_frames.store(frames, Ordering::Relaxed);
            *mark = Instant::now();
            return fps;
        }
        *self.rate_fps.lock()
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    fn run(&self) {
        let mut tick = 0u64;
        let mut clock = FrameClock::new();
        let mut last_stamp = 0u64;
        let mut last_camera: Option<Arc<Picture>> = None;
        let mut last_screen: Option<Arc<Picture>> = None;
        let mut last_window: Option<Arc<Picture>> = None;
        let mut last_game: Option<Arc<Picture>> = None;
        let mut last_files = 0u64;
        let mut last_cutout = 0u64;
        let mut have_frame = false;
        let mut shown_scene = 0usize;
        let mut from_scene = 0usize;
        let mut transition_frame = 0u32;
        let mut transition_frames = 0u32;
        let mut preview_frame = 0u32;
        let mut preview_frames = 0u32;
        let mut preview_seen = 0u64;
        let stinger_frames: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let mut stinger_loaded = String::new();
        while !self.stop.load(Ordering::SeqCst) {
            let studio = self.studio.lock().clone();
            let fps = crate::encode::normalize_output_fps(studio.output_fps);
            let stamp = layout_stamp(&studio);
            let program_index = if studio.studio_mode {
                studio.program_scene
            } else {
                studio.preview_scene
            }
            .min(studio.scenes.len().saturating_sub(1));
            if have_frame && program_index != shown_scene {
                from_scene = shown_scene;
                shown_scene = program_index;
                let kind = scene_transition(&studio, program_index);
                transition_frames = if kind != "cut" {
                    crate::transitions::frame_count(studio.transition_ms, fps)
                } else {
                    0
                };
                transition_frame = 0;
                if kind == "stinger" {
                    begin_stinger_load(&studio.stinger_path, &mut stinger_loaded, &stinger_frames);
                }
            } else if !have_frame {
                shown_scene = program_index;
            }
            let cue = self.preview_cue.load(Ordering::SeqCst);
            if cue != preview_seen {
                preview_seen = cue;
                let kind = studio.transition.as_str();
                preview_frames = if kind != "cut" {
                    crate::transitions::frame_count(studio.transition_ms, fps)
                } else {
                    0
                };
                preview_frame = 0;
                if preview_frames == 0 {
                    self.preview_playing.store(false, Ordering::SeqCst);
                }
                if kind == "stinger" {
                    begin_stinger_load(&studio.stinger_path, &mut stinger_loaded, &stinger_frames);
                }
            }
            let transitioning = transition_frames > 0 && transition_frame < transition_frames;
            let previewing = preview_frames > 0 && preview_frame < preview_frames;
            let animates = scene_animates(&studio) || transitioning || previewing || studio.studio_mode;
            let camera = self.camera.latest();
            let screen = self.screen.latest();
            let window = self.window.latest();
            let game = self.game.latest();
            let files = self.files.snapshot();
            let file_gen = self.files.generation();
            let cutout_gen = self.cutout.generation();
            let same = have_frame
                && stamp == last_stamp
                && !animates
                && file_gen == last_files
                && cutout_gen == last_cutout
                && same_pic(&camera, &last_camera)
                && same_pic(&screen, &last_screen)
                && same_pic(&window, &last_window)
                && same_pic(&game, &last_game);
            if same {
                self.frames.fetch_add(1, Ordering::Relaxed);
                clock.wait(fps);
                continue;
            }
            let cutout = self.cutout.get();
            let cutout_fn = move |rgba: &[u8], w: u32, h: u32, tightness: f32, smoothing: f32| {
                cutout.as_ref().and_then(|c| {
                    c.mask_rgba_tuned(rgba, w, h, crate::cutout::CutoutTune { tightness, smoothing }).ok()
                })
            };
            let sources = Sources {
                camera: camera.as_deref(),
                screen: screen.as_deref(),
                window: window.as_deref(),
                game: game.as_deref(),
                cutout: Some(&cutout_fn),
                files: Some(&files),
            };
            let to_scene = &studio.scenes[program_index];
            let mut frame = composite::render_scene(&studio, to_scene, tick, sources);
            if transitioning {
                let t = crate::transitions::progress_frames(transition_frame, transition_frames);
                let from = studio
                    .scenes
                    .get(from_scene)
                    .map(|scene| composite::render_scene(&studio, scene, tick, Sources {
                        camera: camera.as_deref(),
                        screen: screen.as_deref(),
                        window: window.as_deref(),
                        game: game.as_deref(),
                        cutout: Some(&cutout_fn),
                        files: Some(&files),
                    }))
                    .unwrap_or_else(composite::Frame::black);
                let kind = scene_transition(&studio, program_index);
                let loaded = stinger_frames.lock();
                let overlay = crate::transitions::stinger_frame(&loaded, t);
                frame.rgba = crate::transitions::blend(
                    kind,
                    &from.rgba,
                    &frame.rgba,
                    t,
                    studio.transition_color,
                    overlay,
                    studio.stinger_point,
                );
                transition_frame = transition_frame.saturating_add(1);
                if transition_frame >= transition_frames {
                    transition_frames = 0;
                }
            }
            let preview_index = studio
                .preview_scene
                .min(studio.scenes.len().saturating_sub(1));
            let preview = if previewing {
                let from_i = (*self.preview_from.lock()).min(studio.scenes.len().saturating_sub(1));
                let to_i = (*self.preview_to.lock()).min(studio.scenes.len().saturating_sub(1));
                let from = composite::render_scene(
                    &studio,
                    &studio.scenes[from_i],
                    tick,
                    Sources {
                        camera: camera.as_deref(),
                        screen: screen.as_deref(),
                        window: window.as_deref(),
                        game: game.as_deref(),
                        cutout: Some(&cutout_fn),
                        files: Some(&files),
                    },
                );
                let to = composite::render_scene(
                    &studio,
                    &studio.scenes[to_i],
                    tick,
                    Sources {
                        camera: camera.as_deref(),
                        screen: screen.as_deref(),
                        window: window.as_deref(),
                        game: game.as_deref(),
                        cutout: Some(&cutout_fn),
                        files: Some(&files),
                    },
                );
                let t = crate::transitions::progress_frames(preview_frame, preview_frames);
                let loaded = stinger_frames.lock();
                let overlay = crate::transitions::stinger_frame(&loaded, t);
                let rgba = crate::transitions::blend(
                    studio.transition.as_str(),
                    &from.rgba,
                    &to.rgba,
                    t,
                    studio.transition_color,
                    overlay,
                    studio.stinger_point,
                );
                preview_frame = preview_frame.saturating_add(1);
                if preview_frame >= preview_frames {
                    preview_frames = 0;
                    self.preview_playing.store(false, Ordering::SeqCst);
                }
                composite::Frame { rgba }
            } else if studio.studio_mode {
                composite::render_scene(
                    &studio,
                    &studio.scenes[preview_index],
                    tick,
                    Sources {
                        camera: camera.as_deref(),
                        screen: screen.as_deref(),
                        window: window.as_deref(),
                        game: game.as_deref(),
                        cutout: Some(&cutout_fn),
                        files: Some(&files),
                    },
                )
            } else {
                composite::Frame {
                    rgba: frame.rgba.clone(),
                }
            };
            tick = tick.wrapping_add(1);
            last_stamp = stamp;
            last_camera = camera;
            last_screen = screen;
            last_window = window;
            last_game = game;
            last_files = file_gen;
            last_cutout = cutout_gen;
            have_frame = true;
            *self.latest.lock() = Arc::new(frame.rgba);
            *self.preview.lock() = Arc::new(preview.rgba);
            self.generation.fetch_add(1, Ordering::Relaxed);
            self.preview_generation.fetch_add(1, Ordering::Relaxed);
            self.frames.fetch_add(1, Ordering::Relaxed);
            clock.wait(fps);
        }
    }
}

struct FrameClock {
    start: Instant,
    index: u64,
    fps: u32,
}

impl FrameClock {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            index: 0,
            fps: 0,
        }
    }

    fn wait(&mut self, fps: u32) {
        let fps = fps.max(1);
        if self.fps != fps {
            self.start = Instant::now();
            self.index = 0;
            self.fps = fps;
        }
        self.index = self.index.saturating_add(1);
        let target = self.start
            + Duration::from_nanos(self.index.saturating_mul(1_000_000_000) / u64::from(fps));
        let now = Instant::now();
        if target > now {
            thread::sleep(target - now);
        }
    }
}

fn view_of(session: &LiveSession) -> LiveView {
    let relay_tap = session.tap_hook();
    LiveView {
        snapshot: session.published_snapshot(),
        push: session.video_push(),
        mic_pcm: session.shared_mic(),
        mic_mix: session.shared_mix(),
        tap: relay_tap,
    }
}

fn begin_stinger_load(
    path: &str,
    loaded: &mut String,
    frames: &Arc<Mutex<Vec<Vec<u8>>>>,
) {
    if path.is_empty() || loaded == path {
        return;
    }
    *loaded = path.to_string();
    let path = path.to_string();
    let frames = frames.clone();
    thread::spawn(move || {
        let decoded = crate::transitions::load_stinger(&path).unwrap_or_default();
        *frames.lock() = decoded;
    });
}

fn scene_transition<'a>(studio: &'a crate::model::Studio, index: usize) -> &'a str {
    studio
        .scenes
        .get(index)
        .map(|scene| scene.transition.as_str())
        .filter(|kind| !kind.is_empty())
        .unwrap_or(studio.transition.as_str())
}

fn same_pic(a: &Option<Arc<Picture>>, b: &Option<Arc<Picture>>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => Arc::ptr_eq(a, b),
        _ => false,
    }
}

fn scene_animates(studio: &Studio) -> bool {
    studio
        .program()
        .sources
        .iter()
        .any(|src| src.visible && matches!(src.kind, SourceKind::Test | SourceKind::Media))
}

fn layout_stamp(studio: &Studio) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    let scene = studio.program();
    for src in &scene.sources {
        hash = hash.wrapping_mul(0x100000001b3);
        hash ^= src.x.to_bits() as u64;
        hash ^= (src.y.to_bits() as u64).rotate_left(11);
        hash ^= (src.w.to_bits() as u64).rotate_left(22);
        hash ^= (src.h.to_bits() as u64).rotate_left(33);
        hash ^= (src.opacity.to_bits() as u64).rotate_left(7);
        hash ^= src.visible as u64;
        hash ^= (src.locked as u64) << 1;
        hash ^= (src.cutout as u64) << 2;
        hash ^= (src.chroma as u64) << 3;
        hash ^= (src.edge_tightness.to_bits() as u64).rotate_left(5);
        hash ^= (src.smoothing.to_bits() as u64).rotate_left(15);
        hash ^= (src.kind as u8 as u64) << 8;
        hash ^= src.color.brightness.to_bits() as u64;
        hash ^= src.color.contrast.to_bits() as u64;
        hash ^= src.color.saturation.to_bits() as u64;
        hash ^= src.text.len() as u64;
        for byte in src.text.bytes().chain(src.url.bytes()).chain(src.device.bytes()) {
            hash = hash.wrapping_mul(0x100000001b3) ^ byte as u64;
        }
        hash ^= src.fill[0] as u64;
        hash ^= (src.fill[1] as u64) << 8;
        hash ^= (src.fill[2] as u64) << 16;
        hash ^= src.looping as u64;
    }
    hash ^= studio.alert_banner.len() as u64;
    hash ^= studio.dash_paint.alert.elapsed_ms as u64;
    for byte in studio
        .dash_paint
        .alert
        .theme
        .bytes()
        .chain(studio.dash_paint.alert.animation.bytes())
        .chain(studio.dash_paint.alert.visual.bytes())
        .chain(studio.alert_style.theme.bytes())
    {
        hash = hash.wrapping_mul(0x100000001b3) ^ byte as u64;
    }
    for widget in &studio.widgets {
        hash = hash.wrapping_mul(0x100000001b3) ^ widget.on as u64;
    }
    hash
}

impl Drop for ProgramBus {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn measure_composite_fps(frames: u32) -> f32 {
    let mut studio = Studio::default();
    studio.add_source(crate::model::SourceKind::Test);
    let start = Instant::now();
    for i in 0..frames {
        let _ = composite::render(&studio, i as u64, None, None);
    }
    let secs = start.elapsed().as_secs_f32().max(0.001);
    frames as f32 / secs
}

#[allow(dead_code)]
fn _keep_join(_: Option<JoinHandle<()>>, _: Option<&Picture>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SourceKind;

    fn bus_with(kind: SourceKind, fps: u32) -> (ProgramBus, Arc<AtomicBool>) {
        let mut studio = Studio::default();
        studio.add_source(kind);
        studio.output_fps = fps;
        let slot = FrameSlot::default();
        let stop = Arc::new(AtomicBool::new(false));
        let bus = ProgramBus::start(
            studio,
            slot.clone(),
            slot.clone(),
            slot.clone(),
            slot,
            crate::media::FileBank::default(),
            crate::media::CutoutSlot::default(),
        );
        (bus, stop)
    }

    fn wait_fps(bus: &ProgramBus) -> f32 {
        thread::sleep(Duration::from_millis(1200));
        let _ = bus.fps();
        thread::sleep(Duration::from_millis(1200));
        bus.fps()
    }

    #[test]
    fn held_program_frames_still_count_toward_fps() {
        let (bus, _stop) = bus_with(SourceKind::Color, 30);
        let fps = wait_fps(&bus);
        bus.stop();
        assert!(
            fps >= 24.0 && fps <= 36.0,
            "held program fps was {fps}, expected about 30"
        );
    }

    #[test]
    fn program_clock_runs_at_sixty_fps() {
        let (bus, _stop) = bus_with(SourceKind::Color, 60);
        let fps = wait_fps(&bus);
        bus.stop();
        assert!(
            fps >= 48.0 && fps <= 72.0,
            "program fps was {fps}, expected about 60"
        );
    }

    fn wait_program(bus: &ProgramBus, after: u64) -> (u64, Arc<Vec<u8>>) {
        let start = Instant::now();
        loop {
            let (generation, frame) = bus.latest();
            if generation > after {
                return (generation, frame);
            }
            if start.elapsed() > Duration::from_secs(20) {
                panic!("program frame did not advance past {after}");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn pixel(frame: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * width + x) * 4) as usize;
        [frame[i], frame[i + 1], frame[i + 2], frame[i + 3]]
    }

    fn near(a: [u8; 4], b: [u8; 4], slack: u8) -> bool {
        a.iter().zip(b.iter()).all(|(left, right)| left.abs_diff(*right) <= slack)
    }

    #[test]
    fn enabling_cutout_after_start_masks_the_camera() {
        let photo = std::path::PathBuf::from("testdata/person.jpg");
        assert!(photo.exists(), "testdata/person.jpg");
        let raw = std::process::Command::new(crate::encode::ffmpeg_bin())
            .args([
                "-hide_banner", "-loglevel", "error",
                "-i", photo.to_str().unwrap(),
                "-vf", "scale=-2:270",
                "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
            ])
            .output()
            .expect("decode person");
        let frame_h = 270u32;
        let frame_w = (raw.stdout.len() / 4 / frame_h as usize) as u32;
        assert_eq!(raw.stdout.len(), (frame_w * frame_h * 4) as usize);
        let mut studio = Studio::default();
        studio.dash_paint.hidden = true;
        studio.output_fps = 30;
        let index = studio.add_source(SourceKind::Camera);
        {
            let src = &mut studio.preview_mut().sources[index];
            src.x = 0.0;
            src.y = 0.0;
            src.w = frame_w as f32;
            src.h = frame_h as f32;
            src.cutout = false;
        }
        let camera = FrameSlot::default();
        camera.put(Picture::new(frame_w, frame_h, raw.stdout.clone()));
        let slot = FrameSlot::default();
        let cutout = crate::media::CutoutSlot::default();
        let bus = ProgramBus::start(
            studio.clone(),
            camera,
            slot.clone(),
            slot.clone(),
            slot,
            crate::media::FileBank::default(),
            cutout.clone(),
        );
        let canvas = [12, 10, 8, 255];
        let photo_bg = [
            raw.stdout[((12 * frame_w + 12) * 4) as usize],
            raw.stdout[((12 * frame_w + 12) * 4 + 1) as usize],
            raw.stdout[((12 * frame_w + 12) * 4 + 2) as usize],
            255,
        ];
        let mut seen = 0u64;
        let mut before = None;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(8) {
            let (generation, frame) = wait_program(&bus, seen);
            seen = generation;
            let corner = pixel(&frame, 1280, 12, 12);
            if near(corner, photo_bg, 12) {
                before = Some(frame);
                break;
            }
        }
        let before = before.expect("unmasked camera frame");
        let person_before = pixel(&before, 1280, frame_w / 2, 140);
        studio.preview_mut().sources[index].cutout = true;
        bus.publish_studio(&studio);
        let model = crate::cutout::Cutout::load().expect("cutout model");
        cutout.store(Some(Arc::new(model)));
        let mut masked = None;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            let (generation, frame) = wait_program(&bus, seen);
            seen = generation;
            let corner = pixel(&frame, 1280, 12, 12);
            if near(corner, canvas, 8) {
                masked = Some(frame);
                break;
            }
        }
        bus.stop();
        let masked = masked.expect("masked camera frame");
        let corner = pixel(&masked, 1280, 12, 12);
        let person_after = pixel(&masked, 1280, frame_w / 2, 140);
        assert!(near(corner, canvas, 8), "background {corner:?}");
        assert!(!near(corner, photo_bg, 12), "background still shows the photo");
        assert!(
            person_after[0].abs_diff(person_before[0]) < 40
                && person_after[1].abs_diff(person_before[1]) < 40
                && person_after[2].abs_diff(person_before[2]) < 40,
            "person {person_before:?} -> {person_after:?}"
        );
    }
}
