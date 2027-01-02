use std::fs::{self, File};
use std::io::{Read, Write};
#[cfg(any(not(unix), test))]
use std::net::{TcpListener, TcpStream};
#[cfg(all(unix, not(test)))]
use std::net::TcpStream;
#[cfg(unix)]
use std::os::fd::{FromRawFd, RawFd};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::account;
use crate::composite;
use crate::congestion::Meter;
use crate::dynamic_bitrate::{self, Controller, DynamicState};
use crate::encode::{self, EncodeProfile};
use crate::model::Studio;
use crate::persist;
use crate::redact::redact;
use crate::relay::{self, Relay};
use crate::rtmp::{self, RtmpTarget};
use crate::stream_log;

#[derive(Clone, Debug, Default)]
pub struct LiveSnapshot {
    pub frames: u64,
    pub bytes: u64,
    pub kbps: u32,
    pub error: Option<String>,
    pub destinations: Vec<(String, String)>,
    pub dropped_frames: u64,
    pub fps: f32,
    pub dynamic_state: String,
    pub live: bool,
    pub recording: bool,
    pub notes: Vec<String>,
}

struct DestOutput {
    id: String,
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

struct CombinedStop {
    global: Arc<AtomicBool>,
    dest: Arc<AtomicBool>,
}

impl CombinedStop {
    fn load(&self) -> bool {
        self.global.load(Ordering::SeqCst) || self.dest.load(Ordering::SeqCst)
    }
}

pub struct LiveSession {
    pub profile: EncodeProfile,
    pub started: Instant,
    pub relay_port: u16,
    solo_url: Option<String>,
    stop: Arc<AtomicBool>,
    frames: Arc<Mutex<u64>>,
    bytes: Arc<Mutex<u64>>,
    error: Arc<Mutex<Option<String>>>,
    encoder: Option<Child>,
    relay: Option<Relay>,
    pump: Option<JoinHandle<()>>,
    audio: Option<JoinHandle<()>>,
    audio_in: Arc<Mutex<Vec<i16>>>,
    mic_pcm: Arc<Mutex<Option<Arc<Mutex<Vec<i16>>>>>>,
    mic_mix: Arc<Mutex<(f32, bool, bool)>>,
    video_in: Arc<Mutex<Option<ChildStdin>>>,
    latest_frame: Arc<Mutex<Option<Vec<u8>>>>,
    dropped_frames: Arc<std::sync::atomic::AtomicU64>,
    writer: Option<JoinHandle<()>>,
    stdin_epoch: Arc<std::sync::atomic::AtomicU64>,
    snapshot: Arc<Mutex<LiveSnapshot>>,
    dest_status: Arc<Mutex<Vec<(String, String)>>>,
    record: Option<Child>,
    record_stop: Option<Arc<AtomicBool>>,
    record_join: Option<JoinHandle<()>>,
    pub record_path: Option<PathBuf>,
    remux: Vec<Child>,
    outputs: Vec<DestOutput>,
    output_stop: Arc<AtomicBool>,
    profile_root: PathBuf,
    rate_mark: Mutex<Instant>,
    rate_frames: Mutex<u64>,
    rate_fps: Mutex<f32>,
    pub published: Arc<Mutex<Vec<String>>>,
    pub output_notes: Arc<Mutex<Vec<String>>>,
    recording_dir: PathBuf,
    recording_format: String,
    congestion: Meter,
    bitrate: Controller,
    audio_out: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    reconfiguring: Arc<AtomicBool>,
    bitrate_grace_until: Instant,
    last_bitrate_tick: Instant,
    ts_clock: Arc<Mutex<TsClock>>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
}

impl LiveSession {
    pub fn start(studio: &Studio, profile_root: &PathBuf, record: bool) -> anyhow::Result<Self> {
        let enabled: Vec<String> = studio
            .destinations
            .iter()
            .filter(|d| d.enabled)
            .map(|d| d.id.clone())
            .collect();
        let rumble_solo = enabled.len() == 1 && (enabled[0] == "rumble" || enabled[0] == "rumble-studio");
        let mut profile = EncodeProfile::from_studio(
            &studio.output_size,
            studio.output_fps,
            studio.video_kbps,
            rumble_solo,
            studio.software_encode,
        );
        profile.apply_studio(studio);
        let start_kbps = profile.kbps;
        stream_log::open(profile_root);
        stream_log::line("encoder start");
        let session_dir = profile_root.join("broadcaster").join("live");
        fs::create_dir_all(&session_dir)?;
        let solo_url = if !record && enabled.len() == 1 {
            studio.destinations.iter().find(|dest| dest.enabled).and_then(|dest| {
                if dest.id == "x" {
                    match crate::ingest::x_connect_target(profile_root, account::ACCOUNT_ORIGIN) {
                        Ok((server, key)) => {
                            return rtmp::parse_rtmp_target(&server, &key)
                                .ok()
                                .map(|target| rtmp::publish_url(&target));
                        }
                        Err(_) => return None,
                    }
                }
                let keys = account::load_stream_keys(profile_root);
                let (server, key, missing) = destination_target(dest, keys.get(&dest.id));
                if missing.is_some() {
                    return None;
                }
                rtmp::parse_rtmp_target(&server, &key).ok().map(|target| rtmp::publish_url(&target))
            })
        } else {
            None
        };
        let relay = if solo_url.is_some() {
            None
        } else {
            Some(Relay::start(&session_dir, &[])?)
        };
        let port = relay.as_ref().map(|relay| relay.port).unwrap_or(0);

        let stop = Arc::new(AtomicBool::new(false));
        let (mut encoder, audio_file) = spawn_encoder(&profile, stop.clone(), solo_url.as_deref())?;
        let stdin = encoder.stdin.take();
        if let Some(stdin) = stdin.as_ref() {
            set_nonblocking(stdin);
        }
        let video_in = Arc::new(Mutex::new(stdin));
        let latest_frame = Arc::new(Mutex::new(None));
        let dropped_frames = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let snapshot = Arc::new(Mutex::new(LiveSnapshot::default()));
        let dest_status = Arc::new(Mutex::new(Vec::new()));
        let audio_out: Arc<Mutex<Option<Box<dyn Write + Send>>>> =
            Arc::new(Mutex::new(Some(audio_file)));
        let reconfiguring = Arc::new(AtomicBool::new(false));
        let congestion = Meter::new();

        let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
        if let Some(stderr) = encoder.stderr.take() {
            drain_stderr(stderr, stderr_tail.clone());
        }
        let bytes = Arc::new(Mutex::new(0u64));
        let error = Arc::new(Mutex::new(None));
        let ts_clock = Arc::new(Mutex::new(TsClock::default()));
        let pump = if solo_url.is_some() {
            let _ = encoder.stdout.take();
            None
        } else {
            let stdout = encoder.stdout.take().expect("encoder stdout");
            Some(spawn_pump(
                stdout,
                port,
                stop.clone(),
                bytes.clone(),
                error.clone(),
                ts_clock.clone(),
            ))
        };

        let frames = Arc::new(Mutex::new(0u64));
        let audio_in = Arc::new(Mutex::new(Vec::new()));
        let mic_pcm: Arc<Mutex<Option<Arc<Mutex<Vec<i16>>>>>> = Arc::new(Mutex::new(None));
        let mic_mix = Arc::new(Mutex::new((1.0f32, false, false)));
        let stop_a = stop.clone();
        let audio_q = audio_in.clone();
        let mic_pcm_t = mic_pcm.clone();
        let mic_mix_t = mic_mix.clone();
        let audio_out_t = audio_out.clone();
        let reconfig_a = reconfiguring.clone();
        let audio = thread::spawn(move || {
            let tone = std::env::var("OBST_TEST_TONE").ok().as_deref() == Some("1");
            let started = Instant::now();
            let mut samples_written = 0u64;
            let mut phase = 0f32;
            while !stop_a.load(Ordering::SeqCst) {
                let direct = mic_pcm_t.lock().clone();
                let mut samples = if let Some(queue) = direct {
                    take_audio_frame(&queue)
                } else {
                    take_audio_frame(&audio_q)
                };
                let (volume, muted, master) = *mic_mix_t.lock();
                crate::audio::apply_mixer(&mut samples, volume, muted, master);
                if tone {
                    for frame in samples.chunks_exact_mut(2) {
                        let sample = (phase.sin() * 8000.0) as i16;
                        phase += 440.0 * std::f32::consts::TAU / 48000.0;
                        frame[0] = frame[0].saturating_add(sample);
                        frame[1] = frame[1].saturating_add(sample);
                    }
                }
                let mut bytes = Vec::with_capacity(1920);
                for sample in samples {
                    bytes.extend_from_slice(&sample.to_le_bytes());
                }
                let wrote = {
                    let mut slot = audio_out_t.lock();
                    match slot.as_mut() {
                        Some(out) => out.write_all(&bytes).is_ok(),
                        None => reconfig_a.load(Ordering::SeqCst),
                    }
                };
                if !wrote {
                    if stop_a.load(Ordering::SeqCst) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                    continue;
                }
                samples_written += 480;
                let due = started + Duration::from_secs_f64(samples_written as f64 / 48000.0);
                if let Some(wait) = due.checked_duration_since(Instant::now()) {
                    thread::sleep(wait);
                }
            }
        });
        let mut session = Self {
            profile,
            started: Instant::now(),
            relay_port: port,
            solo_url,
            stop,
            frames,
            bytes,
            error,
            encoder: Some(encoder),
            relay,
            pump,
            audio: Some(audio),
            audio_in,
            mic_pcm,
            mic_mix,
            video_in: video_in.clone(),
            latest_frame: latest_frame.clone(),
            dropped_frames: dropped_frames.clone(),
            writer: None,
            stdin_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            snapshot,
            dest_status,
            record: None,
            record_stop: None,
            record_join: None,
            record_path: None,
            remux: Vec::new(),
            outputs: Vec::new(),
            output_stop: Arc::new(AtomicBool::new(false)),
            profile_root: profile_root.clone(),
            rate_mark: Mutex::new(Instant::now()),
            rate_frames: Mutex::new(0),
            rate_fps: Mutex::new(0.0),
            published: Arc::new(Mutex::new(Vec::new())),
            output_notes: Arc::new(Mutex::new(Vec::new())),
            recording_dir: persist::recordings_dir_for(profile_root, studio),
            recording_format: studio.recording_format.clone(),
            congestion,
            bitrate: Controller::new(start_kbps, studio.dynamic_bitrate),
            audio_out,
            reconfiguring,
            bitrate_grace_until: Instant::now(),
            last_bitrate_tick: Instant::now(),
            ts_clock,
            stderr_tail,
        };
        session.writer = Some(spawn_writer(
            video_in,
            latest_frame,
            dropped_frames,
            session.frames.clone(),
            session.error.clone(),
            session.stop.clone(),
            session.reconfiguring.clone(),
            session.stdin_epoch.clone(),
        ));
        session.start_outputs(studio, profile_root);
        if record {
            session.start_recording(profile_root)?;
        }
        Ok(session)
    }

