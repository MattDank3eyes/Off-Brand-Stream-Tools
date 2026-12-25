const RATE: u32 = 48_000;

#[derive(Clone, Copy)]
enum Wave {
    Sine,
    Square,
    Triangle,
    Saw,
}

struct Tone {
    f: f32,
    t: f32,
    d: f32,
    wave: Wave,
    g: f32,
    to: Option<f32>,
}

pub fn pcm(name: &str, volume: u8) -> Vec<i16> {
    if name == "none" || name.is_empty() {
        return Vec::new();
    }
    let mut mono = match name {
        "chime" => mix_tones(&[
            Tone { f: 880.0, t: 0.0, d: 0.9, wave: Wave::Sine, g: 0.35, to: None },
            Tone { f: 1108.7, t: 0.09, d: 0.9, wave: Wave::Sine, g: 0.35, to: None },
            Tone { f: 1318.5, t: 0.18, d: 0.9, wave: Wave::Sine, g: 0.35, to: None },
        ]),
        "coin" => mix_tones(&[
            Tone { f: 988.0, t: 0.0, d: 0.08, wave: Wave::Square, g: 0.18, to: None },
            Tone { f: 1319.0, t: 0.08, d: 0.4, wave: Wave::Square, g: 0.18, to: None },
        ]),
        "levelup" => mix_tones(&[
            Tone { f: 523.0, t: 0.0, d: 0.22, wave: Wave::Triangle, g: 0.35, to: None },
            Tone { f: 659.0, t: 0.07, d: 0.22, wave: Wave::Triangle, g: 0.35, to: None },
            Tone { f: 784.0, t: 0.14, d: 0.22, wave: Wave::Triangle, g: 0.35, to: None },
            Tone { f: 1047.0, t: 0.21, d: 0.22, wave: Wave::Triangle, g: 0.35, to: None },
            Tone { f: 1319.0, t: 0.28, d: 0.22, wave: Wave::Triangle, g: 0.35, to: None },
        ]),
        "fanfare" => {
            let mut tones = Vec::new();
            for (f, t, d) in [(523.0, 0.0, 0.15), (523.0, 0.16, 0.15), (523.0, 0.32, 0.15), (698.0, 0.5, 0.7)] {
                tones.push(Tone { f, t, d, wave: Wave::Saw, g: 0.12, to: None });
                tones.push(Tone { f: f * 1.5, t, d, wave: Wave::Triangle, g: 0.12, to: None });
            }
            mix_tones(&tones)
        }
        "bell" => mix_tones(&[
            Tone { f: 660.0, t: 0.0, d: 1.6, wave: Wave::Sine, g: 0.4, to: None },
            Tone { f: 1320.0, t: 0.0, d: 1.2, wave: Wave::Sine, g: 0.18, to: None },
            Tone { f: 1980.0, t: 0.0, d: 0.8, wave: Wave::Sine, g: 0.1, to: None },
        ]),
        "whoosh" => whoosh(0.6, 0.5),
        _ => return Vec::new(),
    };
    let gain = (volume.min(100) as f32) / 100.0;
    for sample in &mut mono {
        *sample *= gain;
    }
    stereo(&mono)
}

fn mix_tones(tones: &[Tone]) -> Vec<f32> {
    let mut end = 0.0f32;
    for tone in tones {
        end = end.max(tone.t + tone.d + 0.05);
    }
    let n = (end * RATE as f32).ceil() as usize;
    let mut out = vec![0.0f32; n.max(1)];
    for tone in tones {
        paint_tone(&mut out, tone);
    }
    out
}

fn paint_tone(out: &mut [f32], tone: &Tone) {
    let start = (tone.t * RATE as f32).round() as usize;
    let dur = tone.d.max(0.001);
    let stop = ((tone.t + tone.d + 0.05) * RATE as f32).round() as usize;
    let mut phase = 0.0f32;
    for i in start..stop.min(out.len()) {
        let t = (i - start) as f32 / RATE as f32;
        if t > dur + 0.05 {
            break;
        }
        let freq = if let Some(to) = tone.to {
            exp_ramp(tone.f, to, (t / dur).clamp(0.0, 1.0))
        } else {
            tone.f
        };
        let env = envelope(t, dur, tone.g);
        out[i] += osc(tone.wave, phase) * env;
        phase += freq / RATE as f32;
        if phase >= 1.0 {
            phase -= 1.0;
        }
    }
}

