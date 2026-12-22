//! Program clock. Composites once per output frame on a worker thread.
//! The UI uploads the latest picture. The encode writes that same picture.
//! Preview is a GPU texture upload, not a software raster of the studio chrome.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::composite::{self, Sources};
use crate::cutout::Cutout;
use crate::frames::{FrameSlot, Picture};
use crate::model::{SourceKind, Studio};
use crate::session::LiveSession;

#[derive(Clone)]
pub struct ProgramBus {
    studio: Arc<Mutex<Studio>>,
    latest: Arc<Mutex<Arc<Vec<u8>>>>,
    preview: Arc<Mutex<Arc<Vec<u8>>>>,
    generation: Arc<AtomicU64>,
    preview_generation: Arc<AtomicU64>,
    frames: Arc<AtomicU64>,
    stinger_frames: Arc<Mutex<Vec<Vec<u8>>>>,
    stinger_path: Arc<Mutex<String>>,
    started: Instant,
    camera: FrameSlot,
    screen: FrameSlot,
    window: FrameSlot,
    game: FrameSlot,
    cutout: Option<Arc<Cutout>>,
    live: Arc<Mutex<Option<LiveHandle>>>,
    stop: Arc<AtomicBool>,
}

struct LiveHandle {
    session: Arc<Mutex<LiveSession>>,
}

impl ProgramBus {
    pub fn start(
        studio: Studio,
        camera: FrameSlot,
        screen: FrameSlot,
        window: FrameSlot,
        game: FrameSlot,
        cutout: Option<Arc<Cutout>>,
    ) -> Self {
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
            generation: Arc::new(AtomicU64::new(0)),
            preview_generation: Arc::new(AtomicU64::new(0)),
            frames: Arc::new(AtomicU64::new(0)),
            stinger_frames: Arc::new(Mutex::new(Vec::new())),
            stinger_path: Arc::new(Mutex::new(String::new())),
            started: Instant::now(),
            camera,
            screen,
            window,
            game,
            cutout,
            live: Arc::new(Mutex::new(None)),
            stop: Arc::new(AtomicBool::new(false)),
        };
        let worker = bus.clone();
        thread::spawn(move || worker.run());
        let encoder = bus.clone();
        thread::spawn(move || encoder.encode_loop());
        bus
    }

    fn encode_loop(&self) {
        let mut next = Instant::now();
        while !self.stop.load(Ordering::SeqCst) {
            let studio = self.studio.lock().clone();
            let live = self
                .live
                .lock()
                .as_ref()
                .map(|handle| handle.session.clone());
            let fps = live
                .as_ref()
                .map(|session| session.lock().profile.fps)
                .unwrap_or(if studio.output_fps == 60 { 60 } else { 30 });
            if let Some(session) = live {
                let rgba = self.latest.lock().clone();
                let push = session.lock().video_push();
                push.write(&rgba);
            }
            next += Duration::from_secs_f32(1.0 / fps as f32);
            let now = Instant::now();
            if next > now {
                thread::sleep(next - now);
            } else {
                next = now;
            }
        }
    }

    pub fn publish_studio(&self, studio: &Studio) {
        *self.studio.lock() = studio.clone();
    }

    pub fn attach_live(&self, session: LiveSession) {
        *self.live.lock() = Some(LiveHandle {
            session: Arc::new(Mutex::new(session)),
        });
    }

    pub fn live_session(&self) -> Option<Arc<Mutex<LiveSession>>> {
        self.live.lock().as_ref().map(|h| h.session.clone())
    }

    pub fn take_live(&self) -> Option<LiveSession> {
        let handle = self.live.lock().take()?;
        match Arc::try_unwrap(handle.session) {
            Ok(mutex) => Some(mutex.into_inner()),
            Err(shared) => {
                shared.lock().stop_all();
                None
            }
        }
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

    pub fn fps(&self) -> f32 {
        let secs = self.started.elapsed().as_secs_f32().max(0.001);
        self.frames.load(Ordering::Relaxed) as f32 / secs
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    fn run(&self) {
        let mut tick = 0u64;
        let mut mark = Instant::now();
        let mut last_stamp = 0u64;
        let mut last_camera: Option<Arc<Picture>> = None;
        let mut last_screen: Option<Arc<Picture>> = None;
        let mut last_window: Option<Arc<Picture>> = None;
        let mut last_game: Option<Arc<Picture>> = None;
        let mut have_frame = false;
        while !self.stop.load(Ordering::SeqCst) {
            let mut studio = self.studio.lock().clone();
            studio.arm_transition_ticks(tick.max(1));
            studio.finish_finished_transitions(tick.max(1));
            {
                let mut live = self.studio.lock();
                live.arm_transition_ticks(tick.max(1));
                live.finish_finished_transitions(tick.max(1));
                let dt = if live.output_fps == 60 { 16 } else { 33 };
                live.tick_countdown(dt);
            }
            studio = self.studio.lock().clone();
            self.ensure_stinger(&studio.stinger_path);
            let fps = if studio.output_fps == 60 { 60 } else { 30 };
            let stamp = layout_stamp(&studio);
            let animates = scene_animates(&studio);
            let camera = self.camera.latest();
            let screen = self.screen.latest();
            let window = self.window.latest();
            let game = self.game.latest();
            let same = have_frame
                && stamp == last_stamp
                && !animates
                && same_pic(&camera, &last_camera)
                && same_pic(&screen, &last_screen)
                && same_pic(&window, &last_window)
                && same_pic(&game, &last_game);
            let budget = Duration::from_secs_f32(1.0 / fps as f32);
            if same {
                let spent = mark.elapsed();
                if spent < budget {
                    thread::sleep(budget - spent);
                }
                mark = Instant::now();
                continue;
            }
            let cutout = self.cutout.clone();
            let cutout_fn = move |rgba: &[u8], w: u32, h: u32| {
                cutout.as_ref().and_then(|c| c.mask_rgba(rgba, w, h).ok())
            };
            let sources = Sources {
                camera: camera.as_deref(),
                screen: screen.as_deref(),
                window: window.as_deref(),
                game: game.as_deref(),
                cutout: Some(&cutout_fn),
            };
            let stinger = self.stinger_frame(&studio, tick);
            let frame = composite::render_program(&studio, tick, sources, stinger.as_deref());
            let preview = composite::render_preview(
                &studio,
                tick,
                Sources {
                    camera: camera.as_deref(),
                    screen: screen.as_deref(),
                    window: window.as_deref(),
                    game: game.as_deref(),
                    cutout: Some(&cutout_fn),
                },
                stinger.as_deref(),
            );
            tick = tick.wrapping_add(1);
            last_stamp = stamp;
            last_camera = camera;
            last_screen = screen;
            last_window = window;
            last_game = game;
            have_frame = true;
            *self.latest.lock() = Arc::new(frame.rgba);
            *self.preview.lock() = Arc::new(preview.rgba);
            self.generation.fetch_add(1, Ordering::Relaxed);
            self.preview_generation.fetch_add(1, Ordering::Relaxed);
            self.frames.fetch_add(1, Ordering::Relaxed);
            let spent = mark.elapsed();
            if spent < budget {
                thread::sleep(budget - spent);
            }
            mark = Instant::now();
        }
    }
}

fn same_pic(a: &Option<Arc<Picture>>, b: &Option<Arc<Picture>>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => Arc::ptr_eq(a, b),
        _ => false,
    }
}

