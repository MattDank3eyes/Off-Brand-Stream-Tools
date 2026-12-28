use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::audio::{self, MixFrame};
use crate::model::MixerStrip;

static WINDOW_AUDIO: AtomicBool = AtomicBool::new(false);
static WINDOW_CAPTURE_LIVE: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug)]
pub struct StripSpec {
    pub id: String,
    pub kind: String,
    pub device: String,
    pub app_name: String,
    pub volume: f32,
    pub muted: bool,
}

impl StripSpec {
    pub fn from_strip(strip: &MixerStrip) -> Self {
        Self {
            id: strip.id.clone(),
            kind: strip.kind_name().to_string(),
            device: strip.device.clone(),
            app_name: strip.app_name.clone(),
            volume: strip.volume,
            muted: strip.muted,
        }
    }
}

struct Tap {
    key: String,
    pcm: Arc<Mutex<Vec<i16>>>,
    level: Arc<Mutex<f32>>,
    note: Arc<Mutex<String>>,
    stop: Arc<AtomicBool>,
}

pub struct MixerHub {
    pub pcm: Arc<Mutex<Vec<i16>>>,
    levels: Arc<Mutex<HashMap<String, f32>>>,
    notes: Arc<Mutex<HashMap<String, String>>>,
    specs: Arc<Mutex<Vec<StripSpec>>>,
    master_mute: Arc<AtomicBool>,
    window_audio: Arc<AtomicBool>,
    rnnoise: Arc<AtomicBool>,
    gate: Arc<AtomicBool>,
    compressor: Arc<AtomicBool>,
    alert_pcm: Arc<Mutex<Vec<i16>>>,
    bot_pcm: Arc<Mutex<Vec<i16>>>,
    stop: Arc<AtomicBool>,
}

impl MixerHub {
    pub fn start(rnnoise: bool) -> Self {
        let hub = Self {
            pcm: Arc::new(Mutex::new(Vec::new())),
            levels: Arc::new(Mutex::new(HashMap::new())),
            notes: Arc::new(Mutex::new(HashMap::new())),
            specs: Arc::new(Mutex::new(Vec::new())),
            master_mute: Arc::new(AtomicBool::new(false)),
            window_audio: Arc::new(AtomicBool::new(false)),
            rnnoise: Arc::new(AtomicBool::new(rnnoise)),
            gate: Arc::new(AtomicBool::new(false)),
            compressor: Arc::new(AtomicBool::new(false)),
            alert_pcm: Arc::new(Mutex::new(Vec::new())),
            bot_pcm: Arc::new(Mutex::new(Vec::new())),
            stop: Arc::new(AtomicBool::new(false)),
        };
        let pcm = hub.pcm.clone();
        let levels = hub.levels.clone();
        let notes = hub.notes.clone();
        let specs = hub.specs.clone();
        let master = hub.master_mute.clone();
        let window_audio = hub.window_audio.clone();
        let rnnoise = hub.rnnoise.clone();
        let gate = hub.gate.clone();
        let compressor = hub.compressor.clone();
        let alert_pcm = hub.alert_pcm.clone();
        let bot_pcm = hub.bot_pcm.clone();
        let stop = hub.stop.clone();
        thread::spawn(move || {
            mix_loop(
                pcm,
                levels,
                notes,
                specs,
                master,
                window_audio,
                rnnoise,
                gate,
                compressor,
                alert_pcm,
                bot_pcm,
                stop,
            )
        });
        let browser_pcm = hub.alert_pcm.clone();
        let browser_stop = hub.stop.clone();
        thread::spawn(move || capture_browser_audio(browser_pcm, browser_stop));
        hub
    }

    pub fn sync(
        &self,
        strips: &[MixerStrip],
        master_mute: bool,
        window_audio: bool,
        rnnoise: bool,
        gate: bool,
        compressor: bool,
    ) {
        *self.specs.lock() = strips.iter().map(StripSpec::from_strip).collect();
        self.master_mute.store(master_mute, Ordering::Relaxed);
        self.window_audio.store(window_audio, Ordering::Relaxed);
        WINDOW_AUDIO.store(window_audio, Ordering::Relaxed);
        self.rnnoise.store(rnnoise, Ordering::Relaxed);
        self.gate.store(gate, Ordering::Relaxed);
        self.compressor.store(compressor, Ordering::Relaxed);
    }

