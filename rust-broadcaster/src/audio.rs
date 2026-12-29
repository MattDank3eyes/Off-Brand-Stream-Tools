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

pub fn test_audio_enabled() -> bool {
    std::env::var("OBST_TEST_AUDIO").ok().as_deref() == Some("1")
}

fn open_mic(source: &str) -> Result<std::process::Child, String> {
    if test_audio_enabled() {
        return Err("test audio".into());
    }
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
    default_source_name_resolved()
}

pub fn apply_gate(frame: &mut [f32], open: &mut bool, enabled: bool) {
    if !enabled {
        *open = true;
        return;
    }
    let db = rms_db(frame);
    if *open {
        if db < -40.0 {
            *open = false;
        }
    } else if db > -36.0 {
        *open = true;
    }
    if !*open {
        for sample in frame.iter_mut() {
            *sample = 0.0;
        }
    }
}

pub fn apply_compressor(frame: &mut [f32], enabled: bool) {
    if !enabled {
        return;
    }
    let db = rms_db(frame);
    let threshold = -18.0;
    let ratio = 3.0;
    let makeup = 2.0;
    let gain_db = if db > threshold {
        threshold + (db - threshold) / ratio - db + makeup
    } else {
        makeup
    };
    let gain = 10f32.powf(gain_db / 20.0);
    for sample in frame.iter_mut() {
        *sample = (*sample * gain).clamp(-1.0, 1.0);
    }
}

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

pub fn denoise_frame(state: &mut nnnoiseless::DenoiseState, input: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0; input.len()];
    if input.len() == nnnoiseless::DenoiseState::FRAME_SIZE {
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioDevice {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug)]
pub struct PulseSource {
    pub name: String,
    pub description: String,
    pub monitor_of_sink: String,
}

#[derive(Clone, Debug)]
pub struct ResolvedDevice {
    pub capture_id: String,
    pub fell_back: bool,
    pub note: String,
}

#[derive(Clone, Debug)]
pub struct AppStream {
    pub index: u32,
    pub name: String,
    pub binary: String,
    pub sink: String,
    pub node: String,
    pub serial: String,
    pub pid: String,
}

#[derive(Clone, Debug)]
pub struct MixFrame {
    pub samples: Vec<i16>,
    pub volume: f32,
    pub muted: bool,
}

pub fn parse_sources(text: &str) -> Vec<PulseSource> {
    let mut out = Vec::new();
    let mut name = String::new();
    let mut description = String::new();
    let mut monitor = String::new();
    let flush = |out: &mut Vec<PulseSource>, name: &mut String, description: &mut String, monitor: &mut String| {
        if !name.is_empty() {
            out.push(PulseSource {
                name: name.clone(),
                description: if description.is_empty() {
                    name.clone()
                } else {
                    description.clone()
                },
                monitor_of_sink: monitor.clone(),
            });
        }
        name.clear();
        description.clear();
        monitor.clear();
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("Source #") {
            flush(&mut out, &mut name, &mut description, &mut monitor);
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Name:") {
            name = rest.trim().to_string();
        } else if let Some(rest) = trimmed.strip_prefix("Description:") {
            description = rest.trim().to_string();
        } else if let Some(rest) = trimmed.strip_prefix("Monitor of Sink:") {
            monitor = rest.trim().to_string();
        }
    }
    flush(&mut out, &mut name, &mut description, &mut monitor);
    out
}

fn is_monitor(source: &PulseSource) -> bool {
    source.name.ends_with(".monitor")
}

fn friendly_monitor_label(source: &PulseSource) -> String {
    source
        .description
        .strip_prefix("Monitor of ")
        .unwrap_or(source.description.as_str())
        .to_string()
}

pub fn mic_devices(sources: &[PulseSource]) -> Vec<AudioDevice> {
    sources
        .iter()
        .filter(|source| !is_monitor(source))
        .map(|source| AudioDevice {
            id: source.name.clone(),
            label: source.description.clone(),
        })
        .collect()
}

pub fn desktop_devices(sources: &[PulseSource]) -> Vec<AudioDevice> {
    sources
        .iter()
        .filter(|source| is_monitor(source))
        .map(|source| AudioDevice {
            id: source.name.clone(),
            label: friendly_monitor_label(source),
        })
        .collect()
}

