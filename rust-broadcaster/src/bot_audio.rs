use std::io::Write;
use std::process::{Command, Stdio};

pub fn decode_file(path: &str) -> Result<Vec<i16>, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("A bot audio file path is required.".into());
    }
    if path.contains("://") {
        return Err("Bot audio plays a local file, not a remote URL.".into());
    }
    let bytes = std::fs::read(path).map_err(|err| format!("Could not read bot audio: {err}"))?;
    decode_bytes(&bytes)
}

pub fn decode_base64(data: &str) -> Result<Vec<i16>, String> {
    use base64::Engine;
    let raw = data.trim();
    if raw.is_empty() {
        return Err("Bot audio data is empty.".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(raw))
        .map_err(|_| "Bot audio data is not valid base64.".to_string())?;
    decode_bytes(&bytes)
}

pub fn decode_bytes(bytes: &[u8]) -> Result<Vec<i16>, String> {
    if bytes.len() < 4 {
        return Err("Bot audio is too short.".into());
    }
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
        .map_err(|err| format!("Could not decode bot audio: {err}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(bytes);
    }
    let out = child
        .wait_with_output()
        .map_err(|err| format!("Could not decode bot audio: {err}"))?;
    if out.stdout.len() < 4 {
        return Err("Bot audio did not decode.".into());
    }
    Ok(out
        .stdout
        .chunks_exact(2)
        .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]))
        .collect())
}

pub fn play_local(samples: &[i16]) {
    if samples.is_empty() {
        return;
    }
    let pcm: Vec<u8> = samples
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect();
    let player = if which("paplay") {
        Command::new("paplay")
            .args(["--raw", "--rate=48000", "--channels=2", "--format=s16le"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    } else if which("aplay") {
        Command::new("aplay")
            .args(["-q", "-f", "S16_LE", "-c", "2", "-r", "48000"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    } else {
        return;
    };
    if let Ok(mut child) = player {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(&pcm);
        }
        let _ = child.wait();
    }
}

fn which(bin: &str) -> bool {
    Command::new("which")
        .arg(bin)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_urls_are_rejected() {
        let err = decode_file("https://example.com/voice.wav").unwrap_err();
        assert!(err.contains("local file"));
    }

    #[test]
    fn empty_base64_is_rejected() {
        assert!(decode_base64("").is_err());
        assert!(decode_base64("!!!!").is_err());
    }
}
