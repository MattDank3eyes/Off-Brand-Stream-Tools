//! Offline Whisper tiny.en speech-to-text on CPU.
//! Uses whisper.cpp with the quantized ggml-tiny.en-q5_1 model.
//! Inference runs only after VAD closes an utterance. GPU is never requested.

use std::path::PathBuf;
use std::sync::Mutex;

use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

pub const BACKEND_NAME: &str = "whisper.cpp tiny.en q5_1";
pub const MODEL_FILE: &str = "ggml-tiny.en-q5_1.bin";

pub struct Engine {
    ctx: Mutex<WhisperContext>,
}

impl Engine {
    pub fn load() -> Result<Self, String> {
        let path = model_path().ok_or_else(|| {
            "The offline Whisper tiny.en model is missing from this build.".to_string()
        })?;
        whisper_rs::install_logging_hooks();
        let mut params = WhisperContextParameters::default();
        params.use_gpu = false;
        let ctx = WhisperContext::new_with_params(
            path.to_str().ok_or_else(|| "Whisper model path is not UTF-8.".to_string())?,
            params,
        )
        .map_err(|e| e.to_string())?;
        Ok(Self {
            ctx: Mutex::new(ctx),
        })
    }

    pub fn transcribe(&self, pcm_16k: &[f32]) -> Result<String, String> {
        if pcm_16k.len() < 1_600 {
            return Ok(String::new());
        }
        // whisper.cpp ignores clips shorter than one second.
        let mut audio = pcm_16k.to_vec();
        // whisper.cpp drops clips under one second. Pad short commands.
        if audio.len() < 24_000 {
            audio.resize(24_000, 0.0);
        }
        let ctx = self.ctx.lock().map_err(|e| e.to_string())?;
        let mut state = ctx.create_state().map_err(|e| e.to_string())?;
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_n_threads(1);
        params.set_language(Some("en"));
        params.set_translate(false);
        params.set_no_timestamps(true);
        params.set_single_segment(true);
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_suppress_blank(true);
        state.full(params, &audio).map_err(|e| e.to_string())?;
        let segments = state.full_n_segments().map_err(|e| e.to_string())?;
        let mut text = String::new();
        for i in 0..segments {
            let piece = state.full_get_segment_text(i).map_err(|e| e.to_string())?;
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(piece.trim());
        }
        Ok(text.split_whitespace().collect::<Vec<_>>().join(" "))
    }
}

pub fn model_path() -> Option<PathBuf> {
    model_candidates()
        .into_iter()
        .find(|path| path.is_file())
}

pub fn model_dir() -> Option<PathBuf> {
    model_path().and_then(|path| path.parent().map(|dir| dir.to_path_buf()))
}

fn model_candidates() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(appdir) = std::env::var("APPDIR") {
        let appdir = PathBuf::from(appdir);
        dirs.push(appdir.join("usr/share/obst-studio/models"));
        dirs.push(appdir.join("models"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            dirs.push(dir.join("models"));
            dirs.push(dir.join("../share/obst-studio/models"));
            dirs.push(dir.join("../../share/obst-studio/models"));
        }
    }
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        dirs.push(PathBuf::from(manifest).join("models"));
    }
    dirs.push(PathBuf::from("models"));
    dirs.push(PathBuf::from("rust-broadcaster/models"));
    dirs.into_iter().map(|dir| dir.join(MODEL_FILE)).collect()
}

pub fn resample_to_16k(input: &[f32], from_rate: u32) -> Vec<f32> {
    if from_rate == 0 || input.is_empty() {
        return Vec::new();
    }
    if from_rate == 16_000 {
        return input.to_vec();
    }
    let ratio = from_rate as f32 / 16_000.0;
    let out_len = ((input.len() as f32) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src = i as f32 * ratio;
        let i0 = src.floor() as usize;
        let i1 = (i0 + 1).min(input.len() - 1);
        let t = src - i0 as f32;
        out.push(input[i0] * (1.0 - t) + input[i1] * t);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resample_48k_to_16k_keeps_length_ratio() {
        let input: Vec<f32> = (0..480).map(|i| (i as f32 / 48.0).sin()).collect();
        let out = resample_to_16k(&input, 48_000);
        assert_eq!(out.len(), 160);
    }

    #[test]
    fn bundled_whisper_model_is_discoverable() {
        assert!(
            model_path().is_some(),
            "ggml-tiny.en-q5_1.bin should be found in models"
        );
    }

    #[test]
    fn silence_transcribes_without_crashing_when_the_model_loads() {
        let engine = match Engine::load() {
            Ok(engine) => engine,
            Err(err) => panic!("whisper engine failed to load: {err}"),
        };
        let silence = vec![0.0f32; 16_000];
        let text = engine.transcribe(&silence).expect("transcribe silence");
        assert!(text.len() < 200);
    }

    #[test]
    fn espeak_clip_it_transcribes_when_espeak_is_installed() {
        let wav = std::env::temp_dir().join("obst-voice-clip-it.wav");
        let spoken = std::process::Command::new("espeak-ng")
            .args(["-w", wav.to_str().unwrap(), "clip it"])
            .status();
        if !spoken.map(|status| status.success()).unwrap_or(false) {
            return;
        }
        let raw = std::process::Command::new(crate::encode::ffmpeg_bin())
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                wav.to_str().unwrap(),
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "f32le",
                "pipe:1",
            ])
            .output()
            .expect("decode espeak wav");
        if !raw.status.success() || raw.stdout.len() < 1600 {
            return;
        }
        let pcm: Vec<f32> = raw
            .stdout
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        let engine = Engine::load().expect("whisper");
        let text = engine.transcribe(&pcm).expect("transcribe clip it");
        let normalized = crate::voice::normalize(&text);
        assert!(
            normalized.contains("clip"),
            "expected clip in transcript, got {text:?}"
        );
    }
}