    pub fn push_alert(&self, samples: &[i16]) {
        push_limited(&self.alert_pcm, samples);
    }

    pub fn push_bot(&self, samples: &[i16]) {
        push_limited(&self.bot_pcm, samples);
    }

    pub fn level(&self, id: &str) -> f32 {
        self.levels.lock().get(id).copied().unwrap_or(-60.0)
    }

    pub fn note(&self, id: &str) -> String {
        self.notes.lock().get(id).cloned().unwrap_or_default()
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn mix_loop(
    pcm: Arc<Mutex<Vec<i16>>>,
    levels: Arc<Mutex<HashMap<String, f32>>>,
    notes: Arc<Mutex<HashMap<String, String>>>,
    specs: Arc<Mutex<Vec<StripSpec>>>,
    master: Arc<AtomicBool>,
    window_audio: Arc<AtomicBool>,
    rnnoise: Arc<AtomicBool>,
    gate: Arc<AtomicBool>,
    compressor: Arc<AtomicBool>,
    alert_pcm: Arc<Mutex<Vec<i16>>>,
    bot_pcm: Arc<Mutex<Vec<i16>>>,
    stop: Arc<AtomicBool>,
) {
    let mut taps: HashMap<String, Tap> = HashMap::new();
    let mut last_scan = Instant::now() - Duration::from_secs(2);
    while !stop.load(Ordering::SeqCst) {
        if last_scan.elapsed() >= Duration::from_millis(400) {
            let current = specs.lock().clone();
            sync_taps(
                &mut taps,
                &current,
                rnnoise.clone(),
                gate.clone(),
                compressor.clone(),
            );
            last_scan = Instant::now();
        }
        let current = specs.lock().clone();
        let mut frames = Vec::new();
        let mut app_raw: Vec<Vec<i16>> = Vec::new();
        let mut alert_raw = Vec::new();
        let mut bot_raw = Vec::new();
        let mut desktop_index = None;
        for spec in &current {
            if !matches!(
                spec.kind.as_str(),
                "mic" | "desktop" | "card" | "app" | "window" | "alert" | "bot"
            ) {
                continue;
            }
            let samples = if spec.kind == "alert" {
                take_stereo(&alert_pcm)
            } else if spec.kind == "bot" {
                take_stereo(&bot_pcm)
            } else {
                taps.get(&spec.id)
                    .map(|tap| take_stereo(&tap.pcm))
                    .unwrap_or_else(|| vec![0; 960])
            };
            if spec.kind == "alert" || spec.kind == "bot" {
                let mut floats = Vec::with_capacity(samples.len());
                for sample in &samples {
                    floats.push(*sample as f32 / 32768.0);
                }
                levels
                    .lock()
                    .insert(spec.id.clone(), audio::rms_db(&floats));
                if spec.kind == "alert" {
                    alert_raw = samples.clone();
                } else {
                    bot_raw = samples.clone();
                }
            }
            if let Some(tap) = taps.get(&spec.id) {
                levels.lock().insert(spec.id.clone(), *tap.level.lock());
                let note = tap.note.lock().clone();
                if note.is_empty() {
                    notes.lock().remove(&spec.id);
                } else {
                    notes.lock().insert(spec.id.clone(), note);
                }
            }
            if spec.kind == "app" || spec.kind == "window" {
                app_raw.push(samples.clone());
            }
            if spec.kind == "desktop" {
                desktop_index = Some(frames.len());
            }
            let isolate = desktop_isolated_by_window(
                window_audio.load(Ordering::Relaxed),
                crate::portal::cast_pick().window,
                WINDOW_CAPTURE_LIVE.load(Ordering::Relaxed),
            ) && spec.kind == "desktop";
            frames.push(MixFrame {
                samples,
                volume: spec.volume,
                muted: spec.muted || isolate,
            });
        }
        if let Some(index) = desktop_index {
            for app in &app_raw {
                audio::subtract_stereo(&mut frames[index].samples, app);
            }

            if !alert_raw.is_empty() {
                audio::subtract_stereo(&mut frames[index].samples, &alert_raw);
            }
            if !bot_raw.is_empty() {
                audio::subtract_stereo(&mut frames[index].samples, &bot_raw);
            }
        }
        let mixed = audio::mix_strips(&frames, master.load(Ordering::Relaxed));
        if !mixed.is_empty() {
            let mut queue = pcm.lock();
            queue.extend_from_slice(&mixed);
            if queue.len() > 48000 {
                let extra = queue.len() - 48000;
                queue.drain(0..extra);
            }
        }
        thread::sleep(Duration::from_millis(10));
    }
    for tap in taps.values() {
        tap.stop.store(true, Ordering::SeqCst);
    }
}

fn sync_taps(
    taps: &mut HashMap<String, Tap>,
    specs: &[StripSpec],
    rnnoise: Arc<AtomicBool>,
    gate: Arc<AtomicBool>,
    compressor: Arc<AtomicBool>,
) {
    let live: Vec<String> = specs
        .iter()
        .filter(|spec| matches!(spec.kind.as_str(), "mic" | "desktop" | "card" | "app" | "window"))
        .map(|spec| spec.id.clone())
        .collect();
    taps.retain(|id, tap| {
        let keep = live.iter().any(|live_id| live_id == id);
        if !keep {
            tap.stop.store(true, Ordering::SeqCst);
        }
        keep
    });
    for spec in specs {
        if !matches!(spec.kind.as_str(), "mic" | "desktop" | "card" | "app" | "window") {
            continue;
        }
        let key = tap_key(spec);
        let restart = taps.get(&spec.id).map(|tap| tap.key != key).unwrap_or(true);
        if restart {
            if let Some(old) = taps.remove(&spec.id) {
                old.stop.store(true, Ordering::SeqCst);
            }
            taps.insert(
                spec.id.clone(),
                start_tap(spec, key, rnnoise.clone(), gate.clone(), compressor.clone()),
            );
        }
    }
}

fn tap_key(spec: &StripSpec) -> String {
    format!("{}|{}|{}", spec.kind, spec.device, spec.app_name)
}

fn start_tap(
    spec: &StripSpec,
    key: String,
    rnnoise: Arc<AtomicBool>,
    gate: Arc<AtomicBool>,
    compressor: Arc<AtomicBool>,
) -> Tap {
    let tap = Tap {
        key,
        pcm: Arc::new(Mutex::new(Vec::new())),
        level: Arc::new(Mutex::new(-60.0)),
        note: Arc::new(Mutex::new(String::new())),
        stop: Arc::new(AtomicBool::new(false)),
    };
    let pcm = tap.pcm.clone();
    let level = tap.level.clone();
    let note = tap.note.clone();
    let stop = tap.stop.clone();
    let spec = spec.clone();
    thread::spawn(move || capture_strip(spec, rnnoise, gate, compressor, pcm, level, note, stop));
    tap
}

fn capture_strip(
    spec: StripSpec,
    rnnoise: Arc<AtomicBool>,
    gate: Arc<AtomicBool>,
    compressor: Arc<AtomicBool>,
    pcm: Arc<Mutex<Vec<i16>>>,
    level: Arc<Mutex<f32>>,
    note: Arc<Mutex<String>>,
    stop: Arc<AtomicBool>,
) {
    let mut denoise = nnnoiseless::DenoiseState::new();
    while !stop.load(Ordering::SeqCst) {
        let target = resolve_target(&spec);
        if target.capture.is_empty() {
            *note.lock() = target.note;
            *level.lock() = -60.0;
            thread::sleep(Duration::from_millis(300));
            continue;
        }
        *note.lock() = target.note.clone();
        let mut child = match open_capture(&target.capture, spec.kind == "mic") {
            Ok(child) => child,
            Err(err) => {
                *note.lock() = err;
                thread::sleep(Duration::from_millis(400));
                continue;
            }
        };
        let Some(mut stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            thread::sleep(Duration::from_millis(400));
            continue;
        };
        let watch = Arc::new(AtomicBool::new(false));
        if let Some(app) = target.capture.strip_prefix("app:") {
            let app = app.to_string();
            let watch_flag = watch.clone();
            let stop_flag = stop.clone();
            let pid = child.id();
            thread::spawn(move || {
                while !watch_flag.load(Ordering::SeqCst) && !stop_flag.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(400));
                    if !audio::target_still_live(&audio::list_apps(), &app) {
                        let _ = Command::new("kill")
                            .args(["-TERM", &pid.to_string()])
                            .status();
                        break;
                    }
                }
            });
        }
        if spec.kind == "mic" {
            read_mic(
                &mut stdout,
                &rnnoise,
                &gate,
                &compressor,
                &mut denoise,
                &pcm,
                &level,
                &stop,
            );
        } else {
            read_stereo(&mut stdout, &pcm, &level, &stop);
        }
        watch.store(true, Ordering::SeqCst);
        let _ = child.kill();
        let _ = child.wait();
        if stop.load(Ordering::SeqCst) {
            break;
        }
        thread::sleep(Duration::from_millis(200));
    }
}