    fn start_outputs(&mut self, studio: &Studio, profile_root: &PathBuf) {
        self.sync_outputs(studio, profile_root);
    }

    fn sync_outputs(&mut self, studio: &Studio, profile_root: &PathBuf) {
        if self.output_stop.load(Ordering::SeqCst) {
            return;
        }
        if self.solo_url.is_some() {
            if let Some(dest) = studio.destinations.iter().find(|dest| dest.enabled) {
                set_dest(&self.dest_status, &dest.id, "Publishing");
            }
            return;
        }
        if self.relay.is_none() {
            return;
        }
        let wanted: Vec<String> = studio
            .destinations
            .iter()
            .filter(|d| d.enabled)
            .map(|d| d.id.clone())
            .collect();
        let mut stopped = false;
        let mut kept = Vec::new();
        for mut output in self.outputs.drain(..) {
            if wanted.iter().any(|id| id == &output.id) {
                kept.push(output);
                continue;
            }
            output.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = output.join.take() {
                join_bounded(handle);
            }
            set_dest(&self.dest_status, &output.id, "Off");
            stopped = true;
        }
        self.outputs = kept;
        if stopped {
            self.congestion.clear();
        }
        for dest in studio.destinations.iter().filter(|d| d.enabled) {
            if self.outputs.iter().any(|output| output.id == dest.id) {
                continue;
            }
            let state = self
                .dest_status
                .lock()
                .iter()
                .find(|(id, _)| id == &dest.id)
                .map(|(_, state)| state.clone());
            if matches!(state.as_deref(), Some(state) if state != "Off") {
                continue;
            }
            self.spawn_destination(dest, profile_root);
        }
    }

    fn spawn_destination(&mut self, dest: &crate::model::Destination, profile_root: &PathBuf) {
        let Some(relay) = self.relay.as_ref() else {
            return;
        };
        let (server, key, missing) = if dest.id == "x" {
            match crate::ingest::x_connect_target(profile_root, account::ACCOUNT_ORIGIN) {
                Ok((server, key)) => (server, key, None),
                Err(note) => (String::new(), String::new(), Some(note)),
            }
        } else {
            let keys = account::load_stream_keys(profile_root);
            destination_target(dest, keys.get(&dest.id))
        };
        if let Some(note) = missing {
            self.output_notes.lock().push(note);
            set_dest(&self.dest_status, &dest.id, "No stream key");
            return;
        }
        let target = match rtmp::parse_rtmp_target(&server, &key) {
            Ok(target) => target,
            Err(_) => {
                self.output_notes.lock().push(format!(
                    "{} has a stream URL that cannot be used.",
                    dest.label
                ));
                set_dest(&self.dest_status, &dest.id, "Bad stream URL");
                return;
            }
        };
        let taps = relay.tap_source();
        let global_stop = self.output_stop.clone();
        let dest_stop = Arc::new(AtomicBool::new(false));
        let published = self.published.clone();
        let notes = self.output_notes.clone();
        let meter = self.congestion.clone();
        let label = dest.label.clone();
        let id = dest.id.clone();
        let status = self.dest_status.clone();
        set_dest(&status, &id, "Connecting");
        let stop_flag = dest_stop.clone();
        let join = thread::spawn(move || {
            let stop = CombinedStop {
                global: global_stop,
                dest: stop_flag.clone(),
            };
            supervise_destination(&stop, |attempt| {
                set_dest(
                    &status,
                    &id,
                    if attempt == 0 {
                        "Connecting"
                    } else {
                        "Reconnecting..."
                    },
                );
                stream_log::line(&format!("destination {label} connect attempt {attempt}"));
                let tap = Arc::new(Mutex::new(taps.add_tap()));
                match publish_copy_once(&tap, &target, &stop, meter.clone(), &status, &id) {
                    Ok(()) => Ok(()),
                    Err(err) => {
                        let text = redact(&err.to_string());
                        stream_log::line(&format!("destination {label} error {text}"));
                        if relay::permanent_auth_error(&text) {
                            notes.lock().push(format!(
                                "{label} Invalid stream key or auth error"
                            ));
                            set_dest(&status, &id, "Invalid stream key or auth error");
                            stop_flag.store(true, Ordering::SeqCst);
                            return Err(true);
                        }
                        notes.lock().push(format!("{label} reconnecting: {text}"));
                        set_dest(&status, &id, "Reconnecting...");
                        Err(false)
                    }
                }
            }, |wait| {
                stream_log::line(&format!("destination {label} backoff {wait}s"));
                let until = Instant::now() + Duration::from_secs(wait);
                while Instant::now() < until && !stop.load() {
                    thread::sleep(Duration::from_millis(50));
                }
            });
            if stop.load() {
                published.lock().push(id);
            }
        });
        self.outputs.push(DestOutput {
            id: dest.id.clone(),
            stop: dest_stop,
            join: Some(join),
        });
    }

    pub fn push_frame(&mut self, studio: &Studio, tick: u64) {
        self.push_picture(studio, tick, None, None);
    }

    pub fn push_picture(
        &mut self,
        studio: &Studio,
        tick: u64,
        camera: Option<&crate::frames::Picture>,
        screen: Option<&crate::frames::Picture>,
    ) {
        let frame = composite::render(studio, tick, camera, screen);
        self.push_rgba(&frame.rgba);
    }

    pub fn push_rgba(&self, rgba: &[u8]) {
        self.video_push().write(rgba);
    }

    pub fn video_push(&self) -> VideoPush {
        VideoPush {
            latest: self.latest_frame.clone(),
            dropped: self.dropped_frames.clone(),
            stop: self.stop.clone(),
            width: self.profile.width,
            height: self.profile.height,
        }
    }

    pub fn ui_snapshot(&self) -> LiveSnapshot {
        let fps = self.fps();
        LiveSnapshot {
            frames: *self.frames.lock(),
            bytes: *self.bytes.lock(),
            kbps: self.bitrate.active_kbps,
            error: self.error.lock().clone(),
            destinations: self.dest_status.lock().clone(),
            dropped_frames: self.dropped_frames.load(Ordering::Relaxed),
            fps,
            dynamic_state: self.bitrate.state.as_str().into(),
            live: !self.output_stop.load(Ordering::SeqCst) && !self.stop.load(Ordering::SeqCst),
            recording: self.record.is_some(),
            notes: self.output_notes.lock().clone(),
        }
    }

    pub fn shared_mic(&self) -> Arc<Mutex<Option<Arc<Mutex<Vec<i16>>>>>> {
        self.mic_pcm.clone()
    }

    pub fn shared_mix(&self) -> Arc<Mutex<(f32, bool, bool)>> {
        self.mic_mix.clone()
    }

    pub fn published_snapshot(&self) -> Arc<Mutex<LiveSnapshot>> {
        self.snapshot.clone()
    }

    pub fn tap_hook(
        &self,
    ) -> Arc<dyn Fn() -> Option<std::sync::mpsc::Receiver<Vec<u8>>> + Send + Sync> {
        let source = self.relay.as_ref().map(|relay| relay.tap_source());
        Arc::new(move || source.as_ref().map(|source| source.add_tap()))
    }

    pub fn audio_queue(&self) -> Arc<Mutex<Vec<i16>>> {
        self.audio_in.clone()
    }

    pub fn push_audio(&self, stereo: &[i16]) {
        self.audio_in.lock().extend_from_slice(stereo);
    }

    pub fn attach_mic(&self, pcm: Arc<Mutex<Vec<i16>>>) {
        *self.mic_pcm.lock() = Some(pcm);
    }

