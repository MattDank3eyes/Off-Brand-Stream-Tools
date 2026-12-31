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

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CastPick {
    pub active: bool,
    pub window: bool,
    pub node: u32,
}

pub fn cast_pick() -> CastPick {
    CastPick::default()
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
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        while !self.poll_join() {
            if std::time::Instant::now() >= deadline {
                let _ = self.join.take();
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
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