struct Target {
    capture: String,
    note: String,
}

fn resolve_target(spec: &StripSpec) -> Target {
    match spec.kind.as_str() {
        "desktop" => {
            let devices = audio::desktop_devices(&audio::list_sources());
            let resolved =
                audio::resolve_device(&spec.device, &devices, &audio::default_monitor_name());
            Target {
                capture: resolved.capture_id,
                note: resolved.note,
            }
        }
        "app" => app_target(&spec.app_name),
        "window" => window_target(),
        _ => {
            let devices = audio::mic_devices(&audio::list_sources());
            let resolved = audio::resolve_device(
                &spec.device,
                &devices,
                &audio::default_source_name_resolved(),
            );
            Target {
                capture: resolved.capture_id,
                note: resolved.note,
            }
        }
    }
}

fn open_capture(target: &str, mic: bool) -> Result<Child, String> {
    if let Some(index) = target.strip_prefix("app:") {
        return open_app(index);
    }
    if audio::test_audio_enabled() {
        return Err("test audio".into());
    }
    if Command::new("parec")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
    {
        let channels = if mic { "1" } else { "2" };
        return Command::new("parec")
            .args([
                "-d",
                target,
                "--rate=48000",
                &format!("--channels={channels}"),
                "--format=s16le",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| err.to_string());
    }
    Command::new(crate::encode::ffmpeg_bin())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            pulse_or_native(),
            "-i",
            target,
            "-ac",
            if mic { "1" } else { "2" },
            "-ar",
            "48000",
            "-f",
            "s16le",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| err.to_string())
}

