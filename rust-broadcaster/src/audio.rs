//! Mixer meters. Real device capture is best-effort; idle strips read as silence.

use std::process::Command;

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

/// RNNoise on 48 kHz mono frames of 480 samples.
pub fn denoise_frame(state: &mut nnnoiseless::DenoiseState, input: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0; input.len()];
    if input.len() == nnnoiseless::DenoiseState::FRAME_SIZE {
        state.process_frame(&mut out, input);
    } else {
        out.copy_from_slice(input);
    }
    out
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
/// Returns None when Pulse/PipeWire is not available in this environment.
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
}
