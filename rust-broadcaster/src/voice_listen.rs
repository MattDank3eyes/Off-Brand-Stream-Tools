//! Mic listener thread. Captures the chosen input, runs cheap VAD, and only
//! then asks the offline Whisper engine to transcribe an utterance.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::voice::{self, Intent, Vad, VadEvent};
use crate::whisper::{self, Engine};

#[derive(Clone, Debug)]
pub struct Heard {
    pub transcript: String,
    pub intent: Intent,
    pub wake_matched: bool,
}

#[derive(Clone, Debug)]
pub struct ListenConfig {
    pub device: String,
    pub wake_phrase: String,
    pub wake_enabled: bool,
    pub hot_phrases: bool,
    pub scenes: Vec<String>,
}

pub struct Listener {
    stop: Arc<AtomicBool>,
    hearing: Arc<AtomicBool>,
    note: Arc<Mutex<String>>,
    heard: Arc<Mutex<Vec<Heard>>>,
    config: Arc<Mutex<ListenConfig>>,
    wake_until: Arc<Mutex<Option<Instant>>>,
    join: Option<JoinHandle<()>>,
}

impl Listener {
    pub fn start(config: ListenConfig) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let hearing = Arc::new(AtomicBool::new(false));
        let note = Arc::new(Mutex::new(String::new()));
        let heard = Arc::new(Mutex::new(Vec::new()));
        let config = Arc::new(Mutex::new(config));
        let wake_until = Arc::new(Mutex::new(None));
        let join = {
            let stop = stop.clone();
            let hearing = hearing.clone();
            let note = note.clone();
            let heard = heard.clone();
            let config = config.clone();
            let wake_until = wake_until.clone();
            thread::spawn(move || listen_loop(stop, hearing, note, heard, config, wake_until))
        };
        Self {
            stop,
            hearing,
            note,
            heard,
            config,
            wake_until,
            join: Some(join),
        }
    }

    pub fn set_config(&self, config: ListenConfig) {
        *self.config.lock() = config;
    }

    pub fn hearing(&self) -> bool {
        self.hearing.load(Ordering::Relaxed)
    }

    pub fn note(&self) -> String {
        self.note.lock().clone()
    }

    pub fn take_heard(&self) -> Vec<Heard> {
        std::mem::take(&mut *self.heard.lock())
    }

    pub fn arm_wake(&self) {
        *self.wake_until.lock() = Some(Instant::now() + Duration::from_secs(voice::WAKE_HOLD_SECS));
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Drop the join handle so studio close stays under a second even if a
        // transcription is still finishing on the listener thread.
        let _ = self.join.take();
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop();
    }
}

fn listen_loop(
    stop: Arc<AtomicBool>,
    hearing: Arc<AtomicBool>,
    note: Arc<Mutex<String>>,
    heard: Arc<Mutex<Vec<Heard>>>,
    config: Arc<Mutex<ListenConfig>>,
    wake_until: Arc<Mutex<Option<Instant>>>,
) {
    let engine = match Engine::load() {
        Ok(engine) => engine,
        Err(err) => {
            *note.lock() = err;
            return;
        }
    };
    *note.lock() = format!("Offline speech: {}", whisper::BACKEND_NAME);
    let mut child = match open_listener(&config.lock().device) {
        Ok(child) => child,
        Err(err) => {
            *note.lock() = format!("Voice mic did not open: {err}");
            return;
        }
    };
    let Some(mut stdout) = child.stdout.take() else {
        return;
    };
    let mut vad = Vad::default();
    let mut frame = vec![0u8; 320 * 4];
    let mut utterance: Vec<f32> = Vec::new();
    let mut device = config.lock().device.clone();
    while !stop.load(Ordering::SeqCst) {
        let wanted = config.lock().device.clone();
        if wanted != device {
            let _ = child.kill();
            let _ = child.wait();
            child = match open_listener(&wanted) {
                Ok(next) => next,
                Err(err) => {
                    *note.lock() = format!("Voice mic did not open: {err}");
                    break;
                }
            };
            stdout = match child.stdout.take() {
                Some(out) => out,
                None => break,
            };
            device = wanted;
            utterance.clear();
            vad = Vad::default();
        }
        if stdout.read_exact(&mut frame).is_err() {
            break;
        }
        let mut samples = Vec::with_capacity(320);
        for chunk in frame.chunks_exact(4) {
            samples.push(f32::from_le_bytes(chunk.try_into().unwrap()));
        }
        let db = voice::rms_db(&samples);
        match vad.push(db, 20) {
            VadEvent::SpeechStart | VadEvent::Speech => {
                hearing.store(true, Ordering::Relaxed);
                utterance.extend_from_slice(&samples);
                if utterance.len() > 16_000 * 8 {
                    finish_utterance(
                        &engine,
                        &utterance,
                        &config,
                        &wake_until,
                        &heard,
                    );
                    utterance.clear();
                    vad = Vad::default();
                    hearing.store(false, Ordering::Relaxed);
                }
            }
            VadEvent::SpeechEnd => {
                utterance.extend_from_slice(&samples);
                finish_utterance(&engine, &utterance, &config, &wake_until, &heard);
                utterance.clear();
                hearing.store(false, Ordering::Relaxed);
            }
            VadEvent::Silence => {
                hearing.store(false, Ordering::Relaxed);
            }
        }
    }
    hearing.store(false, Ordering::Relaxed);
    let _ = child.kill();
    let _ = child.wait();
}

fn finish_utterance(
    engine: &Engine,
    pcm_16k: &[f32],
    config: &Arc<Mutex<ListenConfig>>,
    wake_until: &Arc<Mutex<Option<Instant>>>,
    heard: &Arc<Mutex<Vec<Heard>>>,
) {
    if pcm_16k.len() < 1600 {
        return;
    }
    let Ok(transcript) = engine.transcribe(pcm_16k) else {
        return;
    };
    if transcript.trim().is_empty() {
        return;
    }
    let cfg = config.lock().clone();
    let armed = wake_until
        .lock()
        .map(|until| Instant::now() < until)
        .unwrap_or(false);
    let parsed = voice::interpret(
        &transcript,
        &cfg.wake_phrase,
        cfg.wake_enabled,
        cfg.hot_phrases,
        armed,
        &cfg.scenes,
    );
    if parsed.wake_matched && parsed.remainder.is_empty() {
        *wake_until.lock() = Some(Instant::now() + Duration::from_secs(voice::WAKE_HOLD_SECS));
    } else if parsed.wake_matched {
        *wake_until.lock() = None;
    }
    heard.lock().push(Heard {
        transcript: parsed.transcript,
        intent: parsed.intent,
        wake_matched: parsed.wake_matched,
    });
}

fn open_listener(device: &str) -> Result<std::process::Child, String> {
    let source = if device.trim().is_empty() || device == "default" {
        crate::audio::default_source_name_resolved()
    } else {
        device.to_string()
    };
    if crate::audio::test_audio_enabled() {
        return Err("test audio".into());
    }
    if Command::new("parec")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Command::new("parec")
            .args([
                "-d",
                &source,
                "--rate=16000",
                "--channels=1",
                "--format=float32le",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string());
    }
    Command::new(crate::encode::ffmpeg_bin())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "pulse",
            "-i",
            &source,
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "f32le",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())
}
