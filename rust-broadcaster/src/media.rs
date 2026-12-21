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
    pub cutout: Option<Cutout>,
}

impl MediaHub {
    pub fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let game = FrameSlot::default();
        game::listen(game.clone(), stop.clone());
        let cutout = Cutout::load().ok();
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
            match capture::preferred_camera() {
                Some(device) => match capture::start_v4l2(&device.path, self.camera.clone(), self.stop.clone()) {
                    Ok(()) => self.note = format!("Camera {}", device.label),
                    Err(err) => self.note = err,
                },
                None => self.note = "No V4L2 camera is present.".into(),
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

    pub fn camera_canvas(&self) -> Option<Vec<u8>> {
        self.camera.latest().map(|p| p.scaled_canvas())
    }

    pub fn screen_canvas(&self) -> Option<Vec<u8>> {
        self.screen.latest().map(|p| p.scaled_canvas())
    }

    pub fn game_canvas(&self) -> Option<Vec<u8>> {
        self.game.latest().map(|p| p.scaled_canvas())
    }
}

impl Drop for MediaHub {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}
