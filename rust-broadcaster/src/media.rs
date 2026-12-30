use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;

use crate::capture;
use crate::cutout::Cutout;
use crate::encode::ffmpeg_bin;
use crate::frames::{FrameSlot, Picture};
use crate::game;
use crate::model::{SourceKind, Studio};
use crate::portal::CastHandle;
use crate::source_props::CastSide;

#[derive(Clone, Default)]
pub struct CutoutSlot {
    inner: Arc<parking_lot::RwLock<Option<Arc<Cutout>>>>,
    generation: Arc<AtomicU64>,
}

impl CutoutSlot {
    pub fn get(&self) -> Option<Arc<Cutout>> {
        self.inner.read().clone()
    }

    pub fn is_some(&self) -> bool {
        self.inner.read().is_some()
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn store(&self, next: Option<Arc<Cutout>>) {
        let mut inner = self.inner.write();
        let same = match (inner.as_ref(), next.as_ref()) {
            (None, None) => true,
            (Some(current), Some(next)) => Arc::ptr_eq(current, next),
            _ => false,
        };
        if same {
            return;
        }
        *inner = next;
        drop(inner);
        self.generation.fetch_add(1, Ordering::SeqCst);
    }
}

#[derive(Clone, Default)]
pub struct FileBank {
    inner: Arc<parking_lot::Mutex<HashMap<String, Arc<Picture>>>>,
    generation: Arc<AtomicU64>,
}

impl FileBank {
    pub fn snapshot(&self) -> HashMap<String, Arc<Picture>> {
        self.inner.lock().clone()
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub(crate) fn put(&self, id: &str, picture: Picture) {
        let mut inner = self.inner.lock();
        if inner.get(id).is_some_and(|current| current.rgba == picture.rgba && current.width == picture.width && current.height == picture.height) {
            return;
        }
        inner.insert(id.to_string(), Arc::new(picture));
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    pub(crate) fn remove(&self, id: &str) {
        if self.inner.lock().remove(id).is_some() {
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
    }
}

struct MediaPlay {
    path: String,
    looping: bool,
    paused: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
}

struct BrowserLoad {
    url: String,
    reload: u64,
}

pub struct MediaHub {
    pub camera: FrameSlot,
    pub screen: FrameSlot,
    pub window: FrameSlot,
    pub game: FrameSlot,
    pub files: FileBank,
    stop: Arc<AtomicBool>,
    camera_stop: Arc<AtomicBool>,
    camera_started: bool,
    camera_device: String,
    screen_cast: Option<CastHandle>,
    window_cast: Option<CastHandle>,
    screen_declined: bool,
    window_declined: bool,
    screen_restart: bool,
    window_restart: bool,
    screen_stop_at: Option<std::time::Instant>,
    window_stop_at: Option<std::time::Instant>,
    screen_note: Arc<parking_lot::Mutex<String>>,
    window_note: Arc<parking_lot::Mutex<String>>,
    plays: HashMap<String, MediaPlay>,
    browsers: HashMap<String, BrowserLoad>,
    browser_reload: HashMap<String, u64>,
    browser_sources: crate::browser_source::BrowserSourceHost,
    images: HashMap<String, String>,
    pub note: String,
    pub cutout: CutoutSlot,
    pub cutout_note: String,
}

impl MediaHub {
    pub fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let game = FrameSlot::default();
        game::listen(game.clone(), stop.clone());
        let (cutout, cutout_note) = (CutoutSlot::default(), "Background removal loads when a camera source turns it on.".into());
        Self {
            camera: FrameSlot::default(),
            screen: FrameSlot::default(),
            window: FrameSlot::default(),
            game,
            files: FileBank::default(),
            stop,
            camera_stop: Arc::new(AtomicBool::new(false)),
            camera_started: false,
            camera_device: String::new(),
            screen_cast: None,
            window_cast: None,
            screen_declined: false,
            window_declined: false,
            screen_restart: false,
            window_restart: false,
            screen_stop_at: None,
            window_stop_at: None,
            screen_note: Arc::new(parking_lot::Mutex::new(String::new())),
            window_note: Arc::new(parking_lot::Mutex::new(String::new())),
            plays: HashMap::new(),
            browsers: HashMap::new(),
            browser_reload: HashMap::new(),
            browser_sources: crate::browser_source::BrowserSourceHost::default(),
            images: HashMap::new(),
            note: String::new(),
            cutout,
            cutout_note,
        }
    }

    pub fn sync(&mut self, studio: &Studio) {
        self.sync_camera(studio);
        let wants_screen = visible_kind(studio, SourceKind::Screen);
        let wants_window = visible_kind(studio, SourceKind::Window) || visible_kind(studio, SourceKind::Game);
        self.reconcile(CastSide::Screen, wants_screen);
        self.reconcile(CastSide::Window, wants_window);
        self.sync_cutout(studio);
        self.sync_files(studio);
        let screen_note = self.screen_note.lock().clone();
        let window_note = self.window_note.lock().clone();
        if !window_note.is_empty() {
            self.note = window_note;
        } else if !screen_note.is_empty() {
            self.note = screen_note;
        }
    }

    fn sync_cutout(&mut self, studio: &Studio) {
        let wanted = studio.scenes.iter().any(|scene| {
            scene.sources.iter().any(|src| src.cutout && matches!(src.kind, SourceKind::Camera))
        });
        if !wanted {
            self.cutout.store(None);
            self.cutout_note = "Background removal is off.".into();
            return;
        }
        if self.cutout.is_some() {
            return;
        }
        match Cutout::load() {
            Ok(cutout) => {
                self.cutout_note = format!("Background removal is using the selfie multiclass model ({}).", cutout.provider);
                self.cutout.store(Some(std::sync::Arc::new(cutout)));
            }
            Err(err) => {
                self.cutout.store(None);
                self.cutout_note = format!("Background removal is off because the selfie multiclass model did not load. The camera stays fully visible. {err}");
            }
        }
    }

    fn reconcile(&mut self, side: CastSide, wants: bool) {
        let (cast, declined, restart, stop_at, note) = match side {
            CastSide::Screen => (
                &mut self.screen_cast,
                &mut self.screen_declined,
                &mut self.screen_restart,
                &mut self.screen_stop_at,
                &self.screen_note,
            ),
            CastSide::Window => (
                &mut self.window_cast,
                &mut self.window_declined,
                &mut self.window_restart,
                &mut self.window_stop_at,
                &self.window_note,
            ),
        };
        if !wants {
            if let Some(handle) = cast.as_mut() {
                handle.request_stop();
                if handle.poll_join() {
                    *cast = None;
                    *declined = false;
                    *restart = false;
                    note.lock().clear();
                }
            } else {
                *declined = false;
                *restart = false;
            }
            return;
        }
        if *restart {
            if let Some(handle) = cast.as_mut() {
                handle.request_stop();
                let timed_out = stop_at
                    .map(|started| started.elapsed() >= std::time::Duration::from_millis(500))
                    .unwrap_or(true);
                if handle.poll_join() || timed_out {
                    *cast = None;
                } else {
                    return;
                }
            }
            *declined = false;
            *restart = false;
            *stop_at = None;
        } else if let Some(handle) = cast.as_mut() {
            if handle.poll_join() {
                let message = note.lock().clone();
                *cast = None;
                *declined = true;
                if message.is_empty() {
                    *note.lock() = match side {
                        CastSide::Screen => "Screen capture stopped.".into(),
                        CastSide::Window => "Window capture stopped.".into(),
                    };
                }
            }
            return;
        }
        if *declined {
            return;
        }
        let started = match side {
            CastSide::Screen => capture::start_screen(self.screen.clone(), self.screen_note.clone()),
            CastSide::Window => capture::start_window(self.window.clone(), self.window_note.clone()),
        };
        match started {
            Ok(handle) => {
                *cast = Some(handle);
                self.note = match side {
                    CastSide::Screen => "Waiting for the screen picker.".into(),
                    CastSide::Window => "Waiting for the window picker.".into(),
                };
            }
            Err(err) => {
                *declined = true;
                self.note = err;
            }
        }
    }

    pub fn camera_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.camera.latest()
    }

    pub fn screen_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.screen.latest()
    }