fn scene_animates(studio: &Studio) -> bool {
    studio.transition_run.is_some()
        || studio.preview_run.is_some()
        || studio.countdown_left_ms > 0
        || studio.scenes.iter().any(|scene| {
            scene
                .sources
                .iter()
                .any(|src| src.visible && src.kind == SourceKind::Test)
        })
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
        hash ^= (src.kind as u8 as u64) << 8;
        hash ^= src.color.brightness.to_bits() as u64;
        hash ^= src.color.contrast.to_bits() as u64;
        hash ^= src.color.saturation.to_bits() as u64;
        hash ^= src.text.len() as u64;
    }
    hash ^= studio.alert_banner.len() as u64;
    for widget in &studio.widgets {
        hash = hash.wrapping_mul(0x100000001b3) ^ widget.on as u64;
    }
    hash ^= studio.transition_run.as_ref().map(|r| r.started_tick).unwrap_or(0);
    hash ^= studio.preview_run.as_ref().map(|r| r.started_tick).unwrap_or(0);
    hash ^= studio.countdown_left_ms as u64;
    hash ^= studio.portrait_guides as u64;
    hash ^= studio.preview_scene as u64;
    hash ^= studio.program_scene as u64;
    hash
}

impl ProgramBus {
    fn ensure_stinger(&self, path: &str) {
        if path.is_empty() {
            self.stinger_frames.lock().clear();
            self.stinger_path.lock().clear();
            return;
        }
        if *self.stinger_path.lock() == path && !self.stinger_frames.lock().is_empty() {
            return;
        }
        if let Ok(frames) = crate::transitions::decode_stinger(std::path::Path::new(path)) {
            *self.stinger_frames.lock() = frames;
            *self.stinger_path.lock() = path.to_string();
        }
    }

    fn stinger_frame(&self, studio: &Studio, tick: u64) -> Option<Vec<u8>> {
        let run = studio.transition_run.as_ref().or(studio.preview_run.as_ref())?;
        if run.kind != crate::transitions::TransitionKind::Stinger {
            return None;
        }
        let frames = self.stinger_frames.lock();
        if frames.is_empty() {
            return None;
        }
        let start = if run.started_tick == 0 { tick } else { run.started_tick };
        let frame = tick.saturating_sub(start) as usize;
        let idx = frame.min(frames.len() - 1);
        Some(frames[idx].clone())
    }
}

impl Drop for ProgramBus {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Measure compositor throughput without a window. Used by tests and `--fps-test`.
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
