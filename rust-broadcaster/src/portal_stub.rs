//! Screen and window capture on Windows and macOS uses ffmpeg, not the Linux portal.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crate::frames::FrameSlot;

#[derive(Clone, Copy, Debug)]
pub enum CastKind {
    Screen,
    Window,
}

pub struct CastHandle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl CastHandle {
    pub fn from_thread(stop: Arc<AtomicBool>, join: JoinHandle<()>) -> Self {
        Self {
            stop,
            join: Some(join),
        }
    }

    pub fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub fn poll_join(&mut self) -> bool {
        if let Some(join) = self.join.as_ref() {
            if join.is_finished() {
                if let Some(join) = self.join.take() {
                    let _ = join.join();
                }
                return true;
            }
        }
        self.join.is_none()
    }

    pub fn stop_and_wait(&mut self) {
        self.request_stop();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

pub fn start_screencast(
    kind: CastKind,
    slot: FrameSlot,
    note: Arc<parking_lot::Mutex<String>>,
) -> Result<CastHandle, String> {
    let stop = Arc::new(AtomicBool::new(false));
    crate::capture::start_desktop_screen(slot, stop.clone())?;
    *note.lock() = match kind {
        CastKind::Screen => "Screen capture is using the desktop capturer.".into(),
        CastKind::Window => "Window capture is using the desktop capturer.".into(),
    };
    let stop_thread = stop.clone();
    let join = thread::spawn(move || {
        while !stop_thread.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(50));
        }
    });
    Ok(CastHandle::from_thread(stop, join))
}

pub fn portal_ready() -> bool {
    true
}

pub fn portal_was_cancelled(_err: &str) -> bool {
    false
}