pub fn card_devices(sources: &[PulseSource]) -> Vec<AudioDevice> {
    mic_devices(sources)
}

pub fn resolve_device(wanted: &str, devices: &[AudioDevice], default_id: &str) -> ResolvedDevice {
    let wanted = wanted.trim();
    if wanted.is_empty() || wanted == "default" {
        return ResolvedDevice {
            capture_id: default_id.to_string(),
            fell_back: false,
            note: String::new(),
        };
    }
    if devices.iter().any(|device| device.id == wanted) {
        return ResolvedDevice {
            capture_id: wanted.to_string(),
            fell_back: false,
            note: String::new(),
        };
    }
    ResolvedDevice {
        capture_id: default_id.to_string(),
        fell_back: true,
        note: "That device is missing. Using Default.".into(),
    }
}

pub fn parse_sink_inputs(text: &str) -> Vec<AppStream> {
    let mut out = Vec::new();
    let mut index = 0u32;
    let mut name = String::new();
    let mut media = String::new();
    let mut binary = String::new();
    let mut sink = String::new();
    let mut node = String::new();
    let mut serial = String::new();
    let mut pid = String::new();
    let flush = |out: &mut Vec<AppStream>,
                 index: u32,
                 name: &mut String,
                 media: &mut String,
                 binary: &mut String,
                 sink: &mut String,
                 node: &mut String,
                 serial: &mut String,
                 pid: &mut String| {
        if index == 0 && name.is_empty() && media.is_empty() {
            return;
        }
        let label = if !name.is_empty() {
            name.clone()
        } else if !media.is_empty() {
            media.clone()
        } else {
            format!("Application {index}")
        };
        out.push(AppStream {
            index,
            name: label,
            binary: binary.clone(),
            sink: sink.clone(),
            node: node.clone(),
            serial: serial.clone(),
            pid: pid.clone(),
        });
        name.clear();
        media.clear();
        binary.clear();
        sink.clear();
        node.clear();
        serial.clear();
        pid.clear();
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Sink Input #") {
            flush(
                &mut out,
                index,
                &mut name,
                &mut media,
                &mut binary,
                &mut sink,
                &mut node,
                &mut serial,
                &mut pid,
            );
            index = rest.trim().parse().unwrap_or(0);
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Sink:") {
            sink = rest.trim().to_string();
        } else if let Some(rest) = property(trimmed, "application.name") {
            name = rest;
        } else if let Some(rest) = property(trimmed, "media.name") {
            media = rest;
        } else if let Some(rest) = property(trimmed, "application.process.binary") {
            binary = rest;
        } else if let Some(rest) = property(trimmed, "node.name") {
            node = rest;
        } else if let Some(rest) = property(trimmed, "object.serial") {
            serial = rest;
        } else if let Some(rest) = property(trimmed, "application.process.id") {
            pid = rest;
        }
    }
    flush(
        &mut out,
        index,
        &mut name,
        &mut media,
        &mut binary,
        &mut sink,
        &mut node,
        &mut serial,
        &mut pid,
    );
    out
}

fn property(line: &str, key: &str) -> Option<String> {
    let prefix = format!("{key} = ");
    let rest = line.strip_prefix(&prefix)?;
    Some(rest.trim().trim_matches('"').to_string())
}

fn ours(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("obst-studio")
        || lower.contains("obstudio")
        || lower == "parec"
        || lower.contains("pw-record")
        || lower.starts_with("off-brand")
        || lower.starts_with("obst-browser")
}

pub fn browser_stream_name(source_id: &str) -> String {
    let clean: String = source_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    if clean.is_empty() {
        "obst-browser".into()
    } else {
        format!("obst-browser-{clean}")
    }
}

pub fn browser_stream_matches(stream: &AppStream, source_id: &str) -> bool {
    let want = browser_stream_name(source_id);
    stream.name.eq_ignore_ascii_case(&want)
        || stream.node.eq_ignore_ascii_case(&want)
        || browser_pid_matches(stream, source_id)
}

static BROWSER_PIDS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

pub fn remember_browser_pid(pid: &str, source_id: &str) {
    if pid.is_empty() {
        return;
    }
    let mut pids = BROWSER_PIDS.lock().unwrap_or_else(|err| err.into_inner());
    pids.retain(|(known, _)| known != pid);
    pids.push((pid.to_string(), source_id.to_string()));
}

