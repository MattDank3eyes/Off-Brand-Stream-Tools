//! Live capture hub. Preview and the encode read the same latest frames.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::capture;
use crate::cutout::Cutout;
use crate::frames::FrameSlot;
use crate::game;
use crate::model::{SourceKind, Studio};

pub struct MediaHub {
    pub camera: FrameSlot,
    pub screen: FrameSlot,
    pub game: FrameSlot,
    stop: Arc<AtomicBool>,
    camera_started: bool,
    screen_kind: Option<crate::portal::CastKind>,
    screen_stop: Arc<AtomicBool>,
    screen_note: Arc<parking_lot::Mutex<String>>,
    pub note: String,
    pub cutout: Option<std::sync::Arc<Cutout>>,
    pub cutout_note: String,
}

impl MediaHub {
    pub fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let game = FrameSlot::default();
        game::listen(game.clone(), stop.clone());
        let (cutout, cutout_note) = match Cutout::load() {
            Ok(cutout) => {
                let note = format!("Background removal is using the selfie model ({}).", cutout.provider);
                (Some(std::sync::Arc::new(cutout)), note)
            }
            Err(err) => (
                None,
                format!("Background removal is off because the selfie model did not load. The camera stays fully visible. {err}"),
            ),
        };
        Self {
            camera: FrameSlot::default(),
            screen: FrameSlot::default(),
            game,
            stop,
            camera_started: false,
            screen_kind: None,
            screen_stop: Arc::new(AtomicBool::new(false)),
            screen_note: Arc::new(parking_lot::Mutex::new(String::new())),
            note: String::new(),
            cutout,
            cutout_note,
        }
    }

    pub fn sync(&mut self, studio: &Studio) {
        let wants_camera = studio.scenes.iter().any(|scene| {
            scene.sources.iter().any(|s| matches!(s.kind, SourceKind::Camera | SourceKind::Capture) && s.visible)
        });
        let wants_screen = studio.scenes.iter().any(|scene| {
            scene.sources.iter().any(|s| matches!(s.kind, SourceKind::Screen | SourceKind::Window | SourceKind::Game) && s.visible)
        });
        if wants_camera && !self.camera_started {
            self.camera_started = true;
            let force_test = std::env::var("OBST_TEST_CAMERA").ok().as_deref() == Some("1");
            match capture::preferred_camera() {
                Some(device) if !force_test => match capture::start_v4l2(&device.path, self.camera.clone(), self.stop.clone()) {
                    Ok(()) => self.note = format!("Camera {}", device.label),
                    Err(err) => self.note = err,
                },
                _ if force_test => match capture::start_generated(self.camera.clone(), self.stop.clone()) {
                    Ok(()) => self.note = "Test camera is feeding the same frame slot as V4L2.".into(),
                    Err(err) => self.note = err,
                },
                _ => self.note = "No V4L2 camera is present.".into(),
            }
        }
        let wants_window = studio.scenes.iter().any(|scene| {
            scene.sources.iter().any(|s| s.kind == SourceKind::Window && s.visible)
        });
        let wanted = if wants_window {
            Some(crate::portal::CastKind::Window)
        } else if wants_screen {
            Some(crate::portal::CastKind::Screen)
        } else {
            None
        };
        if wanted != self.screen_kind {
            self.screen_stop.store(true, Ordering::SeqCst);
            self.screen_stop = Arc::new(AtomicBool::new(false));
            self.screen_kind = wanted;
            if let Some(kind) = wanted {
                let result = match kind {
                    crate::portal::CastKind::Window => capture::start_window(self.screen.clone(), self.screen_stop.clone(), self.screen_note.clone()),
                    crate::portal::CastKind::Screen => capture::start_screen(self.screen.clone(), self.screen_stop.clone(), self.screen_note.clone()),
                };
                match result {
                    Ok(note) => self.note = note,
                    Err(err) => self.note = err,
                }
            }
        }
        let live_note = self.screen_note.lock().clone();
        if !live_note.is_empty() {
            self.note = live_note;
        }
    }

    pub fn camera_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.camera.latest()
    }

    pub fn screen_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.screen.latest()
    }

    pub fn game_picture(&self) -> Option<std::sync::Arc<crate::frames::Picture>> {
        self.game.latest()
    }

    pub fn use_test_camera(&mut self) {
        if self.camera_started {
            return;
        }
        self.camera_started = true;
        match capture::start_generated(self.camera.clone(), self.stop.clone()) {
            Ok(()) => self.note = "Test camera is feeding the same frame slot as V4L2.".into(),
            Err(err) => self.note = err,
        }
    }
}

impl Drop for MediaHub {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.screen_stop.store(true, Ordering::SeqCst);
    }
}