fn pulse_or_native() -> &'static str {
    if cfg!(target_os = "linux") {
        "pulse"
    } else if cfg!(target_os = "macos") {
        "avfoundation"
    } else {
        "dshow"
    }
}

fn app_target(name: &str) -> Target {
    let apps = audio::list_apps();
    if let Some(target) = audio::live_app_target(&apps, name) {
        Target {
            capture: format!("app:{target}"),
            note: String::new(),
        }
    } else {
        Target {
            capture: String::new(),
            note: format!("Waiting for {name}"),
        }
    }
}

fn window_target() -> Target {
    let pick = crate::portal::cast_pick();
    if !window_audio_should_capture(
        WINDOW_AUDIO.load(Ordering::Relaxed),
        pick.active,
        pick.window,
    ) {
        return Target {
            capture: String::new(),
            note: "Window audio is idle while a full screen is captured.".into(),
        };
    }
    let pick = crate::portal::cast_pick();
    let name = audio::app_name_for_video_node(pick.node);
    if name.is_empty() {
        WINDOW_CAPTURE_LIVE.store(false, Ordering::Relaxed);
        return Target {
            capture: String::new(),
            note: "Waiting for the selected window audio.".into(),
        };
    }
    let target = app_target(&name);
    WINDOW_CAPTURE_LIVE.store(!target.capture.is_empty(), Ordering::Relaxed);
    target
}