    pub fn set_mix(&self, volume: f32, muted: bool, master_mute: bool) {
        *self.mic_mix.lock() = (volume, muted, master_mute);
    }

    pub fn start_recording(&mut self, profile_root: &PathBuf) -> anyhow::Result<PathBuf> {
        if self.record.is_some() {
            return self
                .record_path
                .clone()
                .ok_or_else(|| anyhow::anyhow!("recording path is missing"));
        }
        let dir = if self.recording_dir.as_os_str().is_empty() {
            persist::recordings_dir(profile_root)
        } else {
            self.recording_dir.clone()
        };
        fs::create_dir_all(&dir)?;
        let path = dir.join(encode::recording_name_format(
            chrono::Local::now(),
            &self.recording_format,
        ));
        let Some(relay) = self.relay.as_ref() else {
            anyhow::bail!("recording needs the encode relay");
        };
        let tap = relay.add_tap();
        let mut child = Command::new(encode::ffmpeg_bin())
            .args(encode::record_args_format(
                path.to_str().unwrap_or("OffBrand.mkv"),
                &self.recording_format,
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let mut stdin = child.stdin.take().expect("recording stdin");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_w = stop.clone();
        let join = thread::spawn(move || {
            while !stop_w.load(Ordering::SeqCst) {
                match tap.recv_timeout(Duration::from_millis(100)) {
                    Ok(chunk) => {
                        if stdin.write_all(&chunk).is_err() {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            while let Ok(chunk) = tap.try_recv() {
                if stdin.write_all(&chunk).is_err() {
                    break;
                }
            }
            drop(stdin);
        });
        self.record = Some(child);
        self.record_stop = Some(stop);
        self.record_join = Some(join);
        self.record_path = Some(path.clone());
        Ok(path)
    }

    pub fn stop_recording(&mut self) {
        if let Some(stop) = self.record_stop.take() {
            stop.store(true, Ordering::SeqCst);
        }
        if let Some(join) = self.record_join.take() {
            join_for(join, Duration::from_millis(2000));
        }
        if let Some(mut child) = self.record.take() {
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) | Err(_) => break,
                    Ok(None) if Instant::now() >= deadline => {
                        reap_child(&mut child);
                        break;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(20)),
                }
            }
        }
    }

    pub fn add_tap(&self) -> Option<std::sync::mpsc::Receiver<Vec<u8>>> {
        self.relay.as_ref().map(|relay| relay.add_tap())
    }

    pub fn frames(&self) -> u64 {
        *self.frames.lock()
    }

    pub fn bytes(&self) -> u64 {
        *self.bytes.lock()
    }

    pub fn error(&self) -> Option<String> {
        self.error.lock().clone()
    }

    pub fn active_kbps(&self) -> u32 {
        self.bitrate.active_kbps
    }

    pub fn target_kbps(&self) -> u32 {
        self.bitrate.target_kbps
    }

    pub fn dynamic_state(&self) -> DynamicState {
        self.bitrate.state
    }

    pub fn set_dynamic_bitrate(&mut self, enabled: bool) {
        self.bitrate.set_enabled(enabled);
    }

    pub fn set_target_kbps(&mut self, kbps: u32) {
        self.bitrate.set_target(kbps);
    }

    pub fn maintain(&mut self, studio: &Studio) {
        let stalled = self
            .encoder
            .as_mut()
            .and_then(|encoder| encoder.try_wait().ok().flatten())
            .is_some()
            || self.error.lock().as_deref() == Some("The encode stopped accepting frames.");
        if stalled && !self.stop.load(Ordering::SeqCst) {
            for line in self.stderr_tail.lock().iter() {
                stream_log::line(&format!("ffmpeg {line}"));
            }
            stream_log::line("encoder restart");
            *self.error.lock() = None;
            let kbps = self.profile.kbps;
            self.profile.kbps = 0;
            if let Err(err) = self.apply_active_kbps(kbps) {
                *self.error.lock() = Some(redact(&err.to_string()));
            }
        }
        let root = self.profile_root.clone();
        self.sync_outputs(studio, &root);
        if self
            .dest_status
            .lock()
            .iter()
            .any(|(_, state)| state.contains("Invalid stream key"))
        {
            let healthy = self.dest_status.lock().iter().any(|(_, state)| {
                !state.contains("Reconnecting")
                    && !state.contains("Invalid stream key")
                    && state != "Off"
            });
            if !healthy {
                self.congestion.clear();
            }
        }
        self.tick_dynamic_bitrate(studio);
        *self.snapshot.lock() = self.ui_snapshot();
    }

    pub fn tick_dynamic_bitrate(&mut self, studio: &Studio) {
        self.bitrate.set_enabled(studio.dynamic_bitrate);
        self.bitrate.set_target(studio.video_kbps);
        if self.last_bitrate_tick.elapsed() < Duration::from_millis(900) {
            return;
        }
        self.last_bitrate_tick = Instant::now();
        let sample = self.congestion.sample();
        if !studio.live {
            return;
        }
        if bitrate_holds_during_restart(
            self.reconfiguring.load(Ordering::SeqCst),
            Instant::now(),
            self.bitrate_grace_until,
        ) {
            self.congestion.clear();
            return;
        }
        let publishing = self.dest_status.lock().iter().any(|(_, state)| {
            !state.contains("Reconnecting")
                && !state.contains("Invalid stream key")
                && state != "Off"
        });
        if let Some(next) = self.bitrate.tick(sample, Instant::now(), publishing) {
            stream_log::line(&format!("bitrate step {next}"));
            if let Err(err) = self.apply_active_kbps(next) {
                *self.error.lock() = Some(redact(&err.to_string()));
            }
        }
    }

    fn apply_active_kbps(&mut self, kbps: u32) -> anyhow::Result<()> {
        let kbps = if self.bitrate.enabled {
            dynamic_bitrate::clamp_active(kbps, self.bitrate.target_kbps)
        } else {
            dynamic_bitrate::clamp_target(kbps)
        };
        if kbps == self.profile.kbps {
            self.bitrate.active_kbps = kbps;
            return Ok(());
        }
        self.reconfiguring.store(true, Ordering::SeqCst);
        self.stdin_epoch.fetch_add(1, Ordering::SeqCst);
        self.video_in.lock().take();
        self.audio_out.lock().take();
        if let Some(mut encoder) = self.encoder.take() {
            reap_child(&mut encoder);
        }
        if let Some(pump) = self.pump.take() {
            join_bounded(pump);
        }
        self.profile.kbps = kbps.max(500);
        let spawned = spawn_encoder(&self.profile, self.stop.clone(), self.solo_url.as_deref());
        let (mut encoder, audio_file) = match spawned {
            Ok(pair) => pair,
            Err(err) => {
                self.reconfiguring.store(false, Ordering::SeqCst);
                return Err(err);
            }
        };
        let stdin = encoder.stdin.take();
        if let Some(stdin) = stdin.as_ref() {
            set_nonblocking(stdin);
        }
        *self.video_in.lock() = stdin;
        *self.audio_out.lock() = Some(audio_file);
        if let Some(stderr) = encoder.stderr.take() {
            drain_stderr(stderr, self.stderr_tail.clone());
        }
        if self.solo_url.is_some() {
            let _ = encoder.stdout.take();
            self.pump = None;
        } else {
            let stdout = encoder.stdout.take().expect("encoder stdout");
            self.pump = Some(spawn_pump(
                stdout,
                self.relay_port,
                self.stop.clone(),
                self.bytes.clone(),
                self.error.clone(),
                self.ts_clock.clone(),
            ));
        }
        self.ts_clock.lock().mark_discontinuity();
        self.encoder = Some(encoder);
        self.bitrate.active_kbps = self.profile.kbps;
        self.congestion.clear();
        self.bitrate_grace_until = Instant::now() + Duration::from_secs(3);
        self.reconfiguring.store(false, Ordering::SeqCst);
        Ok(())
    }

    pub fn fps(&self) -> f32 {
        let frames = self.frames();
        let mut mark = self.rate_mark.lock();
        let elapsed = mark.elapsed().as_secs_f32();
        if elapsed >= 1.0 {
            let before = *self.rate_frames.lock();
            let fps = frames.saturating_sub(before) as f32 / elapsed;
            *self.rate_fps.lock() = fps;
            *self.rate_frames.lock() = frames;
            *mark = Instant::now();
            return fps;
        }
        *self.rate_fps.lock()
    }

    pub fn stop_outputs(&mut self) {
        self.output_stop.store(true, Ordering::SeqCst);
        for mut output in self.outputs.drain(..) {
            output.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = output.join.take() {
                join_bounded(handle);
            }
        }
        for mut child in self.remux.drain(..) {
            reap_child(&mut child);
        }
        let mut err = self.error.lock();
        if err.as_deref() == Some("The encode stopped accepting frames.") {
            *err = None;
        }
    }

    pub fn stop_encode(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.video_in.lock().take();
        self.audio_out.lock().take();
        self.stop_recording();
        self.stop_outputs();
        if let Some(mut encoder) = self.encoder.take() {
            finish_encoder(&mut encoder);
        }
        if let Some(pump) = self.pump.take() {
            join_bounded(pump);
        }
        if let Some(writer) = self.writer.take() {
            join_bounded(writer);
        }
        if let Some(audio) = self.audio.take() {
            join_bounded(audio);
        }
        if let Some(mut relay) = self.relay.take() {
            relay.stop_bounded();
        }
    }

    pub fn stop_all(&mut self) {
        self.stop_recording();
        self.stop_encode();
    }

    pub fn stop_all_bounded(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.output_stop.store(true, Ordering::SeqCst);
        if let Some(stop) = self.record_stop.take() {
            stop.store(true, Ordering::SeqCst);
        }
        if let Some(join) = self.record_join.take() {
            join_for(join, Duration::from_millis(2000));
        }
        if let Some(mut child) = self.record.take() {
            reap_child_bounded(&mut child);
        }
        for mut output in self.outputs.drain(..) {
            output.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = output.join.take() {
                join_bounded(handle);
            }
        }
        for mut child in self.remux.drain(..) {
            reap_child_bounded(&mut child);
        }
        if let Some(mut encoder) = self.encoder.take() {
            reap_child_bounded(&mut encoder);
        }
        if let Some(pump) = self.pump.take() {
            join_bounded(pump);
        }
        if let Some(writer) = self.writer.take() {
            join_bounded(writer);
        }
        if let Some(audio) = self.audio.take() {
            join_bounded(audio);
        }
        if let Some(mut relay) = self.relay.take() {
            relay.stop_bounded();
        }
    }
}

impl Drop for LiveSession {
    fn drop(&mut self) {
        self.stop_all_bounded();
    }
}

fn spawn_pump(
    mut stdout: impl Read + Send + 'static,
    port: u16,
    stop: Arc<AtomicBool>,
    bytes: Arc<Mutex<u64>>,
    error: Arc<Mutex<Option<String>>>,
    clock: Arc<Mutex<TsClock>>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut stream = None;
        for _ in 0..50 {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            match TcpStream::connect(("127.0.0.1", port)) {
                Ok(s) => {
                    stream = Some(s);
                    break;
                }
                Err(_) => thread::sleep(Duration::from_millis(20)),
            }
        }
        let Some(mut stream) = stream else {
            *error.lock() = Some("The local relay did not accept the encode.".into());
            return;
        };
        let mut buf = [0u8; 32 * 1024];
        let mut pending = Vec::new();
        loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let mut out = Vec::new();
                    while pending.len() >= 188 {
                        if pending[0] != 0x47 {
                            pending.remove(0);
                            continue;
                        }
                        let mut packet = pending[..188].to_vec();
                        pending.drain(..188);
                        clock.lock().rewrite(&mut packet);
                        out.extend_from_slice(&packet);
                    }
                    if !out.is_empty() && stream.write_all(&out).is_err() {
                        break;
                    }
                    *bytes.lock() += n as u64;
                }
                Err(err) => {
                    *error.lock() = Some(redact(&err.to_string()));
                    break;
                }
            }
        }
    })
}

