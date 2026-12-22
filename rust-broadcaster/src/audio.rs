//! Microphone capture and mixer meters.
//! Live audio is read from Pulse/PipeWire, passed through RNNoise, and written
//! into the one encode. Idle strips read as silence.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

use parking_lot::Mutex;

#[derive(Clone, Debug, Default)]
pub struct Levels {
    pub card: f32,
    pub desktop: f32,
    pub mic: f32,
    pub alert: f32,
}

impl Levels {
    pub fn idle() -> Self {
        Self { card: -60.0, desktop: -60.0, mic: -60.0, alert: -60.0 }
    }
}

pub struct MicTap {
    pub levels: Arc<Mutex<Levels>>,
    pub pcm: Arc<Mutex<Vec<i16>>>,
    pub note: Arc<Mutex<String>>,
    rnnoise: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
}

impl MicTap {
    pub fn start(rnnoise: bool) -> Self {
        let tap = Self {
            levels: Arc::new(Mutex::new(Levels::idle())),
            pcm: Arc::new(Mutex::new(Vec::new())),
            note: Arc::new(Mutex::new(String::new())),
            rnnoise: Arc::new(AtomicBool::new(rnnoise)),
            stop: Arc::new(AtomicBool::new(false)),
        };
        let levels = tap.levels.clone();
        let pcm = tap.pcm.clone();
        let note = tap.note.clone();
        let rnnoise = tap.rnnoise.clone();
        let stop = tap.stop.clone();
        thread::spawn(move || capture_loop(rnnoise, levels, pcm, note, stop));
        tap
    }

