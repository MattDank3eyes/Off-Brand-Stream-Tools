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
    screen_started: bool,
    pub note: String,
    pub cutout: Option<std::sync::Arc<Cutout>>,
}

impl MediaHub {
    pub fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let game = FrameSlot::default();
        game::listen(game.clone(), stop.clone());
        let cutout = Cutout::load().ok().map(std::sync::Arc::new);
        Self {
            camera: FrameSlot::default(),
            screen: FrameSlot::default(),
            game,
            stop,
            camera_started: false,
            screen_started: false,
            note: String::new(),
            cutout,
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
        if wants_screen && !self.screen_started {
            self.screen_started = true;
            let kind_window = studio.program().sources.iter().any(|s| s.kind == SourceKind::Window);
            let result = if kind_window {
                capture::start_window(self.screen.clone(), self.stop.clone())
            } else {
                capture::start_screen(self.screen.clone(), self.stop.clone())
            };
            match result {
                Ok(note) => self.note = note,
                Err(err) => self.note = err,
            }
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
    }
}