pub fn forget_browser_source(source_id: &str) {
    let mut pids = BROWSER_PIDS.lock().unwrap_or_else(|err| err.into_inner());
    pids.retain(|(_, known)| known != source_id);
}

pub fn browser_pid_matches(stream: &AppStream, source_id: &str) -> bool {
    let pids = BROWSER_PIDS.lock().unwrap_or_else(|err| err.into_inner());
    pids.iter()
        .any(|(pid, known)| known == source_id && pid == &stream.pid)
}

pub fn is_browser_audio_stream(stream: &AppStream) -> bool {
    let name = stream.name.to_ascii_lowercase();
    let node = stream.node.to_ascii_lowercase();
    if name.starts_with("obst-browser") || node.starts_with("obst-browser") {
        return true;
    }
    let pids = BROWSER_PIDS.lock().unwrap_or_else(|err| err.into_inner());
    !stream.pid.is_empty() && pids.iter().any(|(pid, _)| pid == &stream.pid)
}

pub fn app_matches(stream: &AppStream, want: &str) -> bool {
    let want = want.trim();
    if want.is_empty() {
        return false;
    }
    let want_l = want.to_ascii_lowercase();
    let name = stream.name.to_ascii_lowercase();
    let binary = stream.binary.to_ascii_lowercase();
    let binary_base = binary.rsplit(['/', '\\']).next().unwrap_or(&binary);
    name == want_l
        || (!binary.is_empty() && (binary == want_l || binary_base == want_l))
        || (!stream.pid.is_empty() && stream.pid == want)
}

pub fn live_app_target(streams: &[AppStream], want: &str) -> Option<String> {
    let stream = streams.iter().find(|stream| app_matches(stream, want))?;
    live_stream_target(stream)
}

pub fn live_stream_target(stream: &AppStream) -> Option<String> {
    if !stream.serial.is_empty() && stream.serial.chars().all(|ch| ch.is_ascii_digit()) {
        return Some(stream.serial.clone());
    }
    if !stream.node.is_empty() && !stream.node.chars().all(|ch| ch.is_ascii_digit()) {
        return Some(stream.node.clone());
    }
    None
}

pub fn target_still_live(streams: &[AppStream], target: &str) -> bool {
    streams.iter().any(|stream| {
        live_stream_target(stream).as_deref() == Some(target)
    })
}

pub fn compositor_capture_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("kwin")
        || lower.contains("xdg-desktop-portal")
        || lower.contains("pipewire")
        || lower.contains("mutter")
        || lower.contains("gnome-shell")
        || lower.contains("screen-cast")
        || lower.contains("screencast")
}

pub fn app_name_for_video_node(node: u32) -> String {
    let out = Command::new("pw-dump").arg(node.to_string()).output();
    let Ok(out) = out else {
        return String::new();
    };
    if !out.status.success() {
        return String::new();
    }
    window_app_from_dump(&String::from_utf8_lossy(&out.stdout), &list_apps())
}

pub fn window_app_from_dump(text: &str, apps: &[AppStream]) -> String {
    if let Some(pid) = json_prop(text, "application.process.id") {
        if !pid.is_empty() {
            if let Some(stream) = apps.iter().find(|stream| stream.pid == pid) {
                if !stream.name.is_empty() && !ours(&stream.name) && !compositor_capture_name(&stream.name)
                {
                    return stream.name.clone();
                }
            }
        }
    }
    for key in [
        "application.name",
        "application.process.binary",
        "media.name",
        "node.name",
    ] {
        if let Some(value) = json_prop(text, key) {
            if !value.is_empty() && !ours(&value) && !compositor_capture_name(&value) {
                return value;
            }
        }
    }
    String::new()
}

