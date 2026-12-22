//! Screen and window capture on Windows and macOS goes through ffmpeg.
//! The Linux portal stays in portal.rs.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread::JoinHandle;

#[derive(Clone, Copy)]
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
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn poll_join(&mut self) -> bool {
        let Some(join) = self.join.as_ref() else {
            return true;
        };
        if !join.is_finished() {
            return false;
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
        true
    }

    pub fn stop_and_wait(mut self) {
        self.request_stop();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

pub fn start_screencast(
    _kind: CastKind,
    _slot: crate::frames::FrameSlot,
    _note: std::sync::Arc<parking_lot::Mutex<String>>,
) -> Result<CastHandle, String> {
    Err("Use the desktop capture path on this system.".into())
}

pub fn portal_ready() -> bool {
    false
}