fn publish_copy_once(
    tap: &Arc<Mutex<std::sync::mpsc::Receiver<Vec<u8>>>>,
    target: &RtmpTarget,
    stop: &CombinedStop,
    meter: Meter,
    status: &Mutex<Vec<(String, String)>>,
    id: &str,
) -> anyhow::Result<()> {
    publish_copy(tap, target, stop, meter, status, id)
}

fn publish_copy(
    tap: &Arc<Mutex<std::sync::mpsc::Receiver<Vec<u8>>>>,
    target: &RtmpTarget,
    stop: &CombinedStop,
    meter: Meter,
    status: &Mutex<Vec<(String, String)>>,
    id: &str,
) -> anyhow::Result<()> {
    let url = rtmp::publish_url(target);
    let mut child = Command::new(encode::ffmpeg_bin())
        .args(encode::rtmp_copy_args(&url))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().expect("rtmp stdin");
    let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Some(stderr) = child.stderr.take() {
        drain_stderr(stderr, stderr_tail.clone());
    }
    let started = Instant::now();
    let mut saw_bytes = false;
    while !stop.load() {
        let detail = stderr_tail.lock().join(" ");
        if relay::permanent_auth_error(&detail) {
            reap_child(&mut child);
            anyhow::bail!("{}", redact(&detail));
        }
        if let Ok(Some(status)) = child.try_wait() {
            let detail = stderr_tail.lock().join(" ");
            reap_child(&mut child);
            if detail.is_empty() {
                anyhow::bail!("The RTMP copy stopped ({}).", describe_exit(status));
            }
            anyhow::bail!("{}", redact(&detail));
        }
        let got = tap.lock().recv_timeout(Duration::from_millis(100));
        match got {
            Ok(chunk) => {
                let write_started = Instant::now();
                if stdin.write_all(&chunk).is_err() {
                    let detail = stderr_tail.lock().join(" ");
                    let status = child.try_wait().ok().flatten();
                    reap_child(&mut child);
                    if detail.is_empty() {
                        if let Some(status) = status {
                            anyhow::bail!(
                                "The RTMP copy stopped accepting the encode ({}).",
                                describe_exit(status)
                            );
                        }
                        anyhow::bail!("The RTMP copy stopped accepting the encode.");
                    }
                    anyhow::bail!("{}", redact(&detail));
                }
                if !relay::permanent_auth_error(&stderr_tail.lock().join(" ")) {
                    meter.note_write(write_started, chunk.len());
                    meter.note_buffer(chunk.len());
                }
                if !saw_bytes {
                    set_dest(status, id, "Live");
                }
                saw_bytes = true;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if !saw_bytes && started.elapsed() > Duration::from_secs(12) {
                    let detail = stderr_tail.lock().join(" ");
                    reap_child(&mut child);
                    if detail.is_empty() {
                        anyhow::bail!("The RTMP server did not start the publish.");
                    }
                    anyhow::bail!("{}", redact(&detail));
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    drop(stdin);
    reap_child(&mut child);
    Ok(())
}

fn describe_exit(status: std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return format!("signal {signal}");
        }
    }
    status.to_string()
}

fn finish_encoder(child: &mut Child) {
    let deadline = Instant::now() + Duration::from_millis(800);
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => thread::sleep(Duration::from_millis(20)),
        }
    }
    reap_child(child);
}

fn reap_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn reap_child_bounded(child: &mut Child) {
    let _ = child.kill();
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    }
}

fn join_bounded(join: std::thread::JoinHandle<()>) {
    join_for(join, std::time::Duration::from_millis(500));
}

fn join_for(join: std::thread::JoinHandle<()>, wait: std::time::Duration) {
    let deadline = std::time::Instant::now() + wait;
    while !join.is_finished() {
        if std::time::Instant::now() >= deadline {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let _ = join.join();
}

#[derive(Clone)]
pub struct VideoPush {
    latest: Arc<Mutex<Option<Vec<u8>>>>,
    dropped: Arc<std::sync::atomic::AtomicU64>,
    stop: Arc<AtomicBool>,
    width: u32,
    height: u32,
}

impl VideoPush {
    pub fn idle() -> Self {
        Self {
            latest: Arc::new(Mutex::new(None)),
            dropped: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            stop: Arc::new(AtomicBool::new(true)),
            width: 0,
            height: 0,
        }
    }

    pub fn write(&self, rgba: &[u8]) {
        if self.stop.load(Ordering::SeqCst) {
            return;
        }
        let expected = (self.width * self.height * 4) as usize;
        let converted;
        let rgba = if self.width > 0 && rgba.len() == expected {
            converted = crate::encode::rgba_to_nv12(rgba, self.width, self.height);
            converted.as_slice()
        } else if self.width > 0 {
            return;
        } else {
            rgba
        };
        let mut slot = self.latest.lock();
        if slot.is_some() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        *slot = Some(rgba.to_vec());
    }
}

fn spawn_writer(
    video: Arc<Mutex<Option<ChildStdin>>>,
    latest: Arc<Mutex<Option<Vec<u8>>>>,
    dropped: Arc<std::sync::atomic::AtomicU64>,
    frames: Arc<Mutex<u64>>,
    error: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
    reconfiguring: Arc<AtomicBool>,
    epoch: Arc<std::sync::atomic::AtomicU64>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            let frame = latest.lock().take();
            let Some(frame) = frame else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            let seen = epoch.load(Ordering::SeqCst);
            let mut stdin = video.lock().take();
            let wrote = match stdin.as_mut() {
                Some(stdin) => write_with_timeout(stdin, &frame),
                None => reconfiguring.load(Ordering::SeqCst),
            };
            if stdin.is_some()
                && epoch.load(Ordering::SeqCst) == seen
                && video.lock().is_none()
            {
                *video.lock() = stdin;
            }
            if wrote {
                *frames.lock() += 1;
            } else if !stop.load(Ordering::SeqCst) && !reconfiguring.load(Ordering::SeqCst) {
                stream_log::line("encoder stall");
                *error.lock() = Some("The encode stopped accepting frames.".into());
                *latest.lock() = Some(frame);
                thread::sleep(Duration::from_millis(20));
            }
            let _ = dropped.load(Ordering::Relaxed);
        }
    })
}

fn set_nonblocking(stdin: &ChildStdin) {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let fd = stdin.as_raw_fd();
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = stdin;
    }
}

