//! Live capture hub. Preview and the encode read the same latest frames.
//! Screen and window each have their own portal session and frame slot.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::capture;
use crate::cutout::Cutout;
use crate::frames::FrameSlot;
use crate::game;
use crate::model::{SourceKind, Studio};
use crate::portal::CastHandle;

pub struct MediaHub {
    pub camera: FrameSlot,
    pub screen: FrameSlot,
    pub window: FrameSlot,
    pub game: FrameSlot,
    stop: Arc<AtomicBool>,
    camera_started: bool,
    screen_cast: Option<CastHandle>,
    window_cast: Option<CastHandle>,
    screen_declined: bool,
    window_declined: bool,
    screen_note: Arc<parking_lot::Mutex<String>>,
    window_note: Arc<parking_lot::Mutex<String>>,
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
            window: FrameSlot::default(),
            game,
            stop,
            camera_started: false,
            screen_cast: None,
            window_cast: None,
            screen_declined: false,
            window_declined: false,
            screen_note: Arc::new(parking_lot::Mutex::new(String::new())),
            window_note: Arc::new(parking_lot::Mutex::new(String::new())),
            note: String::new(),
            cutout,
            cutout_note,
        }
    }

    pub fn sync(&mut self, studio: &Studio) {
        let wants_camera = studio.scenes.iter().any(|scene| {
            scene.sources.iter().any(|s| matches!(s.kind, SourceKind::Camera | SourceKind::Capture) && s.visible)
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
        let wants_screen = visible_kind(studio, SourceKind::Screen);
        let wants_window = visible_kind(studio, SourceKind::Window);
        self.reconcile(CastSide::Screen, wants_screen);
        self.reconcile(CastSide::Window, wants_window);
        let screen_note = self.screen_note.lock().clone();
        let window_note = self.window_note.lock().clone();
        if !window_note.is_empty() {
            self.note = window_note;
        } else if !screen_note.is_empty() {
            self.note = screen_note;
        }
    }

    fn reconcile(&mut self, side: CastSide, wants: bool) {
        let (cast, declined, note) = match side {
            CastSide::Screen => (&mut self.screen_cast, &mut self.screen_declined, &self.screen_note),
            CastSide::Window => (&mut self.window_cast, &mut self.window_declined, &self.window_note),
        };
        if !wants {
            if let Some(handle) = cast.as_mut() {
                handle.request_stop();
                if handle.poll_join() {
                    *cast = None;
                    *declined = false;
                    note.lock().clear();
                }
            } else {
                *declined = false;
            }
            return;
        }
        if let Some(handle) = cast.as_mut() {
            if handle.poll_join() {
                let message = note.lock().clone();
                *cast = None;
                // A finished picker, including a cancel, is not started again
                // until the source is removed and added.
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
        match capture::start_generated(self.camera.clone(), self.stop.clone()) {
            Ok(()) => self.note = "Test camera is feeding the same frame slot as V4L2.".into(),
            Err(err) => self.note = err,
        }
    }
}

#[derive(Clone, Copy)]
enum CastSide {
    Screen,
    Window,
}

fn visible_kind(studio: &Studio, kind: SourceKind) -> bool {
    studio.scenes.iter().any(|scene| scene.sources.iter().any(|source| source.kind == kind && source.visible))
}

impl Drop for MediaHub {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(cast) = self.screen_cast.take() {
            cast.stop_and_wait();
        }
        if let Some(cast) = self.window_cast.take() {
            cast.stop_and_wait();
        }
    }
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
}
