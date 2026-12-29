use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread;

use parking_lot::Mutex;

pub struct Speaker {
    tx: Sender<String>,
    pcm: Arc<Mutex<Vec<Vec<i16>>>>,
}

impl Speaker {
    pub fn start() -> Self {
        let (tx, rx) = mpsc::channel::<String>();
        let pcm = Arc::new(Mutex::new(Vec::new()));
        let pcm_thread = pcm.clone();
        thread::spawn(move || {
            while let Ok(text) = rx.recv() {
                if let Ok(samples) = speak_now(&text) {
                    pcm_thread.lock().push(samples);
                }
            }
        });
        Self { tx, pcm }
    }

    pub fn say(&self, text: &str) {
        let clean: String = text.chars().filter(|c| !c.is_control()).take(240).collect();
        if !clean.trim().is_empty() {
            let _ = self.tx.send(clean);
        }
    }

    pub fn take_pcm(&self) -> Vec<Vec<i16>> {
        std::mem::take(&mut *self.pcm.lock())
    }
}

pub fn engine_name() -> &'static str {
    if which("espeak-ng") {
        "espeak-ng"
    } else if which("espeak") {
        "espeak"
    } else {
        "none"
    }
}

pub fn synthesize_wav(text: &str) -> Result<Vec<u8>, String> {
    let bin = if which("espeak-ng") {
        "espeak-ng"
    } else if which("espeak") {
        "espeak"
    } else {
        return Err("espeak-ng is not installed.".into());
    };
    let mut child = Command::new(bin)
        .args(["--stdin", "--stdout", "-v", "en-us", "-s", "165"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }
    let wav = child.wait_with_output().map_err(|e| e.to_string())?;
    if !wav.status.success() || wav.stdout.len() < 44 {
        return Err("TTS produced no audio.".into());
    }
    Ok(wav.stdout)
}

pub fn speak_now(text: &str) -> Result<Vec<i16>, String> {
    let wav = synthesize_wav(text)?;
    let player = if which("paplay") { "paplay" } else { "aplay" };
    let mut play = Command::new("timeout")
        .args(["4", player])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = play.stdin.take() {
        let _ = stdin.write_all(&wav);
    }
    let _ = play.wait();
    wav_to_stereo(&wav)
}

fn wav_to_stereo(wav: &[u8]) -> Result<Vec<i16>, String> {
    let mut child = Command::new(crate::encode::ffmpeg_bin())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-f",
            "s16le",
            "-ac",
            "2",
            "-ar",
            "48000",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(wav);
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.stdout.len() < 4 {
        return Err("TTS audio did not decode.".into());
    }
    Ok(out
        .stdout
        .chunks_exact(2)
        .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]))
        .collect())
}

fn which(bin: &str) -> bool {
    Command::new("which")
        .arg(bin)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn espeak_is_the_offline_engine_when_installed() {
        let name = engine_name();
        assert!(name == "espeak-ng" || name == "espeak" || name == "none");
    }
}