fn write_with_timeout(stdin: &mut ChildStdin, frame: &[u8]) -> bool {
    let stall_after = Duration::from_secs(8);
    let mut written = 0;
    let mut last_progress = Instant::now();
    while written < frame.len() {
        if last_progress.elapsed() >= stall_after {
            return false;
        }
        match stdin.write(&frame[written..]) {
            Ok(0) => return false,
            Ok(n) => {
                written += n;
                last_progress = Instant::now();
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                let deadline = last_progress + stall_after;
                if !wait_writable(stdin, deadline) {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    true
}

fn drain_stderr(stderr: impl Read + Send + 'static, tail: Arc<Mutex<Vec<String>>>) {
    thread::spawn(move || {
        let reader = std::io::BufReader::new(stderr);
        use std::io::BufRead;
        for line in reader.lines().map_while(Result::ok) {
            let clean = crate::redact::redact(&line);
            let mut lines = tail.lock();
            lines.push(clean);
            if lines.len() > 12 {
                let drop = lines.len() - 12;
                lines.drain(..drop);
            }
        }
    });
}

fn wait_writable(stdin: &ChildStdin, deadline: Instant) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            return false;
        }
        let mut poll = libc::pollfd {
            fd: stdin.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        let ms = remain.as_millis().min(i32::MAX as u128) as i32;
        let ready = unsafe { libc::poll(&mut poll, 1, ms) };
        return ready > 0;
    }
    #[cfg(not(unix))]
    {
        let _ = (stdin, deadline);
        thread::sleep(Duration::from_millis(2));
        true
    }
}

#[derive(Default)]
struct TsClock {
    last_pcr: u64,
    offset: i64,
    discontinuity: bool,
    saw_pcr: bool,
}

impl TsClock {
    fn mark_discontinuity(&mut self) {
        self.discontinuity = true;
        self.saw_pcr = false;
    }

    fn rewrite(&mut self, packet: &mut [u8]) {
        if packet.len() < 188 || packet[0] != 0x47 {
            return;
        }
        let adaptation = (packet[3] >> 4) & 0x3;
        let mut payload_at = 4usize;
        if adaptation == 0b10 || adaptation == 0b11 {
            let len = packet[4] as usize;
            if len > 0 && packet.len() > 5 && packet[5] & 0x10 != 0 && len >= 7 {
                let pcr = read_pcr(&packet[6..12]);
                if self.discontinuity && !self.saw_pcr {
                    self.offset = self.last_pcr as i64 + 3600 - pcr as i64;
                    self.saw_pcr = true;
                    self.discontinuity = false;
                }
                let adjusted = apply_offset(pcr, self.offset);
                write_pcr(&mut packet[6..12], adjusted);
                self.last_pcr = adjusted;
            }
            payload_at = 5 + len;
        }
        let pusi = packet[1] & 0x40 != 0;
        if pusi && (adaptation == 0b01 || adaptation == 0b11) && payload_at + 14 <= 188 {
            rewrite_pes(&mut packet[payload_at..], self.offset);
        }
    }
}

fn read_pcr(bytes: &[u8]) -> u64 {
    ((bytes[0] as u64) << 25)
        | ((bytes[1] as u64) << 17)
        | ((bytes[2] as u64) << 9)
        | ((bytes[3] as u64) << 1)
        | ((bytes[4] as u64) >> 7)
}

fn write_pcr(bytes: &mut [u8], pcr: u64) {
    let pcr = pcr & 0x1_ffff_ffff;
    bytes[0] = (pcr >> 25) as u8;
    bytes[1] = (pcr >> 17) as u8;
    bytes[2] = (pcr >> 9) as u8;
    bytes[3] = (pcr >> 1) as u8;
    bytes[4] = ((pcr & 1) << 7) as u8 | (bytes[4] & 0x7f);
}

fn apply_offset(value: u64, offset: i64) -> u64 {
    let next = value as i64 + offset;
    if next < 0 {
        0
    } else {
        (next as u64) & 0x1_ffff_ffff
    }
}

fn rewrite_pes(payload: &mut [u8], offset: i64) {
    if payload.len() < 14 || payload[0] != 0 || payload[1] != 0 || payload[2] != 1 {
        return;
    }
        let flags = payload[7];
    if flags & 0x80 != 0 {
        let pts = read_pts(&payload[9..14]);
        let prefix = payload[9] & 0xf0;
        write_pts(&mut payload[9..14], apply_offset(pts, offset), prefix);
    }
    if flags & 0x40 != 0 && payload.len() >= 19 {
        let dts = read_pts(&payload[14..19]);
        let prefix = payload[14] & 0xf0;
        write_pts(&mut payload[14..19], apply_offset(dts, offset), prefix);
    }
}

fn read_pts(bytes: &[u8]) -> u64 {
    (((bytes[0] as u64) >> 1) & 0x07) << 30
        | (bytes[1] as u64) << 22
        | ((bytes[2] as u64) >> 1) << 15
        | (bytes[3] as u64) << 7
        | (bytes[4] as u64) >> 1
}

fn write_pts(bytes: &mut [u8], pts: u64, prefix: u8) {
    let pts = pts & 0x1_ffff_ffff;
    bytes[0] = prefix | ((((pts >> 30) as u8) & 0x07) << 1) | 1;
    bytes[1] = (pts >> 22) as u8;
    bytes[2] = ((((pts >> 15) as u8) & 0x7f) << 1) | 1;
    bytes[3] = (pts >> 7) as u8;
    bytes[4] = (((pts as u8) & 0x7f) << 1) | 1;
}

fn supervise_destination(
    stop: &CombinedStop,
    mut publish: impl FnMut(u32) -> Result<(), bool>,
    mut backoff: impl FnMut(u64),
) {
    let mut attempt = 0u32;
    while !stop.load() {
        match publish(attempt) {
            Ok(()) => {}
            Err(true) => break,
            Err(false) => {}
        }
        if stop.load() {
            break;
        }
        let wait = stream_log::backoff_secs(attempt);
        backoff(wait);
        attempt = attempt.saturating_add(1);
    }
}

fn set_dest(status: &Mutex<Vec<(String, String)>>, id: &str, state: &str) {
    let mut rows = status.lock();
    if let Some(row) = rows.iter_mut().find(|row| row.0 == id) {
        row.1 = state.into();
    } else {
        rows.push((id.to_string(), state.into()));
    }
}

fn take_audio_frame(queue: &Mutex<Vec<i16>>) -> Vec<i16> {
    let start = Instant::now();
    loop {
        {
            let mut q = queue.lock();
            if q.len() >= 960 {
                return q.drain(..960).collect();
            }
        }
        if start.elapsed() >= Duration::from_millis(12) {
            let mut q = queue.lock();
            if q.is_empty() {
                return vec![0i16; 960];
            }
            let mut got: Vec<i16> = q.drain(..).collect();
            got.resize(960, 0);
            return got;
        }
        thread::sleep(Duration::from_millis(2));
    }
}

fn spawn_encoder(
    profile: &encode::EncodeProfile,
    stop: Arc<AtomicBool>,
    direct_url: Option<&str>,
) -> anyhow::Result<(Child, Box<dyn Write + Send>)> {
    #[cfg(unix)]
    {
        let _ = stop;
        let (audio_read, audio_write) = pipe_pair()?;
        let mut command = Command::new(encode::ffmpeg_bin());
        command
            .args(match direct_url {
                Some(url) => encode::encode_direct_args(profile, url),
                None => encode::encode_args(profile),
            })
            .stdin(Stdio::piped())
            .stdout(if direct_url.is_some() { Stdio::null() } else { Stdio::piped() })
            .stderr(Stdio::piped());
        unsafe {
            command.pre_exec(move || {
                if audio_read != 3 && libc::dup2(audio_read, 3) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if audio_read != 3 {
                    libc::close(audio_read);
                }
                if audio_write != 3 {
                    libc::close(audio_write);
                }
                libc::setpriority(libc::PRIO_PROCESS, 0, 0);
                Ok(())
            });
        }
        let encoder = command.spawn()?;
        unsafe {
            libc::close(audio_read);
        }
        let audio_file = unsafe { File::from_raw_fd(audio_write) };
        return Ok((encoder, Box::new(audio_file)));
    }
    #[cfg(not(unix))]
    {
        spawn_encoder_tcp(profile, stop)
    }
}

#[cfg(any(not(unix), test))]
fn spawn_encoder_tcp(
    profile: &encode::EncodeProfile,
    stop: Arc<AtomicBool>,
) -> anyhow::Result<(Child, Box<dyn Write + Send>)> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let input = format!("tcp://127.0.0.1:{port}");
    let mut command = Command::new(encode::ffmpeg_bin());
    command
        .args(encode::encode_args_with_audio(profile, &input))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let encoder = command.spawn()?;
    let slot = Arc::new(Mutex::new(None));
    let slot_t = slot.clone();
    let stop_t = stop.clone();
    thread::spawn(move || {
        while !stop_t.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    *slot_t.lock() = Some(stream);
                    return;
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return,
            }
        }
    });
    Ok((
        encoder,
        Box::new(TcpAudioWriter { slot, stop }),
    ))
}

#[cfg(any(not(unix), test))]
struct TcpAudioWriter {
    slot: Arc<Mutex<Option<TcpStream>>>,
    stop: Arc<AtomicBool>,
}