    pub fn set_rnnoise(&self, on: bool) {
        self.rnnoise.store(on, Ordering::Relaxed);
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub fn take_stereo(&self) -> Vec<i16> {
        std::mem::take(&mut *self.pcm.lock())
    }
}

fn capture_loop(
    rnnoise: Arc<AtomicBool>,
    levels: Arc<Mutex<Levels>>,
    pcm: Arc<Mutex<Vec<i16>>>,
    note: Arc<Mutex<String>>,
    stop: Arc<AtomicBool>,
) {
    let source = preferred_source();
    let mut child = match open_mic(&source) {
        Ok(child) => child,
        Err(err) => {
            *note.lock() = format!("Microphone did not open: {err}");
            return;
        }
    };
    *note.lock() = format!("Microphone {source}");
    let Some(mut stdout) = child.stdout.take() else { return };
    let mut state = nnnoiseless::DenoiseState::new();
    let mut raw = vec![0u8; 480 * 4];
    while !stop.load(Ordering::SeqCst) {
        if stdout.read_exact(&mut raw).is_err() {
            break;
        }
        let mut frame = vec![0f32; 480];
        for (i, chunk) in raw.chunks_exact(4).enumerate() {
            frame[i] = f32::from_le_bytes(chunk.try_into().unwrap());
        }
        let cleaned = prepare_mic_frame(&mut state, &frame, rnnoise.load(Ordering::Relaxed));
        let db = rms_db(&cleaned);
        levels.lock().mic = db;
        let mut stereo = Vec::with_capacity(960);
        for sample in cleaned {
            let v = (sample.clamp(-1.0, 1.0) * 32767.0) as i16;
            stereo.push(v);
            stereo.push(v);
        }
        let mut q = pcm.lock();
        q.extend_from_slice(&stereo);
        if q.len() > 48000 {
            let extra = q.len() - 48000;
            q.drain(0..extra);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn open_mic(source: &str) -> Result<std::process::Child, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = source;
        return Command::new(crate::encode::ffmpeg_bin())
            .args([
                "-hide_banner", "-loglevel", "error",
                "-f", "dshow", "-i", "audio=Microphone",
                "-ac", "1", "-ar", "48000",
                "-f", "f32le", "pipe:1",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string());
    }
    #[cfg(target_os = "macos")]
    {
        let _ = source;
        return Command::new(crate::encode::ffmpeg_bin())
            .args([
                "-hide_banner", "-loglevel", "error",
                "-f", "avfoundation", "-i", ":0",
                "-ac", "1", "-ar", "48000",
                "-f", "f32le", "pipe:1",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string());
    }
    // This ffmpeg build exposes Pulse as an output device only. parec reads the
    // same Pulse/PipeWire source the mixer meters.
    if Command::new("parec").arg("--version").stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false) {
        return Command::new("parec")
            .args(["-d", source, "--rate=48000", "--channels=1", "--format=float32le"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string());
    }
    Command::new(crate::encode::ffmpeg_bin())
        .args([
            "-hide_banner", "-loglevel", "error",
            "-f", "pulse", "-i", source,
            "-ac", "1", "-ar", "48000",
            "-f", "f32le", "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())
}

fn preferred_source() -> String {
    let sources = list_pulse_sources();
    sources
        .iter()
        .find(|s| !s.ends_with(".monitor"))
        .cloned()
        .or_else(|| sources.first().cloned())
        .unwrap_or_else(|| "default".into())
}

/// The samples that are queued for the encode.
/// RNNoise's silence path writes exact zeros. A real mic, even a quiet one, is kept.
pub fn prepare_mic_frame(state: &mut nnnoiseless::DenoiseState, input: &[f32], rnnoise: bool) -> Vec<f32> {
    if !rnnoise {
        return input.to_vec();
    }
    let wet = denoise_frame(state, input);
    let dry = frame_energy(input);
    let cleaned = frame_energy(&wet);
    if dry > 1.0e-5 && cleaned * 4.0 < dry {
        input.to_vec()
    } else {
        wet
    }
}

fn frame_energy(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32
}

/// RNNoise on 48 kHz mono frames of 480 samples.
pub fn denoise_frame(state: &mut nnnoiseless::DenoiseState, input: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0; input.len()];
    if input.len() == nnnoiseless::DenoiseState::FRAME_SIZE {
        // nnnoiseless expects the same scale as the original RNNoise library.
        let scaled: Vec<f32> = input.iter().map(|s| s * 32768.0).collect();
        let mut rendered = vec![0.0; input.len()];
        state.process_frame(&mut rendered, &scaled);
        for (dst, src) in out.iter_mut().zip(rendered) {
            *dst = src / 32768.0;
        }
    } else {
        out.copy_from_slice(input);
    }
    out
}

/// Mixer volume and mute for the samples that reach the encode.
pub fn apply_mixer(samples: &mut [i16], volume: f32, muted: bool, master_mute: bool) {
    let gain = if muted || master_mute { 0.0 } else { volume.clamp(0.0, 2.0) };
    for sample in samples {
        *sample = (*sample as f32 * gain).clamp(-32768.0, 32767.0) as i16;
    }
}

pub fn rms_db(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return -60.0;
    }
    let sum: f32 = samples.iter().map(|s| s * s).sum();
    let rms = (sum / samples.len() as f32).sqrt().max(1.0e-6);
    (20.0 * rms.log10()).clamp(-60.0, 0.0)
}

/// Map −60…0 dB onto 0…1 for a meter bar.
pub fn meter_fill(db: f32) -> f32 {
    ((db + 60.0) / 60.0).clamp(0.0, 1.0)
}

pub fn list_pulse_sources() -> Vec<String> {
    let out = Command::new("pactl").args(["list", "short", "sources"]).output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout)
            .lines()
            .filter_map(|line| line.split('\t').nth(1).map(|s| s.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

/// Sample a short burst from the default source and return RMS dB.
pub fn sample_default_db() -> Option<f32> {
    let out = Command::new("ffmpeg")
        .args([
            "-hide_banner", "-loglevel", "error",
            "-f", "pulse", "-i", "default",
            "-t", "0.15",
            "-af", "volumedetect",
            "-f", "null", "-",
        ])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stderr);
    for line in text.lines() {
        if let Some(rest) = line.split("mean_volume:").nth(1) {
            let num = rest.trim().trim_end_matches(" dB");
            if let Ok(v) = num.parse::<f32>() {
                return Some(v);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quiet_mic_is_not_replaced_with_silence() {
        let mut state = nnnoiseless::DenoiseState::new();
        let mut frame = vec![0.0; nnnoiseless::DenoiseState::FRAME_SIZE];
        for (i, sample) in frame.iter_mut().enumerate() {
            *sample = (i as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin() * 0.02;
        }
        let mut heard = frame.clone();
        for _ in 0..8 {
            heard = prepare_mic_frame(&mut state, &frame, true);
        }
        assert!(frame_energy(&heard) > 1.0e-6, "denoised energy {}", frame_energy(&heard));
        let plain = prepare_mic_frame(&mut state, &frame, false);
        assert!((plain[10] - frame[10]).abs() < 1.0e-6);
    }

    #[test]
    fn mixer_mute_zeros_the_mic_and_volume_scales_it() {
        let mut samples = vec![1000i16, -1000];
        apply_mixer(&mut samples, 0.5, false, false);
        assert_eq!(samples, vec![500, -500]);
        apply_mixer(&mut samples, 1.0, true, false);
        assert_eq!(samples, vec![0, 0]);
        let mut loud = vec![1000i16];
        apply_mixer(&mut loud, 1.0, false, true);
        assert_eq!(loud, vec![0]);
    }

    #[test]
    fn meter_maps_silence_and_peak() {
        assert_eq!(meter_fill(-60.0), 0.0);
        assert_eq!(meter_fill(0.0), 1.0);
        assert!((meter_fill(-30.0) - 0.5).abs() < 0.01);
    }

    #[test]
    fn rnnoise_returns_a_frame() {
        let mut state = nnnoiseless::DenoiseState::new();
        let input = vec![0.01; nnnoiseless::DenoiseState::FRAME_SIZE];
        let out = denoise_frame(&mut state, &input);
        assert_eq!(out.len(), input.len());
    }

    #[test]
    fn generated_tone_has_level_after_denoise() {
        let mut state = nnnoiseless::DenoiseState::new();
        let mut input = vec![0.0; nnnoiseless::DenoiseState::FRAME_SIZE];
        for (i, s) in input.iter_mut().enumerate() {
            *s = (i as f32 * 0.2).sin() * 0.2;
        }
        let out = denoise_frame(&mut state, &input);
        assert!(rms_db(&out) > -50.0);
    }
}
