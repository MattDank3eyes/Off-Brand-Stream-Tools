//! Replay buffer for short clips.
//! While the encode is running, the last N seconds of MPEG-TS stay in memory.
//! Saving a clip remuxes that copy and does not stop the stream or the recording.

use std::collections::VecDeque;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::encode;
use crate::persist;

const MAX_BYTES: usize = 48 * 1024 * 1024;

pub struct ReplayBuffer {
    seconds: u32,
    chunks: VecDeque<(Instant, Vec<u8>)>,
    bytes: usize,
}

impl ReplayBuffer {
    pub fn new(seconds: u32) -> Self {
        Self {
            seconds: seconds.clamp(15, 60),
            chunks: VecDeque::new(),
            bytes: 0,
        }
    }

    pub fn set_seconds(&mut self, seconds: u32) {
        self.seconds = seconds.clamp(15, 60);
        self.trim(Instant::now());
    }

    pub fn push(&mut self, chunk: Vec<u8>) {
        if chunk.is_empty() {
            return;
        }
        self.bytes += chunk.len();
        self.chunks.push_back((Instant::now(), chunk));
        self.trim(Instant::now());
    }

    pub fn snapshot(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.bytes);
        for (_, chunk) in &self.chunks {
            out.extend_from_slice(chunk);
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.chunks.is_empty()
    }

    fn trim(&mut self, now: Instant) {
        let keep = Duration::from_secs(self.seconds as u64 + 2);
        while let Some((at, chunk)) = self.chunks.front() {
            let too_old = now.duration_since(*at) > keep;
            let too_big = self.bytes > MAX_BYTES;
            if !too_old && !too_big {
                break;
            }
            self.bytes = self.bytes.saturating_sub(chunk.len());
            self.chunks.pop_front();
        }
    }
}

pub struct ReplayTap {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    pub buffer: Arc<Mutex<ReplayBuffer>>,
}

impl ReplayTap {
    pub fn start(tap: Receiver<Vec<u8>>, seconds: u32) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let buffer = Arc::new(Mutex::new(ReplayBuffer::new(seconds)));
        let stop_t = stop.clone();
        let buffer_t = buffer.clone();
        let join = thread::spawn(move || {
            while !stop_t.load(Ordering::SeqCst) {
                match tap.recv_timeout(Duration::from_millis(100)) {
                    Ok(chunk) => buffer_t.lock().push(chunk),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
        Self {
            stop,
            join: Some(join),
            buffer,
        }
    }

    pub fn set_seconds(&self, seconds: u32) {
        self.buffer.lock().set_seconds(seconds);
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(join) = self.join.take() {
            let deadline = Instant::now() + Duration::from_millis(500);
            while !join.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            if join.is_finished() {
                let _ = join.join();
            }
        }
    }
}

impl Drop for ReplayTap {
    fn drop(&mut self) {
        self.stop();
    }
}


pub fn clip_name(now: chrono::DateTime<chrono::Local>) -> String {
    now.format("OffBrand-clip-%Y%m%d-%H%M%S.mkv").to_string()
}

/// Remux the buffered MPEG-TS into an MKV. The caller keeps streaming.
pub fn save_clip(root: &Path, mpegts: &[u8]) -> anyhow::Result<PathBuf> {
    if mpegts.len() < 188 {
        anyhow::bail!("The replay buffer is empty. Start streaming or recording first.");
    }
    let dir = persist::clips_dir(root);
    fs::create_dir_all(&dir)?;
    let path = dir.join(clip_name(chrono::Local::now()));
    let mut child = Command::new(encode::ffmpeg_bin())
        .args(encode::record_args(path.to_str().unwrap_or("clip.mkv")))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(mpegts)?;
    }
    let status = child.wait()?;
    if !status.success() || !path.exists() || fs::metadata(&path)?.len() < 500 {
        anyhow::bail!("The clip file was not written.");
    }
    Ok(path)
}

pub fn open_clips_folder(root: &Path) -> anyhow::Result<PathBuf> {
    let dir = persist::clips_dir(root);
    fs::create_dir_all(&dir)?;
    let _ = Command::new("xdg-open")
        .arg(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_buffer_drops_chunks_older_than_the_window() {
        let mut buffer = ReplayBuffer::new(15);
        buffer.push(vec![1, 2, 3]);
        buffer.chunks[0].0 = Instant::now() - Duration::from_secs(40);
        buffer.push(vec![4, 5, 6]);
        assert_eq!(buffer.snapshot(), vec![4, 5, 6]);
    }

    #[test]
    fn saved_clip_is_an_mkv_and_does_not_need_the_live_encode_to_stop() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = crate::model::Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        let mut session = crate::session::LiveSession::start(&studio, &root, false).expect("encode");
        let tap = session.add_tap().expect("tap");
        let replay = ReplayTap::start(tap, 15);
        for i in 0..40 {
            session.push_frame(&studio, i);
            thread::sleep(Duration::from_millis(20));
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        while replay.buffer.lock().is_empty() && Instant::now() < deadline {
            session.push_frame(&studio, 80);
            thread::sleep(Duration::from_millis(30));
        }
        let bytes = replay.buffer.lock().snapshot();
        assert!(bytes.len() > 188, "replay buffer stayed empty");
        let frames_before = session.frames();
        let path = save_clip(&root, &bytes).expect("clip");
        session.push_frame(&studio, 90);
        assert!(session.frames() >= frames_before, "saving a clip stopped the encode");
        session.stop_encode();
        let probe = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "csv=p=0",
                path.to_str().unwrap(),
            ])
            .output()
            .expect("ffprobe");
        let text = String::from_utf8_lossy(&probe.stdout);
        assert!(text.contains("h264"), "{text}");
    }
}