fn open_app_or_pulse(target: &str, sink_index: u32) -> Result<Child, String> {
    let pipewire = Command::new("pw-cli")
        .args(["info", "0"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    match if pipewire { open_app(target) } else { Err("PipeWire is not running.".into()) } {
        Ok(child) => Ok(child),
        Err(err) => {
            if audio::test_audio_enabled() {
                return Err(err);
            }
            if Command::new("parec")
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
            {
                return Command::new("parec")
                    .args([
                        &format!("--monitor-stream={sink_index}"),
                        "--rate=48000",
                        "--channels=2",
                        "--format=s16le",
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|spawn| spawn.to_string());
            }
            Err(err)
        }
    }
}

fn open_app(target: &str) -> Result<Child, String> {
    if audio::test_audio_enabled() {
        return Err("test audio".into());
    }
    let apps = audio::list_apps();
    if !audio::target_still_live(&apps, target) {
        return Err("The application audio target is gone.".into());
    }
    if Command::new("pw-record")
        .arg("--help")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
    {
        return Command::new("pw-record")
            .args([
                "--target",
                target,
                "--rate",
                "48000",
                "--channels",
                "2",
                "--format",
                "s16",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| err.to_string());
    }
    Err("Application audio capture needs PipeWire pw-record.".into())
}

fn read_mic(
    stdout: &mut impl Read,
    rnnoise: &Arc<AtomicBool>,
    gate: &Arc<AtomicBool>,
    compressor: &Arc<AtomicBool>,
    state: &mut nnnoiseless::DenoiseState,
    pcm: &Arc<Mutex<Vec<i16>>>,
    level: &Arc<Mutex<f32>>,
    stop: &Arc<AtomicBool>,
) {
    let mut raw = vec![0u8; 480 * 2];
    let mut gate_open = true;
    while !stop.load(Ordering::SeqCst) {
        if stdout.read_exact(&mut raw).is_err() {
            break;
        }
        let mut frame = vec![0f32; 480];
        for (i, chunk) in raw.chunks_exact(2).enumerate() {
            let sample = i16::from_le_bytes([chunk[0], chunk[1]]);
            frame[i] = sample as f32 / 32768.0;
        }
        let mut cleaned = audio::prepare_mic_frame(state, &frame, rnnoise.load(Ordering::Relaxed));
        audio::apply_gate(&mut cleaned, &mut gate_open, gate.load(Ordering::Relaxed));
        audio::apply_compressor(&mut cleaned, compressor.load(Ordering::Relaxed));
        *level.lock() = audio::rms_db(&cleaned);
        let mut stereo = Vec::with_capacity(960);
        for sample in cleaned {
            let v = (sample.clamp(-1.0, 1.0) * 32767.0) as i16;
            stereo.push(v);
            stereo.push(v);
        }
        push_pcm(pcm, &stereo);
    }
}

fn read_stereo(
    stdout: &mut impl Read,
    pcm: &Arc<Mutex<Vec<i16>>>,
    level: &Arc<Mutex<f32>>,
    stop: &Arc<AtomicBool>,
) {
    let mut raw = vec![0u8; 960 * 2];
    let mut skipped_wav = false;
    while !stop.load(Ordering::SeqCst) {
        if stdout.read_exact(&mut raw).is_err() {
            break;
        }
        if !skipped_wav && raw.starts_with(b"RIFF") {
            skipped_wav = true;

            if raw.len() >= 44 {
                let mut rest = raw[44..].to_vec();
                let mut more = vec![0u8; 44];
                if stdout.read_exact(&mut more).is_ok() {
                    rest.extend_from_slice(&more);
                }
                push_s16(pcm, level, &rest);
                continue;
            }
        }
        skipped_wav = true;
        push_s16(pcm, level, &raw);
    }
}

fn push_s16(pcm: &Arc<Mutex<Vec<i16>>>, level: &Arc<Mutex<f32>>, raw: &[u8]) {
    let mut samples = Vec::with_capacity(raw.len() / 2);
    let mut floats = Vec::with_capacity(raw.len() / 2);
    for chunk in raw.chunks_exact(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]);
        samples.push(sample);
        floats.push(sample as f32 / 32768.0);
    }
    *level.lock() = audio::rms_db(&floats);
    push_pcm(pcm, &samples);
}

fn push_pcm(pcm: &Arc<Mutex<Vec<i16>>>, samples: &[i16]) {
    let mut queue = pcm.lock();
    queue.extend_from_slice(samples);
    if queue.len() > 48000 {
        let extra = queue.len() - 48000;
        queue.drain(0..extra);
    }
}

fn push_limited(pcm: &Arc<Mutex<Vec<i16>>>, samples: &[i16]) {
    let mut queue = pcm.lock();
    queue.extend_from_slice(samples);
    if queue.len() > 48000 * 2 {
        let extra = queue.len() - 48000 * 2;
        queue.drain(0..extra);
    }
}

pub fn window_audio_should_capture(isolate: bool, pick_active: bool, pick_window: bool) -> bool {
    isolate && pick_active && pick_window
}

pub fn desktop_isolated_by_window(isolate: bool, pick_window: bool, window_live: bool) -> bool {
    isolate && pick_window && window_live
}

fn capture_browser_audio(alert_pcm: Arc<Mutex<Vec<i16>>>, stop: Arc<AtomicBool>) {
    let mut taps: HashMap<String, Tap> = HashMap::new();
    while !stop.load(Ordering::SeqCst) {
        if audio::test_audio_enabled() {
            thread::sleep(Duration::from_millis(300));
            continue;
        }
        let streams = audio::list_apps();
        let live: Vec<(String, u32)> = streams
            .iter()
            .filter(|stream| audio::is_browser_audio_stream(stream))
            .map(|stream| {
                let target = audio::live_stream_target(stream)
                    .unwrap_or_else(|| format!("sink-input-{}", stream.index));
                (target, stream.index)
            })
            .collect();
        taps.retain(|target, tap| {
            let keep = live.iter().any(|(live_id, _)| live_id == target);
            if !keep {
                tap.stop.store(true, Ordering::SeqCst);
            }
            keep
        });
        for (target, index) in &live {
            if taps.contains_key(target) {
                continue;
            }
            let tap = Tap {
                key: target.clone(),
                pcm: Arc::new(Mutex::new(Vec::new())),
                level: Arc::new(Mutex::new(-60.0)),
                note: Arc::new(Mutex::new(String::new())),
                stop: Arc::new(AtomicBool::new(false)),
            };
            let level = tap.level.clone();
            let tap_stop = tap.stop.clone();
            let hub_stop = stop.clone();
            let capture = target.clone();
            let sink_index = *index;
            let alert = alert_pcm.clone();
            thread::spawn(move || {
                let Ok(mut child) = open_app_or_pulse(&capture, sink_index) else {
                    return;
                };
                let Some(mut stdout) = child.stdout.take() else {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                };
                let pid = child.id();
                let watch_stop = tap_stop.clone();
                let watch_hub = hub_stop.clone();
                thread::spawn(move || {
                    while !watch_stop.load(Ordering::SeqCst) && !watch_hub.load(Ordering::SeqCst) {
                        thread::sleep(Duration::from_millis(200));
                    }
                    let _ = Command::new("kill")
                        .args(["-TERM", &pid.to_string()])
                        .status();
                });
                read_stereo(&mut stdout, &alert, &level, &tap_stop);
                tap_stop.store(true, Ordering::SeqCst);
                let _ = child.kill();
                let _ = child.wait();
            });
            taps.insert(target.clone(), tap);
        }
        thread::sleep(Duration::from_millis(400));
    }
    for tap in taps.values() {
        tap.stop.store(true, Ordering::SeqCst);
    }
}

fn take_stereo(pcm: &Arc<Mutex<Vec<i16>>>) -> Vec<i16> {
    let mut queue = pcm.lock();
    if queue.len() >= 960 {
        queue.drain(..960).collect()
    } else if queue.is_empty() {
        vec![0; 960]
    } else {
        let mut got: Vec<i16> = queue.drain(..).collect();
        got.resize(960, 0);
        got
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_audio_isolation_captures_only_a_selected_window() {
        assert!(!window_audio_should_capture(false, true, true));
        assert!(!window_audio_should_capture(true, true, false));
        assert!(!window_audio_should_capture(true, false, true));
        assert!(window_audio_should_capture(true, true, true));
    }

    #[test]
    fn desktop_stays_audible_until_window_audio_has_an_app_stream() {
        assert!(!desktop_isolated_by_window(true, true, false));
        assert!(desktop_isolated_by_window(true, true, true));
        assert!(!desktop_isolated_by_window(true, false, true));
    }
}