fn envelope(t: f32, dur: f32, g: f32) -> f32 {
    if t < 0.0 {
        return 0.0;
    }
    if t < 0.012 {
        exp_ramp(0.0001, g.max(0.0001), t / 0.012)
    } else if t < dur {
        exp_ramp(g.max(0.0001), 0.0001, ((t - 0.012) / (dur - 0.012).max(0.001)).clamp(0.0, 1.0))
    } else {
        0.0
    }
}

fn exp_ramp(from: f32, to: f32, x: f32) -> f32 {
    let a = from.max(0.0001);
    let b = to.max(0.0001);
    a * (b / a).powf(x.clamp(0.0, 1.0))
}

fn osc(wave: Wave, phase: f32) -> f32 {
    match wave {
        Wave::Sine => (phase * std::f32::consts::TAU).sin(),
        Wave::Square => {
            if phase < 0.5 {
                1.0
            } else {
                -1.0
            }
        }
        Wave::Triangle => {
            if phase < 0.5 {
                4.0 * phase - 1.0
            } else {
                3.0 - 4.0 * phase
            }
        }
        Wave::Saw => 2.0 * phase - 1.0,
    }
}

fn whoosh(dur: f32, gain: f32) -> Vec<f32> {
    let n = (dur * RATE as f32).round() as usize;
    let mut noise = vec![0.0f32; n];
    let mut rng = 0xC0FFEE_u32;
    for (i, sample) in noise.iter_mut().enumerate() {
        rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
        let white = (rng as f32 / u32::MAX as f32) * 2.0 - 1.0;
        let window = (std::f32::consts::PI * i as f32 / n.max(1) as f32).sin();
        *sample = white * window;
    }
    bandpass_sweep(&noise, 400.0, 3000.0, dur, gain)
}

fn bandpass_sweep(input: &[f32], f0: f32, f1: f32, dur: f32, gain: f32) -> Vec<f32> {
    let mut out = vec![0.0f32; input.len()];
    let mut x1 = 0.0;
    let mut x2 = 0.0;
    let mut y1 = 0.0;
    let mut y2 = 0.0;
    for (i, x) in input.iter().enumerate() {
        let t = (i as f32 / RATE as f32 / dur.max(0.001)).clamp(0.0, 1.0);
        let freq = exp_ramp(f0, f1, t);
        let (b0, b1, b2, a1, a2) = bandpass_coef(freq, 1.2);
        let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1;
        x1 = *x;
        y2 = y1;
        y1 = y;
        out[i] = y * gain;
    }
    out
}

fn bandpass_coef(freq: f32, q: f32) -> (f32, f32, f32, f32, f32) {
    let w0 = std::f32::consts::TAU * freq / RATE as f32;
    let alpha = w0.sin() / (2.0 * q.max(0.1));
    let cos = w0.cos();
    let b0 = alpha;
    let b1 = 0.0;
    let b2 = -alpha;
    let a0 = 1.0 + alpha;
    let a1 = -2.0 * cos;
    let a2 = 1.0 - alpha;
    (b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
}

fn stereo(mono: &[f32]) -> Vec<i16> {
    let mut out = Vec::with_capacity(mono.len() * 2);
    for sample in mono {
        let v = (sample.clamp(-1.0, 1.0) * 32767.0) as i16;
        out.push(v);
        out.push(v);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn none_is_empty_and_built_in_sounds_are_not() {
        assert!(pcm("none", 80).is_empty());
        for name in ["chime", "coin", "levelup", "fanfare", "bell", "whoosh"] {
            let samples = pcm(name, 80);
            assert!(!samples.is_empty(), "{name} produced no PCM");
            assert_eq!(samples.len() % 2, 0);
            assert!(samples.iter().any(|s| *s != 0), "{name} was silent");
        }
    }

    #[test]
    fn volume_scales_pcm() {
        let loud = pcm("chime", 100);
        let quiet = pcm("chime", 20);
        let peak = |samples: &[i16]| samples.iter().map(|s| s.unsigned_abs()).max().unwrap_or(0);
        assert!(peak(&loud) > peak(&quiet));
        assert!(pcm("chime", 0).iter().all(|s| *s == 0));
    }
}