    pub fn window_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.window.latest()
    }

    pub fn game_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.game.latest()
    }

    pub fn use_test_camera(&mut self) {
        if self.camera_started {
            return;
        }
        self.camera_started = true;
        match capture::start_generated(self.camera.clone(), self.camera_stop.clone()) {
            Ok(()) => self.note = "Test camera is feeding the same frame slot as V4L2.".into(),
            Err(err) => self.note = err,
        }
    }

    pub fn reselect(&mut self, side: CastSide) {
        self.halt(side, false);
        match side {
            CastSide::Screen => {
                self.screen_restart = true;
                self.screen_stop_at = Some(std::time::Instant::now());
                *self.screen_note.lock() = "Waiting for the screen picker.".into();
            }
            CastSide::Window => {
                self.window_restart = true;
                self.window_stop_at = Some(std::time::Instant::now());
                *self.window_note.lock() = "Waiting for the window picker.".into();
            }
        }
    }

    pub fn reselect_pending(&self, side: CastSide) -> bool {
        match side {
            CastSide::Screen => self.screen_restart && !self.screen_declined,
            CastSide::Window => self.window_restart && !self.window_declined,
        }
    }

    pub fn stop_capture(&mut self, side: CastSide) {
        self.halt(side, true);
        let note = match side {
            CastSide::Screen => &self.screen_note,
            CastSide::Window => &self.window_note,
        };
        *note.lock() = match side {
            CastSide::Screen => "Screen capture stopped.".into(),
            CastSide::Window => "Window capture stopped.".into(),
        };
    }

    pub fn capture_status(&self, kind: SourceKind) -> String {
        let side = match kind {
            SourceKind::Screen => CastSide::Screen,
            SourceKind::Window | SourceKind::Game => CastSide::Window,
            _ => return String::new(),
        };
        let (cast, declined, note, slot) = match side {
            CastSide::Screen => (&self.screen_cast, self.screen_declined, &self.screen_note, &self.screen),
            CastSide::Window => (&self.window_cast, self.window_declined, &self.window_note, &self.window),
        };
        if kind == SourceKind::Game {
            if let Some(picture) = self.game.latest() {
                return format!("Game hook {}×{}.", picture.width, picture.height);
            }
        }
        if let Some(picture) = slot.latest() {
            return format!("Capturing {}×{}.", picture.width, picture.height);
        }
        let message = note.lock().clone();
        if !message.is_empty() {
            return message;
        }
        if cast.is_some() {
            return "Waiting for the picker.".into();
        }
        if declined {
            return "Capture is stopped.".into();
        }
        "Capture is idle.".into()
    }

    pub fn camera_status(&self) -> String {
        if let Some(picture) = self.camera.latest() {
            format!("Camera {}×{}.", picture.width, picture.height)
        } else if self.note.is_empty() {
            "No camera frame.".into()
        } else {
            self.note.clone()
        }
    }

    pub fn media_playing(&self, id: &str) -> bool {
        self.plays
            .get(id)
            .map(|play| !play.paused.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    pub fn media_play(&mut self, id: &str) {
        if let Some(play) = self.plays.get(id) {
            play.paused.store(false, Ordering::SeqCst);
        }
    }

    pub fn media_pause(&mut self, id: &str) {
        if let Some(play) = self.plays.get(id) {
            play.paused.store(true, Ordering::SeqCst);
        }
    }

    pub fn media_restart(&mut self, id: &str) {
        if let Some(play) = self.plays.remove(id) {
            play.stop.store(true, Ordering::SeqCst);
        }
        self.files.remove(id);
    }

    pub fn reload_browser(&mut self, id: &str) {
        let next = self.browser_reload.get(id).copied().unwrap_or(0) + 1;
        self.browser_reload.insert(id.to_string(), next);
        self.browsers.remove(id);
        self.browser_sources.reload(id);
        self.files.put(
            id,
            crate::browser_source::transparent_picture(64, 36),
        );
    }

    pub fn clear_file(&mut self, id: &str) {
        self.images.remove(id);
        if let Some(play) = self.plays.remove(id) {
            play.stop.store(true, Ordering::SeqCst);
        }
        self.files.remove(id);
    }

    fn halt(&mut self, side: CastSide, declined: bool) {
        let (cast, flag, slot) = match side {
            CastSide::Screen => (&mut self.screen_cast, &mut self.screen_declined, &self.screen),
            CastSide::Window => (&mut self.window_cast, &mut self.window_declined, &self.window),
        };
        if let Some(handle) = cast.as_mut() {
            handle.request_stop();
        }
        *flag = declined;
        slot.clear();
    }

    fn sync_camera(&mut self, studio: &Studio) {
        let device = studio.scenes.iter().find_map(|scene| {
            scene.sources.iter().find(|source| {
                matches!(source.kind, SourceKind::Camera | SourceKind::Capture) && source.visible
            })
        });
        let Some(source) = device else {
            if self.camera_started {
                self.camera_stop.store(true, Ordering::SeqCst);
                self.camera_stop = Arc::new(AtomicBool::new(false));
                self.camera_started = false;
                self.camera_device.clear();
                self.camera.clear();
            }
            return;
        };
        let wanted = source.device.clone();
        if self.camera_started && wanted == self.camera_device {
            return;
        }
        if self.camera_started {
            self.camera_stop.store(true, Ordering::SeqCst);
            self.camera_stop = Arc::new(AtomicBool::new(false));
            self.camera.clear();
        }
        self.camera_started = true;
        self.camera_device = wanted.clone();
        let force_test = std::env::var("OBST_TEST_CAMERA").ok().as_deref() == Some("1");
        if force_test {
            match capture::start_generated(self.camera.clone(), self.camera_stop.clone()) {
                Ok(()) => self.note = "Test camera is feeding the same frame slot as V4L2.".into(),
                Err(err) => self.note = err,
            }
            return;
        }
        let chosen = if wanted.is_empty() {
            capture::preferred_camera()
        } else {
            capture::list_v4l2().into_iter().find(|device| device.path == wanted)
        };
        match chosen {
            Some(device) => match capture::start_v4l2(&device.path, self.camera.clone(), self.camera_stop.clone()) {
                Ok(()) => self.note = format!("Camera {}", device.label),
                Err(err) => self.note = err,
            },
            None => self.note = "No V4L2 camera is present.".into(),
        }
    }

    fn sync_files(&mut self, studio: &Studio) {
        let mut live = Vec::new();
        let mut browsers = Vec::new();
        for scene in &studio.scenes {
            for source in &scene.sources {
                if !matches!(
                    source.kind,
                    SourceKind::Image | SourceKind::Media | SourceKind::Browser | SourceKind::Cohost
                ) {
                    continue;
                }
                live.push(source.id.clone());
                match source.kind {
                    SourceKind::Image | SourceKind::Cohost => self.sync_image(source),
                    SourceKind::Media => self.sync_media(source),
                    SourceKind::Browser => {
                        if source.visible {
                            browsers.push(source.clone());
                        }
                        self.sync_browser(source);
                    }
                    _ => {}
                }
            }
        }
        let html: Vec<(String, String, u32, u32, u64)> = browsers
            .iter()
            .filter(|source| {
                !source.url.is_empty()
                    && !crate::browser_source::browser_url_is_direct_image(&source.url)
            })
            .map(|source| {
                (
                    source.id.clone(),
                    source.url.clone(),
                    source.w.max(8.0) as u32,
                    source.h.max(8.0) as u32,
                    self.browser_reload.get(&source.id).copied().unwrap_or(0),
                )
            })
            .collect();
        self.browser_sources.sync(&html, &self.files);
        self.images.retain(|id, _| live.iter().any(|live_id| live_id == id));
        let stale: Vec<String> = self
            .plays
            .keys()
            .filter(|id| !live.iter().any(|live_id| live_id == *id))
            .cloned()
            .collect();
        for id in stale {
            if let Some(play) = self.plays.remove(&id) {
                play.stop.store(true, Ordering::SeqCst);
            }
            self.files.remove(&id);
        }
    }

    fn sync_image(&mut self, source: &crate::model::Source) {
        if source.url.is_empty() {
            self.images.remove(&source.id);
            self.files.remove(&source.id);
            return;
        }
        if self.images.get(&source.id) == Some(&source.url) {
            return;
        }
        self.images.insert(source.id.clone(), source.url.clone());
        match decode_still(&source.url) {
            Ok(picture) => self.files.put(&source.id, picture),
            Err(err) => {
                self.files.remove(&source.id);
                self.note = err;
            }
        }
    }

    fn sync_media(&mut self, source: &crate::model::Source) {
        if source.url.is_empty() {
            if let Some(play) = self.plays.remove(&source.id) {
                play.stop.store(true, Ordering::SeqCst);
            }
            self.files.remove(&source.id);
            return;
        }
        let same = self.plays.get(&source.id).is_some_and(|play| {
            play.path == source.url && play.looping == source.looping
        });
        if same {
            return;
        }
        if let Some(play) = self.plays.remove(&source.id) {
            play.stop.store(true, Ordering::SeqCst);
        }
        let stop = Arc::new(AtomicBool::new(false));
        let paused = Arc::new(AtomicBool::new(false));
        start_media(
            source.url.clone(),
            source.looping,
            self.files.clone(),
            source.id.clone(),
            stop.clone(),
            paused.clone(),
        );
        self.plays.insert(
            source.id.clone(),
            MediaPlay {
                path: source.url.clone(),
                looping: source.looping,
                paused,
                stop,
            },
        );
    }

    fn sync_browser(&mut self, source: &crate::model::Source) {
        let reload = self.browser_reload.get(&source.id).copied().unwrap_or(0);
        let same = self.browsers.get(&source.id).is_some_and(|load| load.url == source.url && load.reload == reload);
        if same {
            return;
        }
        self.browsers.insert(
            source.id.clone(),
            BrowserLoad {
                url: source.url.clone(),
                reload,
            },
        );
        if source.url.is_empty() || !source.visible {
            self.files.remove(&source.id);
            return;
        }
        if crate::browser_source::browser_url_is_direct_image(&source.url) {
            load_browser(self.files.clone(), source.id.clone(), source.url.clone());
            return;
        }
        if !self.files.snapshot().contains_key(&source.id) {
            self.files.put(
                &source.id,
                crate::browser_source::transparent_picture(
                    source.w.max(8.0) as u32,
                    source.h.max(8.0) as u32,
                ),
            );
        }
    }
}


fn visible_kind(studio: &Studio, kind: SourceKind) -> bool {
    studio.scenes.iter().any(|scene| scene.sources.iter().any(|source| source.kind == kind && source.visible))
}

impl MediaHub {
    pub fn shutdown(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.camera_stop.store(true, Ordering::SeqCst);
        for play in self.plays.values() {
            play.stop.store(true, Ordering::SeqCst);
        }
        if let Some(cast) = self.screen_cast.take() {
            cast.stop_and_wait();
        }
        if let Some(cast) = self.window_cast.take() {
            cast.stop_and_wait();
        }
    }
}

impl Drop for MediaHub {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn decode_still(path: &str) -> Result<Picture, String> {
    if path.to_ascii_lowercase().ends_with(".png") {
        let bytes = std::fs::read(path).map_err(|err| format!("Could not read {path}: {err}"))?;
        let image = image::load_from_memory(&bytes)
            .map_err(|err| format!("Could not decode {path}: {err}"))?
            .to_rgba8();
        return Ok(Picture::new(image.width(), image.height(), image.into_raw()));
    }
    decode_with_ffmpeg(path)
}

fn decode_with_ffmpeg(path: &str) -> Result<Picture, String> {
    let (width, height) = crate::encode::video_size(path)?;
    if width == 0 || height == 0 {
        return Err(format!("Could not read the size of {path}."));
    }
    let mut child = Command::new(ffmpeg_bin())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            path,
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("ffmpeg failed: {err}"))?;
    let mut rgba = Vec::new();
    let read = child
        .stdout
        .take()
        .ok_or_else(|| "ffmpeg stdout missing".to_string())
        .and_then(|mut stdout| {
            stdout
                .read_to_end(&mut rgba)
                .map_err(|err| format!("Could not read {path}: {err}"))
        });
    if read.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    read?;
    if rgba.len() < (width * height * 4) as usize {
        return Err(format!("Could not decode {path}."));
    }
    rgba.truncate((width * height * 4) as usize);
    Ok(Picture::new(width, height, rgba))
}

fn start_media(
    path: String,
    looping: bool,
    files: FileBank,
    id: String,
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        let mut args = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-re".into(),
        ];
        if looping {
            args.extend(["-stream_loop".into(), "-1".into()]);
        }
        args.extend([
            "-i".into(),
            path,
            "-vf".into(),
            format!("scale={}:{}", crate::CANVAS_W, crate::CANVAS_H),
            "-f".into(),
            "rawvideo".into(),
            "-pix_fmt".into(),
            "rgba".into(),
            "pipe:1".into(),
        ]);
        let Ok(mut child) = Command::new(ffmpeg_bin())
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        else {
            return;
        };
        let Some(mut stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return;
        };
        let frame_len = (crate::CANVAS_W * crate::CANVAS_H * 4) as usize;
        let mut buf = vec![0u8; frame_len];
        while !stop.load(Ordering::SeqCst) {
            if stdout.read_exact(&mut buf).is_err() {
                break;
            }
            if !paused.load(Ordering::SeqCst) {
                files.put(&id, Picture::new(crate::CANVAS_W, crate::CANVAS_H, buf.clone()));
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

fn load_browser(files: FileBank, id: String, url: String) {
    thread::spawn(move || {
        let fetched = ureq::get(&url).timeout(std::time::Duration::from_secs(8)).call();
        let Ok(response) = fetched else { return };
        let content_type = response.content_type().to_string();
        let mut bytes = Vec::new();
        if response.into_reader().read_to_end(&mut bytes).is_err() {
            return;
        }
        if content_type.starts_with("image/") || looks_like_image(&bytes) {
            if let Ok(image) = image::load_from_memory(&bytes) {
                let rgba = image.to_rgba8();
                files.put(&id, Picture::new(rgba.width(), rgba.height(), rgba.into_raw()));
            }
            return;
        }
        files.put(&id, crate::browser_source::transparent_picture(64, 36));
    });
}

fn looks_like_image(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G'])
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(b"RIFF")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_and_window_are_requested_independently() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Screen);
        studio.add_source(SourceKind::Window);
        assert!(visible_kind(&studio, SourceKind::Screen));
        assert!(visible_kind(&studio, SourceKind::Window));
        studio.preview_mut().sources[0].visible = false;
        assert!(!visible_kind(&studio, SourceKind::Screen));
        assert!(visible_kind(&studio, SourceKind::Window));
    }

    #[test]
    fn browser_html_urls_do_not_paint_a_solid_placeholder() {
        assert!(!crate::browser_source::browser_url_is_direct_image(
            "https://www.antislave.com/overlay/demo"
        ));
        let picture = crate::browser_source::transparent_picture(32, 18);
        assert!(picture.rgba.chunks_exact(4).all(|px| px == [0, 0, 0, 0]));
    }

    #[test]
    fn repeated_reselect_always_clears_the_cancel_guard() {
        let mut hub = MediaHub::start();
        hub.screen_declined = true;
        hub.window_declined = true;
        for _ in 0..3 {
            hub.reselect(CastSide::Screen);
            hub.reselect(CastSide::Window);
            assert!(hub.reselect_pending(CastSide::Screen));
            assert!(hub.reselect_pending(CastSide::Window));
            assert!(!hub.screen_declined);
            assert!(!hub.window_declined);
        }
    }

    #[test]
    fn a_png_still_decodes_to_rgba() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("still.png");
        let mut png = Vec::new();
        let image = image::RgbaImage::from_pixel(4, 2, image::Rgba([10, 200, 30, 255]));
        image.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        std::fs::write(&path, png).unwrap();
        let picture = decode_still(path.to_str().unwrap()).unwrap();
        assert_eq!(picture.width, 4);
        assert_eq!(picture.height, 2);
        assert_eq!(&picture.rgba[..4], &[10, 200, 30, 255]);
    }

    #[test]
    fn a_media_source_decodes_a_video_frame() {
        let made = std::process::Command::new("ffmpeg")
            .args([
                "-y", "-f", "lavfi", "-i", "color=c=red:s=64x36:d=1", "-pix_fmt", "yuv420p",
                "/tmp/obst-media-test.mp4",
            ])
            .output();
        if made.is_err() || !std::path::Path::new("/tmp/obst-media-test.mp4").exists() {
            return;
        }
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Media);
        let id = studio.preview().sources[0].id.clone();
        studio.preview_mut().sources[0].url = "/tmp/obst-media-test.mp4".into();
        studio.preview_mut().sources[0].looping = true;
        let mut hub = MediaHub::start();
        hub.sync(&studio);
        let mut picture = None;
        for _ in 0..40 {
            picture = hub.files.snapshot().get(&id).cloned();
            if picture.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let picture = picture.expect("media frame");
        assert!(picture.rgba[0] > 150, "expected a red frame, got {:?}", &picture.rgba[..4]);
        hub.media_pause(&id);
    }
}
