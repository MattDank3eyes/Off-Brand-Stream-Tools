//! Rotating stream log. Keys, tokens, and passwords are redacted before write.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::redact::redact;

const MAX_BYTES: u64 = 512 * 1024;
const KEEP: usize = 3;

static LOG: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn open(profile_root: &Path) {
    let dir = profile_root.join("broadcaster");
    let _ = fs::create_dir_all(&dir);
    *LOG.lock().unwrap_or_else(|err| err.into_inner()) = Some(dir.join("stream.log"));
}

pub fn line(message: &str) {
    let path = LOG.lock().unwrap_or_else(|err| err.into_inner()).clone();
    let Some(path) = path else {
        return;
    };
    rotate(&path);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let clean = redact(message);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{stamp} {clean}");
    }
}

fn rotate(path: &Path) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if meta.len() < MAX_BYTES {
        return;
    }
    for index in (1..KEEP).rev() {
        let from = path.with_extension(format!("log.{index}"));
        let to = path.with_extension(format!("log.{}", index + 1));
        let _ = fs::rename(from, to);
    }
    let _ = fs::rename(path, path.with_extension("log.1"));
}

pub fn backoff_secs(attempt: u32) -> u64 {
    match attempt {
        0 => 1,
        1 => 2,
        2 => 4,
        _ => 10,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnect_backoff_doubles_until_ten_seconds() {
        assert_eq!(backoff_secs(0), 1);
        assert_eq!(backoff_secs(1), 2);
        assert_eq!(backoff_secs(2), 4);
        assert_eq!(backoff_secs(3), 10);
        assert_eq!(backoff_secs(8), 10);
    }

    #[test]
    fn stream_log_redacts_keys_and_tokens() {
        let dir = tempfile::tempdir().unwrap();
        open(dir.path());
        line("connect rtmp://live.example/app/super-secret-key token=abc123");
        let text = fs::read_to_string(dir.path().join("broadcaster").join("stream.log")).unwrap();
        assert!(!text.contains("super-secret-key"), "{text}");
        assert!(!text.contains("abc123"), "{text}");
        assert!(text.contains("•••"), "{text}");
    }
}