#[cfg(any(not(unix), test))]
impl Write for TcpAudioWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        loop {
            if self.stop.load(Ordering::SeqCst) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "encoder audio stopped",
                ));
            }
            let write = {
                let mut slot = self.slot.lock();
                slot.as_mut().map(|stream| stream.write(buf))
            };
            match write {
                Some(Ok(n)) => return Ok(n),
                Some(Err(err)) if err.kind() == std::io::ErrorKind::WouldBlock => {}
                Some(Err(err)) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Some(Err(err)) => return Err(err),
                None => {}
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if let Some(stream) = self.slot.lock().as_mut() {
            stream.flush()
        } else {
            Ok(())
        }
    }
}

#[cfg(unix)]
fn pipe_pair() -> anyhow::Result<(RawFd, RawFd)> {
    let mut fds = [0; 2];
    let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
    if rc != 0 {
        anyhow::bail!("audio pipe failed");
    }
    Ok((fds[0], fds[1]))
}

pub fn destination_target(
    dest: &crate::model::Destination,
    stored: Option<&crate::account::StreamTarget>,
) -> (String, String, Option<String>) {
    let mut server = if !dest.server.trim().is_empty() {
        dest.server.trim().to_string()
    } else {
        stored
            .map(|row| row.server.trim().to_string())
            .unwrap_or_default()
    };
    if server.is_empty() {
        server = crate::sinks::default_server(&dest.id).to_string();
    }
    let key = stored
        .map(|row| row.key.clone())
        .unwrap_or_default();
    if key.is_empty() {
        return (
            server,
            key,
            Some(format!(
                "{} has no stream key, so that copy was not sent.",
                dest.label
            )),
        );
    }
    if server.is_empty() {
        return (
            server,
            key,
            Some(format!(
                "{} needs a server URL, so that copy was not sent.",
                dest.label
            )),
        );
    }
    (server, key, None)
}

pub fn bitrate_holds_during_restart(reconfiguring: bool, now: Instant, grace_until: Instant) -> bool {
    reconfiguring || now < grace_until
}

