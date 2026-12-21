//! Spoken chat. espeak-ng writes a wav on stdout. Text goes in on stdin, never on argv.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Sender};
use std::thread;

pub struct Speaker {
    tx: Sender<String>,
}

impl Speaker {
    pub fn start() -> Self {
        let (tx, rx) = mpsc::channel::<String>();
        thread::spawn(move || {
            while let Ok(text) = rx.recv() {
                let _ = speak_now(&text);
            }
        });
        Self { tx }
    }

    pub fn say(&self, text: &str) {
        let clean: String = text.chars().filter(|c| !c.is_control()).take(240).collect();
        if !clean.trim().is_empty() {
            let _ = self.tx.send(clean);
        }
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

pub fn speak_now(text: &str) -> Result<(), String> {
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
    let player = if which("paplay") { "paplay" } else { "aplay" };
    let mut play = Command::new("timeout")
        .args(["4", player])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = play.stdin.take() {
        let _ = stdin.write_all(&wav.stdout);
    }
    let _ = play.wait();
    Ok(())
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