fn json_prop(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let start = text.find(&needle)?;
    let rest = text[start + needle.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

pub fn app_choices(streams: &[AppStream]) -> Vec<String> {
    let mut names: Vec<String> = streams
        .iter()
        .filter(|stream| !ours(&stream.name))
        .map(|stream| stream.name.clone())
        .collect();
    names.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    names.dedup();
    names
}

pub fn mix_strips(frames: &[MixFrame], master_mute: bool) -> Vec<i16> {
    let len = frames
        .iter()
        .map(|frame| frame.samples.len())
        .max()
        .unwrap_or(0);
    let mut mixed = vec![0i32; len];
    if !master_mute {
        for frame in frames {
            if frame.muted {
                continue;
            }
            let gain = frame.volume.clamp(0.0, 2.0);
            for (i, sample) in frame.samples.iter().enumerate() {
                mixed[i] += (*sample as f32 * gain) as i32;
            }
        }
    }
    mixed.into_iter().map(soft_limit).collect()
}

pub fn soft_limit(sample: i32) -> i16 {
    let peak = 32767.0f32;
    let knee = 29490.0f32;
    let x = sample as f32;
    let ax = x.abs();
    let y = if ax <= knee {
        ax
    } else {
        let span = peak - knee;
        knee + span * ((ax - knee) / span).tanh()
    };
    let signed = if x < 0.0 { -y } else { y };
    signed.round().clamp(-32768.0, 32767.0) as i16
}

pub fn subtract_stereo(base: &mut [i16], other: &[i16]) {
    for (dst, src) in base.iter_mut().zip(other.iter()) {
        *dst = (*dst as i32 - *src as i32).clamp(-32768, 32767) as i16;
    }
}

pub fn list_sources() -> Vec<PulseSource> {
    let out = Command::new("pactl").args(["list", "sources"]).output();
    match out {
        Ok(o) if o.status.success() => parse_sources(&String::from_utf8_lossy(&o.stdout)),
        _ => Vec::new(),
    }
}

pub fn list_apps() -> Vec<AppStream> {
    let out = Command::new("pactl").args(["list", "sink-inputs"]).output();
    match out {
        Ok(o) if o.status.success() => parse_sink_inputs(&String::from_utf8_lossy(&o.stdout)),
        _ => Vec::new(),
    }
}

pub fn default_source_name() -> String {
    pactl_line(&["get-default-source"]).unwrap_or_else(|| "@DEFAULT_SOURCE@".into())
}

pub fn default_monitor_name() -> String {
    if let Some(sink) = pactl_line(&["get-default-sink"]) {
        if !sink.is_empty() && !sink.starts_with('@') {
            return format!("{sink}.monitor");
        }
    }
    desktop_devices(&list_sources())
        .first()
        .map(|device| device.id.clone())
        .unwrap_or_else(|| "@DEFAULT_MONITOR@".into())
}

pub fn default_source_name_resolved() -> String {
    let name = default_source_name();
    if !name.is_empty() && !name.starts_with('@') {
        return name;
    }
    mic_devices(&list_sources())
        .first()
        .map(|device| device.id.clone())
        .unwrap_or_else(|| "@DEFAULT_SOURCE@".into())
}

fn pactl_line(args: &[&str]) -> Option<String> {
    let out = Command::new("pactl").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

pub fn apply_mixer(samples: &mut [i16], volume: f32, muted: bool, master_mute: bool) {
    let gain = if muted || master_mute { 0.0 } else { volume.clamp(0.0, 2.0) };
    for sample in samples {
        *sample = soft_limit((*sample as f32 * gain).round() as i32);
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

pub fn sample_default_db() -> Option<f32> {
    if test_audio_enabled() {
        return None;
    }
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
    fn test_audio_flag_is_off_unless_set_to_one() {
        let previous = std::env::var_os("OBST_TEST_AUDIO");
        std::env::remove_var("OBST_TEST_AUDIO");
        assert!(!test_audio_enabled());
        std::env::set_var("OBST_TEST_AUDIO", "1");
        assert!(test_audio_enabled());
        match previous {
            Some(value) => std::env::set_var("OBST_TEST_AUDIO", value),
            None => std::env::remove_var("OBST_TEST_AUDIO"),
        }
    }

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
    fn gate_closes_on_silence_and_compressor_changes_a_loud_frame() {
        let mut quiet = vec![0.0001f32; 480];
        let mut open = true;
        apply_gate(&mut quiet, &mut open, true);
        assert!(!open);
        assert!(quiet.iter().all(|sample| *sample == 0.0));
        let mut loud = vec![0.5f32; 480];
        let before = loud[0];
        apply_compressor(&mut loud, true);
        assert_ne!(loud[0], before);
        let mut untouched = vec![0.5f32; 8];
        apply_compressor(&mut untouched, false);
        assert_eq!(untouched[0], 0.5);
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

    const SOURCES: &str = "\
Source #1
	Name: alsa_output.hdmi.monitor
	Description: Monitor of GA106 HDMI [VG252Q]
	Monitor of Sink: alsa_output.hdmi
Source #2
	Name: alsa_input.snowball
	Description: Blue Snowball Mono
	Monitor of Sink: n/a
Source #3
	Name: alsa_input.c920
	Description: C920 HD Pro Webcam Analog Stereo
	Monitor of Sink: n/a
Source #4
	Name: alsa_output.pci.monitor
	Description: Monitor of Built-in Audio Analog Stereo
	Monitor of Sink: alsa_output.pci
Source #5
	Name: alsa_input.pci
	Description: Built-in Audio Analog Stereo
	Monitor of Sink: n/a
";

    #[test]
    fn mic_list_excludes_monitors_and_desktop_list_keeps_only_monitors() {
        let sources = parse_sources(SOURCES);
        let mics = mic_devices(&sources);
        let desktop = desktop_devices(&sources);
        assert!(mics.iter().all(|d| !d.id.ends_with(".monitor")));
        assert!(mics.iter().any(|d| d.label == "Blue Snowball Mono"));
        assert!(mics.iter().any(|d| d.label == "C920 HD Pro Webcam Analog Stereo"));
        assert!(!mics.iter().any(|d| d.label.contains("Monitor")));
        assert!(desktop.iter().all(|d| d.id.ends_with(".monitor")));
        let remap = PulseSource {
            name: "blue_snowball".into(),
            description: "Blue Snowball Mono".into(),
            monitor_of_sink: "virt_mic.monitor".into(),
        };
        assert!(!mic_devices(&[remap.clone()]).is_empty());
        assert!(desktop_devices(&[remap]).is_empty());
        assert!(desktop.iter().any(|d| d.label.contains("Built-in Audio")));
        assert!(!desktop.iter().any(|d| d.id == "alsa_input.snowball"));
        let cards = card_devices(&sources);
        assert!(cards.iter().all(|d| !d.id.ends_with(".monitor")));
    }

    #[test]
    fn missing_device_falls_back_to_default_and_returns_when_it_reappears() {
        let sources = parse_sources(SOURCES);
        let mics = mic_devices(&sources);
        let missing = resolve_device("alsa_input.gone", &mics, "alsa_input.c920");
        assert!(missing.fell_back);
        assert_eq!(missing.capture_id, "alsa_input.c920");
        assert!(missing.note.contains("Default"));
        let back = resolve_device("alsa_input.snowball", &mics, "alsa_input.c920");
        assert!(!back.fell_back);
        assert_eq!(back.capture_id, "alsa_input.snowball");
        let default = resolve_device("", &mics, "alsa_input.c920");
        assert_eq!(default.capture_id, "alsa_input.c920");
        assert!(!default.fell_back);
    }

    #[test]
    fn sink_inputs_become_application_names() {
        let text = "\
Sink Input #12
	Sink: 1
	application.name = \"Firefox\"
	media.name = \"AudioCallbackDriver\"
	node.name = \"Firefox\"
Sink Input #13
	Sink: 1
	application.name = \"Discord\"
	media.name = \"playback\"
Sink Input #14
	Sink: 1
	application.name = \"obst-studio\"
	media.name = \"capture\"
";
        let apps = parse_sink_inputs(text);
        let names = app_choices(&apps);
        assert_eq!(names, vec!["Discord".to_string(), "Firefox".to_string()]);
        assert!(!names.iter().any(|n| n == "obst-studio"));
    }

    #[test]
    fn browser_source_streams_match_their_pulse_identity() {
        assert_eq!(browser_stream_name("alert/widget"), "obst-browser-alert-widget");
        let text = "\
Sink Input #21
	application.name = \"obst-browser-alerts\"
	media.name = \"obst-browser-alerts\"
	application.process.binary = \"WebKitWebProcess\"
	object.serial = \"44\"
	node.name = \"obst-browser-alerts\"
Sink Input #22
	application.name = \"Firefox\"
	application.process.binary = \"firefox\"
	object.serial = \"45\"
";
        let apps = parse_sink_inputs(text);
        assert!(browser_stream_matches(&apps[0], "alerts"));
        assert!(!browser_stream_matches(&apps[1], "alerts"));
        assert!(is_browser_audio_stream(&apps[0]));
        assert!(!is_browser_audio_stream(&apps[1]));
        assert!(!app_choices(&apps).iter().any(|name| name.starts_with("obst-browser")));
        let dock = parse_sink_inputs(
            "Sink Input #23\n\tapplication.name = \"obst-studio\"\n\tapplication.process.binary = \"WebKitWebProcess\"\n\tobject.serial = \"46\"\n\tnode.name = \"obst-studio\"\n",
        );
        assert!(!is_browser_audio_stream(&dock[0]));
        let second = parse_sink_inputs(
            "Sink Input #24\n\tapplication.name = \"obst-browser-speech\"\n\tmedia.name = \"obst-browser-speech\"\n\tapplication.process.binary = \"WebKitWebProcess\"\n\tobject.serial = \"47\"\n\tnode.name = \"obst-browser-speech\"\n",
        );
        assert!(browser_stream_matches(&second[0], "speech"));
        assert!(!browser_stream_matches(&second[0], "alerts"));
    }

    #[test]
    fn several_strips_mix_and_a_muted_strip_stays_out() {
        let mic = MixFrame {
            samples: vec![1000, 1000],
            volume: 1.0,
            muted: false,
        };
        let desktop = MixFrame {
            samples: vec![500, -500],
            volume: 1.0,
            muted: false,
        };
        let app = MixFrame {
            samples: vec![200, 200],
            volume: 0.5,
            muted: false,
        };
        let muted = MixFrame {
            samples: vec![9000, 9000],
            volume: 1.0,
            muted: true,
        };
        let mixed = mix_strips(&[mic, desktop, app, muted], false);
        assert_eq!(mixed, vec![1600, 600]);
        let silent = mix_strips(
            &[MixFrame {
                samples: vec![1000, 1000],
                volume: 1.0,
                muted: false,
            }],
            true,
        );
        assert_eq!(silent, vec![0, 0]);
    }

    #[test]
    fn desktop_mix_drops_an_app_that_has_its_own_strip() {
        let mut desktop = vec![1500i16, 500];
        let app = vec![1000i16, 1000];
        subtract_stereo(&mut desktop, &app);
        assert_eq!(desktop, vec![500, -500]);
    }

    #[test]
    fn stale_or_missing_app_targets_never_resolve_to_a_microphone() {
        let live = parse_sink_inputs(
            "Sink Input #21\n\tapplication.name = \"Firefox\"\n\tapplication.process.binary = \"firefox\"\n\tobject.serial = \"88\"\n\tnode.name = \"Firefox\"\n",
        );
        assert_eq!(live_app_target(&live, "Firefox").as_deref(), Some("88"));
        assert_eq!(live_app_target(&live, "firefox").as_deref(), Some("88"));
        assert!(live_app_target(&live, "@spawn/desktop").is_none());
        assert!(live_app_target(&live, "Fire").is_none());
        assert!(live_app_target(&[], "Firefox").is_none());
        let firefox = parse_sink_inputs(
            "Sink Input #21\n\tapplication.name = \"Firefox\"\n\tapplication.process.binary = \"firefox\"\n\tapplication.process.id = \"4242\"\n\tobject.serial = \"88\"\n",
        );
        let dump = r#"{"application.process.id":"4242","node.name":"kwin_wayland","media.name":"kwin_wayland"}"#;
        assert_eq!(window_app_from_dump(dump, &firefox), "Firefox");
        assert!(compositor_capture_name("kwin_wayland"));
        assert_eq!(
            window_app_from_dump(
                r#"{"node.name":"kwin_wayland","media.name":"screen-cast"}"#,
                &firefox
            ),
            ""
        );
        let stale = parse_sink_inputs(
            "Sink Input #21\n\tapplication.name = \"Firefox\"\n",
        );
        assert!(live_stream_target(&stale[0]).is_none());
        assert!(!target_still_live(&live, "21"));
        assert!(target_still_live(&live, "88"));
    }

    #[test]
    fn boosted_mix_soft_limits_instead_of_hard_clipping() {
        let mixed = mix_strips(
            &[MixFrame {
                samples: vec![20000, -20000],
                volume: 2.0,
                muted: false,
            }],
            false,
        );
        assert!(mixed[0] < 32767, "{}", mixed[0]);
        assert!(mixed[0] > 29490, "{}", mixed[0]);
        assert!(mixed[1] > -32768, "{}", mixed[1]);
        assert_eq!(soft_limit(1000), 1000);
    }
}