pub fn soak_test_pattern(root: &PathBuf, frames: u32) -> anyhow::Result<(u64, PathBuf)> {
    let mut studio = Studio::default();
    studio.destinations[1].enabled = true;
    studio.destinations[2].enabled = true;
    studio.software_encode = true;
    let mut session = LiveSession::start(&studio, root, false)?;
    for i in 0..frames {
        session.push_frame(&studio, i as u64);
        thread::sleep(Duration::from_millis(20));
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while session.bytes() == 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(40));
    }
    let bytes = session.bytes();
    if bytes == 0 {
        if let Some(err) = session.error() {
            anyhow::bail!("encoder produced no bytes: {err}");
        }
    }
    session.stop_encode();
    let sink = root.join("broadcaster").join("live").join("kick.ts");
    Ok((bytes, sink))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoder_audio_pipe_on_fd_3_still_encodes() {
        if std::env::var("OBST_FD3_CHILD").ok().as_deref() != Some("1") {
            let exe = std::env::current_exe().unwrap();
            let status = std::process::Command::new(exe)
                .args(["--exact", "session::tests::encoder_audio_pipe_on_fd_3_still_encodes", "--nocapture"])
                .env("OBST_FD3_CHILD", "1")
                .status()
                .unwrap();
            assert!(status.success(), "fd 3 encoder child failed");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        #[cfg(unix)]
        unsafe {
            libc::close(3);
        }
        let mut session = LiveSession::start(&studio, &root, false).expect("encode");
        let frame = vec![30u8; (crate::CANVAS_W * crate::CANVAS_H * 4) as usize];
        let end = Instant::now() + Duration::from_secs(5);
        while session.bytes() == 0 && Instant::now() < end {
            session.push_rgba(&frame);
            thread::sleep(Duration::from_millis(33));
        }
        let bytes = session.bytes();
        session.stop_encode();
        assert!(bytes > 1000, "encoder produced {bytes} bytes with audio on fd 3");
    }

    #[test]
    fn live_encoder_reaches_rtmp_and_reconnects_after_sink_restart() {
        let mut sink = RtmpSink::start();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        crate::account::save_stream_key(
            &root,
            "custom-1",
            &format!("rtmp://127.0.0.1:{}/live", sink.port),
            "test-key",
        )
        .unwrap();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.destinations.push(crate::model::Destination {
            id: "custom-1".into(),
            label: "Test sink".into(),
            enabled: true,
            custom: true,
            server: format!("rtmp://127.0.0.1:{}/live", sink.port),
            key_hint: String::new(),
        });
        let mut session = LiveSession::start(&studio, &root, false).expect("encode");
        let frame = vec![48u8; (crate::CANVAS_W * crate::CANVAS_H * 4) as usize];
        let pcm = vec![1200i16; 960];
        let end = Instant::now() + Duration::from_secs(8);
        while sink.media_bytes() < 2000 && Instant::now() < end {
            session.maintain(&studio);
            session.push_rgba(&frame);
            session.push_audio(&pcm);
            thread::sleep(Duration::from_millis(20));
        }
        let first = sink.media_bytes();
        assert!(first >= 2000, "RTMP sink received {first} media bytes");
        sink.restart();
        let flv_path = root.join("reconnected.flv");
        sink.capture_flv(flv_path.clone());
        let before = sink.media_bytes();
        let hold = Instant::now() + Duration::from_secs(6);
        while Instant::now() < hold {
            session.maintain(&studio);
            session.push_rgba(&frame);
            session.push_audio(&pcm);
            thread::sleep(Duration::from_millis(20));
        }
        let resumed = sink.media_bytes().saturating_sub(before);
        let notes = session.ui_snapshot().notes;
        let fps = session.ui_snapshot().fps;
        session.stop_encode();
        sink.finish();
        assert!(
            resumed >= 2000,
            "reconnect did not stay up, got {resumed} bytes; status {:?}; notes {:?}",
            session.ui_snapshot().destinations,
            notes
        );
        assert!(fps >= 1.0, "snapshot fps stayed {fps}");
        let checked = std::process::Command::new(encode::ffmpeg_bin())
            .args([
                "-v",
                "error",
                "-i",
                flv_path.to_str().unwrap(),
                "-f",
                "null",
                "-",
            ])
            .output()
            .unwrap();
        assert!(
            checked.status.success() && checked.stderr.is_empty(),
            "reconnected flv was corrupt: {}",
            String::from_utf8_lossy(&checked.stderr)
        );
    }

    struct RtmpSink {
        port: u16,
        child: Option<Child>,
        flv: PathBuf,
        dir: tempfile::TempDir,
    }

    impl RtmpSink {
        fn start() -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            drop(listener);
            Self::start_on(port, None)
        }

        fn capture_flv(&mut self, path: PathBuf) {
            self.stop_child();
            self.flv = path;
            self.child = Some(spawn_rtmp_listener(self.port, &self.flv));
        }

        fn media_bytes(&self) -> u64 {
            fs::metadata(&self.flv).map(|meta| meta.len()).unwrap_or(0)
        }

        fn restart(&mut self) {
            let port = self.port;
            let flv = self.flv.clone();
            self.stop_child();
            thread::sleep(Duration::from_millis(150));
            self.child = Some(spawn_rtmp_listener(port, &flv));
        }

        fn start_on(port: u16, flv: Option<PathBuf>) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let flv = flv.unwrap_or_else(|| dir.path().join("sink.flv"));
            let child = spawn_rtmp_listener(port, &flv);
            thread::sleep(Duration::from_millis(250));
            Self {
                port,
                child: Some(child),
                flv,
                dir,
            }
        }

        fn finish(&mut self) {
            if let Some(mut child) = self.child.take() {
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => return,
                        Ok(None) => thread::sleep(Duration::from_millis(20)),
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }

        fn stop_child(&mut self) {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    impl Drop for RtmpSink {
        fn drop(&mut self) {
            self.stop_child();
            let _ = &self.dir;
        }
    }

    fn spawn_rtmp_listener(port: u16, flv: &PathBuf) -> Child {
        Command::new(encode::ffmpeg_bin())
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-listen",
                "1",
                "-timeout",
                "30000000",
                "-i",
                &format!("rtmp://127.0.0.1:{port}/live/test-key"),
                "-c",
                "copy",
                "-f",
                "flv",
                flv.to_str().unwrap(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("rtmp sink")
    }


    #[test]
    fn live_session_start_returns_before_the_first_video_frame() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        let started = Instant::now();
        let mut session = LiveSession::start(&studio, &root, false).expect("encode");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "encoder start waited for audio before any video frame"
        );
        session.push_frame(&studio, 0);
        session.stop_encode();
    }

    #[test]
    fn live_session_can_step_the_encode_bitrate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.dynamic_bitrate = true;
        studio.live = true;
        let mut session = LiveSession::start(&studio, &root, false).expect("encode");
        for i in 0..8 {
            session.push_frame(&studio, i);
        }
        session.set_target_kbps(2500);
        session
            .apply_active_kbps(1200)
            .expect("bitrate restart");
        assert_eq!(session.active_kbps(), 1200);
        assert_eq!(session.profile.kbps, 1200);
        for i in 8..16 {
            session.push_frame(&studio, i);
        }
        session.stop_encode();
    }

    #[test]
    fn tcp_encoder_audio_connects_after_the_first_video_frame() {
        let profile = EncodeProfile::from_studio("720p", 30, 2500, false, true);
        let stop = Arc::new(AtomicBool::new(false));
        let started = Instant::now();
        let (mut encoder, mut audio) =
            spawn_encoder_tcp(&profile, stop.clone()).expect("tcp encoder");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "tcp encoder start waited for the audio connection"
        );
        if let Some(mut stdout) = encoder.stdout.take() {
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while stdout.read(&mut buf).ok().filter(|n| *n > 0).is_some() {}
            });
        }
        let rgba = vec![0u8; (crate::CANVAS_W * crate::CANVAS_H * 4) as usize];
        let frame = encode::rgba_to_nv12(&rgba, crate::CANVAS_W, crate::CANVAS_H);
        encoder
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(&frame)
            .expect("first video frame");
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let pcm = vec![0u8; 1920];
            let _ = tx.send(audio.write_all(&pcm));
        });
        let wrote = rx.recv_timeout(Duration::from_secs(4));
        stop.store(true, Ordering::SeqCst);
        let _ = encoder.kill();
        let _ = encoder.wait();
        assert!(
            matches!(wrote, Ok(Ok(()))),
            "ffmpeg never connected the TCP audio input: {wrote:?}"
        );
    }

    #[test]
    fn destination_publish_error_reconnects_with_backoff() {
        let stop = CombinedStop {
            global: Arc::new(AtomicBool::new(false)),
            dest: Arc::new(AtomicBool::new(false)),
        };
        let mut delays = Vec::new();
        let mut calls = 0u32;
        supervise_destination(
            &stop,
            |_| {
                calls += 1;
                if calls >= 5 {
                    stop.global.store(true, Ordering::SeqCst);
                }
                Err(false)
            },
            |wait| delays.push(wait),
        );
        assert_eq!(calls, 5);
        assert_eq!(delays, vec![1, 2, 4, 10]);
    }

    #[test]
    fn invalid_stream_key_stops_retrying() {
        let stop = CombinedStop {
            global: Arc::new(AtomicBool::new(false)),
            dest: Arc::new(AtomicBool::new(false)),
        };
        let mut calls = 0u32;
        supervise_destination(
            &stop,
            |_| {
                calls += 1;
                Err(true)
            },
            |_| panic!("permanent auth errors must not back off"),
        );
        assert_eq!(calls, 1);
    }

    #[test]
    fn toggling_a_destination_off_cancels_backoff() {
        let stop = CombinedStop {
            global: Arc::new(AtomicBool::new(false)),
            dest: Arc::new(AtomicBool::new(false)),
        };
        let mut calls = 0u32;
        supervise_destination(
            &stop,
            |_| {
                calls += 1;
                Err(false)
            },
            |_| {
                stop.dest.store(true, Ordering::SeqCst);
            },
        );
        assert_eq!(calls, 1);
        assert!(stop.load());
    }

    #[test]
    fn published_snapshot_can_be_read_without_the_session() {
        let snap = Arc::new(Mutex::new(LiveSnapshot {
            kbps: 2500,
            destinations: vec![("rumble".into(), "Reconnecting...".into())],
            ..LiveSnapshot::default()
        }));
        let started = Instant::now();
        let copy = snap.lock().clone();
        assert!(started.elapsed() < Duration::from_millis(50));
        assert_eq!(copy.destinations[0].1, "Reconnecting...");
    }

    #[test]
    fn ui_snapshot_does_not_need_the_encoder_stdin_lock() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        let mut session = LiveSession::start(&studio, &root, false).expect("encode");
        let held = session.video_in.lock();
        let started = Instant::now();
        let snap = session.ui_snapshot();
        assert!(started.elapsed() < Duration::from_millis(200));
        assert_eq!(snap.kbps, session.profile.kbps);
        drop(held);
        session.stop_encode();
    }

    #[test]
    fn latest_frame_slot_drops_a_stale_frame_without_blocking() {
        let latest = Arc::new(Mutex::new(None));
        let dropped = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let push = VideoPush {
            latest: latest.clone(),
            dropped: dropped.clone(),
            stop: Arc::new(AtomicBool::new(false)),
            width: 0,
            height: 0,
        };
        let started = Instant::now();
        push.write(&[1, 2, 3]);
        push.write(&[4, 5, 6]);
        assert!(started.elapsed() < Duration::from_millis(50));
        assert_eq!(dropped.load(Ordering::Relaxed), 1);
        assert_eq!(latest.lock().as_deref(), Some([4, 5, 6].as_slice()));
    }

    #[test]
    fn encoder_stall_restarts_without_dropping_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.live = true;
        let mut session = LiveSession::start(&studio, &root, false).expect("encode");
        if let Some(encoder) = session.encoder.as_mut() {
            let _ = encoder.kill();
        }
        thread::sleep(Duration::from_millis(80));
        session.maintain(&studio);
        assert!(session.encoder.is_some());
        assert!(session.relay.is_some());
        session.push_frame(&studio, 1);
        thread::sleep(Duration::from_millis(80));
        session.stop_encode();
    }

    #[test]
    fn queued_mic_samples_are_not_replaced_with_silence() {
        let queue = Mutex::new(vec![1200i16; 960]);
        let frame = take_audio_frame(&queue);
        assert_eq!(frame.len(), 960);
        assert!(frame.iter().all(|sample| *sample == 1200));
        assert!(queue.lock().is_empty());
    }

    #[test]
    fn nonzero_mic_samples_are_encoded() {
        std::env::set_var("OBST_TEST_TONE", "0");
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.output_fps = 30;
        let mut session = LiveSession::start(&studio, &root, true).expect("record");
        let mut tone = Vec::with_capacity(48000 * 2);
        for i in 0..48000 {
            let sample =
                ((i as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin() * 8000.0) as i16;
            tone.push(sample);
            tone.push(sample);
        }
        session.push_audio(&tone);
        for i in 0..50 {
            session.push_frame(&studio, i);
            thread::sleep(Duration::from_millis(20));
        }
        let path = session.record_path.clone().expect("path");
        session.stop_recording();
        session.stop_encode();
        let pcm = std::process::Command::new(encode::ffmpeg_bin())
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                path.to_str().unwrap(),
                "-f",
                "s16le",
                "-ac",
                "1",
                "pipe:1",
            ])
            .output()
            .expect("decode");
        let mut nonzero = 0u32;
        for chunk in pcm.stdout.chunks_exact(2) {
            let sample = i16::from_le_bytes([chunk[0], chunk[1]]);
            if sample != 0 {
                nonzero += 1;
            }
        }
        assert!(
            nonzero > 1000,
            "encoded audio samples were zero ({nonzero} nonzero, {} bytes)",
            pcm.stdout.len()
        );
    }

    #[test]
    fn stopping_outputs_leaves_the_recording_encode_running() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.output_fps = 30;
        let mut session = LiveSession::start(&studio, &root, true).expect("record");
        let ready = Instant::now() + Duration::from_secs(4);
        let mut n = 0u64;
        while session.frames() == 0 && Instant::now() < ready {
            session.push_frame(&studio, n);
            n += 1;
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            session.frames() > 0,
            "encoder never accepted a frame: {:?}",
            session.error()
        );
        session.stop_outputs();
        let before = session.frames();
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut i = 0u64;
        while session.frames() <= before && Instant::now() < deadline {
            session.push_frame(&studio, 40 + i);
            i += 1;
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            session.error().is_none(),
            "stop set an encode error: {:?}",
            session.error()
        );
        assert!(session.frames() > before, "frames stopped at {before}");
        assert!(session.encoder.is_some(), "the encoder was torn down");
        assert!(session.record.is_some(), "the recording mux was dropped");
        let path = session.record_path.clone().expect("path");
        let appeared = Instant::now() + Duration::from_secs(3);
        while !path.exists() && Instant::now() < appeared {
            session.push_frame(&studio, 90);
            thread::sleep(Duration::from_millis(30));
        }
        session.stop_recording();
        session.stop_encode();
        session.push_rgba(&[0u8; 16]);
        assert!(
            session.error().is_none(),
            "a finished encode reported {:?}",
            session.error()
        );
        assert!(path.exists(), "recording file was not created");
        assert!(fs::metadata(&path).unwrap().len() > 500);
    }

    #[test]
    fn recording_finalizes_an_mkv_with_video_and_audio() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.output_fps = 30;
        let mut session = LiveSession::start(&studio, &root, true).expect("record");
        for i in 0..90 {
            session.push_frame(&studio, i as u64);
            session.push_audio(&vec![400i16; 960]);
            thread::sleep(Duration::from_millis(20));
        }
        let path = session.record_path.clone().expect("path");
        session.stop_recording();
        session.stop_encode();
        assert!(path.exists(), "recording file was not written");
        assert!(
            fs::metadata(&path).unwrap().len() > 1000,
            "recording is empty"
        );
        let probe = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "csv=p=0",
                path.to_str().unwrap(),
            ])
            .output()
            .expect("ffprobe");
        let text = String::from_utf8_lossy(&probe.stdout);
        assert!(text.contains("h264"), "{text}");
        assert!(text.contains("aac"), "{text}");
        let rate = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=avg_frame_rate",
                "-of",
                "csv=p=0",
                path.to_str().unwrap(),
            ])
            .output()
            .expect("fps probe");
        let rate = String::from_utf8_lossy(&rate.stdout);
        assert!(
            rate.contains("30/1") || rate.contains("30/"),
            "output rate {rate}"
        );
        let live = root.join("broadcaster").join("live");
        let copies = fs::read_dir(&live).map(|d| d.count()).unwrap_or(0);
        assert_eq!(
            copies, 0,
            "enabled destinations must not leave growing ts copies"
        );
    }

    #[test]
    fn rumble_uses_the_default_server_when_only_a_key_is_saved() {
        let dest = crate::model::Destination {
            id: "rumble".into(),
            label: "Rumble".into(),
            enabled: true,
            custom: false,
            server: String::new(),
            key_hint: String::new(),
        };
        let stored = crate::account::StreamTarget {
            server: String::new(),
            key: "rumble-test-key".into(),
        };
        let (server, key, missing) = destination_target(&dest, Some(&stored));
        assert_eq!(server, crate::sinks::RUMBLE_SERVER);
        assert_eq!(key, "rumble-test-key");
        assert!(missing.is_none());
        let (_, _, missing) = destination_target(&dest, None);
        assert_eq!(
            missing.as_deref(),
            Some("Rumble has no stream key, so that copy was not sent.")
        );
    }

    fn probe_video(path: &str) -> (u32, u32, String) {
        let output = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height,avg_frame_rate",
                "-of",
                "csv=p=0",
                path,
            ])
            .output()
            .expect("ffprobe");
        let text = String::from_utf8_lossy(&output.stdout);
        let mut parts = text.trim().split(',');
        let width = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let height = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let rate = parts.next().unwrap_or("").to_string();
        (width, height, rate)
    }

    fn record_profile(
        size: &str,
        fps: u32,
        secs: u64,
    ) -> (tempfile::TempDir, u32, u32, String, f32, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        studio.software_encode = true;
        studio.output_size = size.into();
        studio.output_fps = fps;
        studio.video_kbps = crate::encode::default_video_kbps(size, fps);
        studio.keyframe_sec = 2;
        let mut session = LiveSession::start(&studio, &root, true).expect("record");
        let (width, height) = crate::encode::output_pixels(size);
        let frame = vec![48u8; (width * height * 4) as usize];
        let pcm = vec![800i16; 960];
        let period = Duration::from_nanos(1_000_000_000 / u64::from(fps.max(1)));
        let warm = Instant::now() + Duration::from_secs(4);
        while session.frames() == 0 && Instant::now() < warm {
            session.push_rgba(&frame);
            session.push_audio(&pcm);
            thread::sleep(Duration::from_millis(8));
        }
        let _ = session.ui_snapshot();
        thread::sleep(Duration::from_millis(1100));
        let _ = session.ui_snapshot();
        let before = session.frames();
        let mark = Instant::now();
        let end = Instant::now() + Duration::from_secs(secs);
        let mut next = Instant::now();
        while Instant::now() < end {
            session.push_rgba(&frame);
            session.push_audio(&pcm);
            next += period;
            if let Some(wait) = next.checked_duration_since(Instant::now()) {
                thread::sleep(wait);
            }
        }
        thread::sleep(Duration::from_millis(200));
        let measured = session.frames().saturating_sub(before) as f32 / mark.elapsed().as_secs_f32();
        let path = session.record_path.clone().expect("path");
        session.stop_recording();
        session.stop_encode();
        let (width, height, rate) = probe_video(path.to_str().unwrap());
        (dir, width, height, rate, measured, path)
    }

    #[test]
    fn software_encode_hits_output_modes_at_sixty_fps() {
        for (size, width, height) in [("720p", 1280, 720), ("1080p", 1920, 1080), ("1440p", 2560, 1440)]
        {
            let (_dir, got_w, got_h, rate, fps, path) = record_profile(size, 60, 3);
            assert_eq!((got_w, got_h), (width, height), "{size} recorded {got_w}x{got_h}");
            assert!(
                rate.contains("60/1") || rate.contains("60/"),
                "{size} output rate {rate}"
            );
            assert!(
                fps >= 45.0,
                "{size} encode fps stayed {fps} at {}",
                path.display()
            );
            let keys = std::process::Command::new("ffprobe")
                .args([
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_frames",
                    "-show_entries",
                    "frame=pict_type",
                    "-of",
                    "csv=p=0",
                    path.to_str().unwrap(),
                ])
                .output()
                .expect("keyframes");
            let types = String::from_utf8_lossy(&keys.stdout);
            let frames: Vec<&str> = types.lines().filter(|line| !line.is_empty()).collect();
            let i_frames: Vec<usize> = frames
                .iter()
                .enumerate()
                .filter(|(_, kind)| kind.starts_with('I'))
                .map(|(index, _)| index)
                .collect();
            assert!(
                i_frames.len() >= 2,
                "{size} produced {} keyframes in {} frames",
                i_frames.len(),
                frames.len()
            );
            if i_frames.len() >= 2 {
                let gap = i_frames[1] - i_frames[0];
                assert!(
                    (110..=130).contains(&gap),
                    "{size} keyframe gap {gap}, expected about 120"
                );
            }
        }
    }

    #[test]
    fn reconnect_holds_at_sixty_fps() {
        for (size, _width, _height) in [("1080p", 1920, 1080), ("1440p", 2560, 1440)] {
            let mut sink = RtmpSink::start();
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_path_buf();
            crate::account::save_stream_key(
                &root,
                "custom-1",
                &format!("rtmp://127.0.0.1:{}/live", sink.port),
                "test-key",
            )
            .unwrap();
            let mut studio = Studio::default();
            studio.add_source(crate::model::SourceKind::Test);
            studio.software_encode = true;
            studio.output_fps = 60;
            studio.output_size = size.into();
            studio.video_kbps = crate::encode::default_video_kbps(size, 60);
            studio.destinations.push(crate::model::Destination {
                id: "custom-1".into(),
                label: "Test sink".into(),
                enabled: true,
                custom: true,
                server: format!("rtmp://127.0.0.1:{}/live", sink.port),
                key_hint: String::new(),
            });
            let mut session = LiveSession::start(&studio, &root, false).expect("encode");
            let (width, height) = crate::encode::output_pixels(size);
            let frame = vec![48u8; (width * height * 4) as usize];
            let pcm = vec![1200i16; 960];
            let end = Instant::now() + Duration::from_secs(8);
            while sink.media_bytes() < 2000 && Instant::now() < end {
                session.maintain(&studio);
                session.push_rgba(&frame);
                session.push_audio(&pcm);
                thread::sleep(Duration::from_millis(16));
            }
            let first = sink.media_bytes();
            assert!(first >= 2000, "{size} RTMP sink received {first} media bytes");
            sink.restart();
            let flv_path = root.join(format!("reconnected-{size}-60.flv"));
            sink.capture_flv(flv_path.clone());
            let before = sink.media_bytes();
            let hold = Instant::now() + Duration::from_secs(6);
            while Instant::now() < hold {
                session.maintain(&studio);
                session.push_rgba(&frame);
                session.push_audio(&pcm);
                thread::sleep(Duration::from_millis(16));
            }
            let resumed = sink.media_bytes().saturating_sub(before);
            let notes = session.ui_snapshot().notes;
            let fps = session.ui_snapshot().fps;
            session.stop_encode();
            sink.finish();
            assert!(
                resumed >= 2000,
                "{size} 60 fps reconnect did not stay up, got {resumed} bytes; notes {:?}",
                notes
            );
            assert!(fps >= 1.0, "{size} snapshot fps stayed {fps}");
            let checked = std::process::Command::new(encode::ffmpeg_bin())
                .args([
                    "-v",
                    "error",
                    "-i",
                    flv_path.to_str().unwrap(),
                    "-f",
                    "null",
                    "-",
                ])
                .output()
                .unwrap();
            assert!(
                checked.status.success() && checked.stderr.is_empty(),
                "{size} reconnected 60 fps flv was corrupt: {}",
                String::from_utf8_lossy(&checked.stderr)
            );
            let (got_w, got_h, rate) = probe_video(flv_path.to_str().unwrap());
            assert_eq!((got_w, got_h), (width, height));
            assert!(
                rate.contains("60/") || rate.contains("60/1"),
                "{size} rate {rate}"
            );
        }
    }

    #[test]
    fn empty_stderr_copy_stop_reports_signal_eleven() {
        let mut child = std::process::Command::new("sh")
            .args(["-c", "kill -s 11 $$"])
            .spawn()
            .unwrap();
        let status = child.wait().unwrap();
        assert_eq!(describe_exit(status), "signal 11");
    }

    #[test]
    fn soak_writes_one_encode_to_enabled_sinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let (bytes, sink) = soak_test_pattern(&root, 40).expect("soak");
        assert!(bytes > 0, "encoder produced no bytes");
        if sink.exists() {
            let data = fs::read(&sink).unwrap();
            assert!(!data.is_empty());
            let rumble = root.join("broadcaster").join("live").join("rumble.ts");
            if rumble.exists() {
                assert_eq!(fs::read(rumble).unwrap(), data);
            }
        }
    }

    #[test]
    fn bitrate_ignores_drops_during_encoder_restart_grace() {
        let now = Instant::now();
        assert!(bitrate_holds_during_restart(true, now, now));
        assert!(bitrate_holds_during_restart(
            false,
            now,
            now + Duration::from_secs(2)
        ));
        assert!(!bitrate_holds_during_restart(
            false,
            now + Duration::from_secs(3),
            now
        ));
    }
}
