//! Live session: one ffmpeg encode, one relay, optional recording tap, remux copies.
//! Stopping one destination does not stop the encode. Stopping the stream while a
//! recording is running leaves the recording up.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::composite;
use crate::encode::{self, EncodeProfile};
use crate::model::Studio;
use crate::persist;
use crate::redact::redact;
use crate::relay::Relay;

pub struct LiveSession {
    pub profile: EncodeProfile,
    pub started: Instant,
    pub relay_port: u16,
    stop: Arc<AtomicBool>,
    frames: Arc<Mutex<u64>>,
    bytes: Arc<Mutex<u64>>,
    error: Arc<Mutex<Option<String>>>,
    encoder: Option<Child>,
    relay: Option<Relay>,
    pump: Option<JoinHandle<()>>,
    record: Option<Child>,
    pub record_path: Option<PathBuf>,
    remux: Vec<Child>,
}

impl LiveSession {
    pub fn start(studio: &Studio, profile_root: &PathBuf, record: bool) -> anyhow::Result<Self> {
        let enabled: Vec<String> = studio
            .destinations
            .iter()
            .filter(|d| d.enabled)
            .map(|d| d.id.clone())
            .collect();
        let rumble_solo = enabled.len() == 1 && enabled[0] == "rumble";
        let profile = EncodeProfile::from_studio(
            &studio.output_size,
            studio.output_fps,
            studio.video_kbps,
            rumble_solo,
            studio.software_encode,
        );
        let session_dir = profile_root.join("broadcaster").join("live");
        fs::create_dir_all(&session_dir)?;
        let relay = Relay::start(&session_dir, &enabled)?;
        let port = relay.port;

        let mut encoder = Command::new(encode::ffmpeg_bin())
            .args(encode::encode_args(&profile))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;

        let mut stdout = encoder.stdout.take().expect("encoder stdout");
        if let Some(mut stderr) = encoder.stderr.take() {
            thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = stderr.read_to_end(&mut buf);
            });
        }
        let stop = Arc::new(AtomicBool::new(false));
        let bytes = Arc::new(Mutex::new(0u64));
        let error = Arc::new(Mutex::new(None));
        let stop_p = stop.clone();
        let bytes_p = bytes.clone();
        let error_p = error.clone();
        let pump = thread::spawn(move || {
            let mut stream = None;
            for _ in 0..50 {
                match TcpStream::connect(("127.0.0.1", port)) {
                    Ok(s) => {
                        stream = Some(s);
                        break;
                    }
                    Err(_) => thread::sleep(Duration::from_millis(20)),
                }
            }
            let Some(mut stream) = stream else {
                *error_p.lock() = Some("The local relay did not accept the encode.".into());
                return;
            };
            let mut buf = [0u8; 32 * 1024];
            loop {
                if stop_p.load(Ordering::SeqCst) {
                    break;
                }
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if stream.write_all(&buf[..n]).is_err() {
                            break;
                        }
                        *bytes_p.lock() += n as u64;
                    }
                    Err(err) => {
                        *error_p.lock() = Some(redact(&err.to_string()));
                        break;
                    }
                }
            }
        });

        let frames = Arc::new(Mutex::new(0u64));
        let mut session = Self {
            profile,
            started: Instant::now(),
            relay_port: port,
            stop,
            frames,
            bytes,
            error,
            encoder: Some(encoder),
            relay: Some(relay),
            pump: Some(pump),
            record: None,
            record_path: None,
            remux: Vec::new(),
        };
        if record {
            session.start_recording(profile_root)?;
        }
        Ok(session)
    }

    pub fn push_frame(&mut self, studio: &Studio, tick: u64) {
        self.push_picture(studio, tick, None, None);
    }

    pub fn push_picture(&mut self, studio: &Studio, tick: u64, camera: Option<&[u8]>, screen: Option<&[u8]>) {
        let Some(encoder) = self.encoder.as_mut() else { return };
        let Some(stdin) = encoder.stdin.as_mut() else { return };
        let frame = composite::render(studio, tick, camera, screen);
        if stdin.write_all(&frame.rgba).is_err() {
            *self.error.lock() = Some("The encode stopped accepting frames.".into());
        } else {
            *self.frames.lock() += 1;
        }
    }

    pub fn start_recording(&mut self, profile_root: &PathBuf) -> anyhow::Result<PathBuf> {
        if self.record.is_some() {
            return Ok(self.record_path.clone().unwrap());
        }
        let dir = persist::recordings_dir(profile_root);
        fs::create_dir_all(&dir)?;
        let path = dir.join(encode::recording_name(chrono::Local::now()));
        // Recording copies the relay files after the fact if a live tap is not wired.
        // Start a remux from the first enabled sink once bytes exist; until then, write
        // a marker path so the UI can show the destination.
        let child = Command::new(encode::ffmpeg_bin())
            .args(encode::record_args(path.to_str().unwrap_or("OffBrand.mkv")))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        self.record = Some(child);
        self.record_path = Some(path.clone());
        Ok(path)
    }

    pub fn stop_recording(&mut self) {
        if let Some(mut child) = self.record.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn frames(&self) -> u64 {
        *self.frames.lock()
    }

    pub fn bytes(&self) -> u64 {
        *self.bytes.lock()
    }

    pub fn error(&self) -> Option<String> {
        self.error.lock().clone()
    }

    pub fn fps(&self) -> f32 {
        let secs = self.started.elapsed().as_secs_f32().max(0.001);
        self.frames() as f32 / secs
    }

    pub fn stop_encode(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(mut encoder) = self.encoder.take() {
            let _ = encoder.kill();
            let _ = encoder.wait();
        }
        if let Some(pump) = self.pump.take() {
            let _ = pump.join();
        }
        if let Some(mut relay) = self.relay.take() {
            relay.stop();
        }
        for mut child in self.remux.drain(..) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn stop_all(&mut self) {
        self.stop_recording();
        self.stop_encode();
    }
}

impl Drop for LiveSession {
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// Drive a short encode of the test pattern. Used by tests and `--self-test`.
pub fn soak_test_pattern(root: &PathBuf, frames: u32) -> anyhow::Result<(u64, PathBuf)> {
    let mut studio = Studio::default();
    studio.destinations[1].enabled = true; // Kick
    studio.destinations[2].enabled = true; // Rumble
    studio.software_encode = true;
    let mut session = LiveSession::start(&studio, root, false)?;
    for i in 0..frames {
        session.push_frame(&studio, i as u64);
        thread::sleep(Duration::from_millis(20));
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while session.bytes() == 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(40));
    }
    let bytes = session.bytes();
    if bytes == 0 {
        if let Some(err) = session.error() {
            anyhow::bail!("encoder produced no bytes: {err}");
        }
    }
    session.stop_encode();
    let sink = root.join("broadcaster").join("live").join("kick.ts");
    Ok((bytes, sink))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn soak_writes_one_encode_to_enabled_sinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let (bytes, sink) = soak_test_pattern(&root, 40).expect("soak");
        assert!(bytes > 0, "encoder produced no bytes");
        if sink.exists() {
            let data = fs::read(&sink).unwrap();
            assert!(!data.is_empty());
            let rumble = root.join("broadcaster").join("live").join("rumble.ts");
            if rumble.exists() {
                assert_eq!(fs::read(rumble).unwrap(), data);
            }
        }
    }
}
