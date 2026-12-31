use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::bot_connect;
use crate::custom_docks;
use crate::model::Studio;
use crate::persist;
use crate::VERSION;

pub const DEFAULT_PORT: u16 = 47832;
pub const SERVER_NAME: &str = "Off-Brand Studio";
const MAX_BODY: usize = 1024 * 1024;
const PROTOCOL: &str = "2025-03-26";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    ReadOnly,
    Live,
    Full,
}

impl Tier {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "live" | "live-control" | "live_control" => Self::Live,
            "full" | "full-control" | "full_control" => Self::Full,
            _ => Self::ReadOnly,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::Live => "live",
            Self::Full => "full",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::ReadOnly => "Read-only",
            Self::Live => "Live control",
            Self::Full => "Full control",
        }
    }

    fn allows(self, needed: Self) -> bool {
        (self as u8) >= (needed as u8)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingApproval {
    pub agent: String,
    pub action: String,
    pub tool: String,
}

pub struct Access {
    tier: Mutex<Tier>,
    session_full: AtomicBool,
    once_tool: Mutex<Option<String>>,
    pending: Mutex<Option<PendingApproval>>,
    client_name: Mutex<String>,
    connected_name: Mutex<String>,
    last_seen: Mutex<String>,
    seen_generation: std::sync::atomic::AtomicU64,
}

impl Access {
    pub fn new(tier: Tier) -> Self {
        Self {
            tier: Mutex::new(tier),
            session_full: AtomicBool::new(false),
            once_tool: Mutex::new(None),
            pending: Mutex::new(None),
            client_name: Mutex::new(String::new()),
            connected_name: Mutex::new(String::new()),
            last_seen: Mutex::new(String::new()),
            seen_generation: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub fn set_tier(&self, tier: Tier) {
        *self.tier.lock() = tier;
        if tier == Tier::Full {
            self.session_full.store(false, Ordering::SeqCst);
            *self.once_tool.lock() = None;
            *self.pending.lock() = None;
        }
    }

    pub fn set_client_name(&self, name: &str) {
        let name = name.trim();
        if !name.is_empty() {
            *self.client_name.lock() = name.to_string();
        }
    }

    pub fn set_connected_name(&self, name: &str) {
        *self.connected_name.lock() = name.trim().to_string();
    }

    pub fn mark_connected(&self, name: &str) {
        let name = bot_connect::client_name(Some(name));
        *self.client_name.lock() = name.clone();
        *self.connected_name.lock() = name;
        *self.last_seen.lock() = now_stamp();
        self.seen_generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn touch_connected(&self) {
        if self.connected_name.lock().is_empty() {
            return;
        }
        *self.last_seen.lock() = now_stamp();
        self.seen_generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn connected_name(&self) -> String {
        self.connected_name.lock().clone()
    }

    pub fn last_seen(&self) -> String {
        self.last_seen.lock().clone()
    }

    pub fn seen_generation(&self) -> u64 {
        self.seen_generation.load(Ordering::SeqCst)
    }

    pub fn clear_connected(&self) {
        self.client_name.lock().clear();
        self.connected_name.lock().clear();
        self.last_seen.lock().clear();
        self.seen_generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn pending(&self) -> Option<PendingApproval> {
        self.pending.lock().clone()
    }

    pub fn allow_once(&self) {
        if let Some(pending) = self.pending.lock().take() {
            *self.once_tool.lock() = Some(pending.tool);
        }
    }

    pub fn allow_session(&self) {
        self.session_full.store(true, Ordering::SeqCst);
        *self.once_tool.lock() = None;
        *self.pending.lock() = None;
    }

    pub fn deny(&self) {
        *self.pending.lock() = None;
        *self.once_tool.lock() = None;
    }

    pub fn clear_session(&self) {
        self.session_full.store(false, Ordering::SeqCst);
        *self.once_tool.lock() = None;
        *self.pending.lock() = None;
    }

    fn agent_label(&self) -> String {
        let connected = self.connected_name.lock().clone();
        if !connected.is_empty() {
            return connected;
        }
        let client = self.client_name.lock().clone();
        if !client.is_empty() {
            return client;
        }
        "Bot".into()
    }

    fn allows_tool(&self, name: &str, needed: Tier) -> bool {
        let tier = *self.tier.lock();
        if tier.allows(needed) {
            return true;
        }
        if needed != Tier::Full || tier != Tier::Live {
            return false;
        }
        if self.session_full.load(Ordering::SeqCst) {
            return true;
        }
        let mut once = self.once_tool.lock();
        if once.as_deref() == Some(name) {
            *once = None;
            return true;
        }
        false
    }

    fn request_full(&self, tool: &str) -> PendingApproval {
        let pending = PendingApproval {
            agent: self.agent_label(),
            action: action_label(tool),
            tool: tool.to_string(),
        };
        *self.pending.lock() = Some(pending.clone());
        pending
    }
}

pub fn action_label(tool: &str) -> String {
    match tool {
        "start_streaming" => "Start streaming".into(),
        "stop_streaming" => "Stop streaming".into(),
        "start_recording" => "Start recording".into(),
        "stop_recording" => "Stop recording".into(),
        other => other.replace('_', " "),
    }
}

#[derive(Clone, Debug)]
pub enum Command {
    SwitchScene {
        scene: String,
    },
    RenameScene {
        scene: String,
        name: String,
    },
    SetSourceVisibility {
        source: String,
        visible: bool,
    },
    SetMixerVolume {
        strip: String,
        volume: f32,
    },
    SetMixerMute {
        strip: String,
        muted: bool,
    },
    SetStreamInfo {
        title: Option<String>,
        category: Option<String>,
        apply: bool,
    },
    SaveClip,
    AddCustomDock {
        name: String,
        url: String,
    },
    RemoveCustomDock {
        dock: String,
    },
    UpdateSettings {
        patch: Value,
    },
    SetBitrate {
        kbps: u32,
    },
    SetDynamicBitrate {
        enabled: bool,
    },
    StartStreaming,
    StopStreaming,
    StartRecording,
    StopRecording,
    SetBotAwake {
        awake: bool,
    },
    SetBotLine {
        text: String,
    },
    PlayBotAudio {
        path: Option<String>,
        data: Option<String>,
    },
    SpeakBot {
        text: String,
    },
}

pub trait Host: Send + Sync {
    fn studio(&self) -> Studio;
    fn run(&self, command: Command) -> Result<Value, String>;
}

pub struct MemoryHost {
    studio: Mutex<Studio>,
}

impl MemoryHost {
    pub fn new(studio: Studio) -> Self {
        Self {
            studio: Mutex::new(studio),
        }
    }

    pub fn snapshot(&self) -> Studio {
        self.studio.lock().clone()
    }

    pub fn edit(&self, edit: impl FnOnce(&mut Studio)) {
        edit(&mut self.studio.lock());
    }
}

impl Host for MemoryHost {
    fn studio(&self) -> Studio {
        self.snapshot()
    }

    fn run(&self, command: Command) -> Result<Value, String> {
        let mut studio = self.studio.lock();
        apply_command(&mut studio, command)
    }
}

pub struct LiveHost {
    studio: Mutex<Studio>,
    tx: Sender<(Command, Sender<Result<Value, String>>)>,
    wake: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl LiveHost {
    pub fn set_wake(&self, wake: Arc<dyn Fn() + Send + Sync>) {
        *self.wake.lock() = Some(wake);
    }

    pub fn publish(&self, studio: &Studio) {
        *self.studio.lock() = studio.clone();
    }

    fn wake_ui(&self) {
        if let Some(wake) = self.wake.lock().clone() {
            wake();
        }
    }
}

impl Host for LiveHost {
    fn studio(&self) -> Studio {
        self.studio.lock().clone()
    }

    fn run(&self, command: Command) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send((command, tx))
            .map_err(|_| "The studio is closing.".to_string())?;
        self.wake_ui();
        rx.recv_timeout(Duration::from_secs(8))
            .map_err(|_| "The studio did not apply that command.".to_string())?
    }
}

pub struct CommandInbox {
    rx: Receiver<(Command, Sender<Result<Value, String>>)>,
}

impl CommandInbox {
    pub fn drain(&self) -> Vec<(Command, Sender<Result<Value, String>>)> {
        let mut out = Vec::new();
        while let Ok(item) = self.rx.try_recv() {
            out.push(item);
        }
        out
    }
}

pub fn live_pair(studio: Studio) -> (Arc<LiveHost>, CommandInbox) {
    let (tx, rx) = mpsc::channel();
    (
        Arc::new(LiveHost {
            studio: Mutex::new(studio),
            tx,
            wake: Mutex::new(None),
        }),
        CommandInbox { rx },
    )
}

pub struct Server {
    stop: Arc<AtomicBool>,
    token: Arc<Mutex<String>>,
    access: Arc<Access>,
    port: u16,
    join: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start(
        host: Arc<dyn Host>,
        token: String,
        port: u16,
        tier: Tier,
    ) -> Result<Self, String> {
        Self::start_with(host, token, port, Arc::new(Access::new(tier)), false)
    }

    pub fn start_fallback(
        host: Arc<dyn Host>,
        token: String,
        port: u16,
        access: Arc<Access>,
    ) -> Result<Self, String> {
        Self::start_with(host, token, port, access, true)
    }

    fn start_with(
        host: Arc<dyn Host>,
        token: String,
        port: u16,
        access: Arc<Access>,
        fallback: bool,
    ) -> Result<Self, String> {
        if token.trim().is_empty() {
            return Err("MCP token is missing.".into());
        }
        let listener = bind_local(port, fallback)?;
        listener
            .set_nonblocking(true)
            .map_err(|err| format!("Could not set the MCP listener: {err}"))?;
        let bound = listener
            .local_addr()
            .map_err(|err| format!("MCP listener has no address: {err}"))?
            .port();
        let stop = Arc::new(AtomicBool::new(false));
        let token = Arc::new(Mutex::new(token));
        let thread_stop = stop.clone();
        let thread_token = token.clone();
        let thread_access = access.clone();
        let join = thread::Builder::new()
            .name("obst-mcp".into())
            .spawn(move || serve(listener, host, thread_token, thread_access, thread_stop))
            .map_err(|err| format!("Could not start the MCP thread: {err}"))?;
        Ok(Self {
            stop,
            token,
            access,
            port: bound,
            join: Some(join),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn access(&self) -> Arc<Access> {
        self.access.clone()
    }

    pub fn set_token(&self, token: String) {
        *self.token.lock() = token;
    }

    pub fn set_tier(&self, tier: Tier) {
        self.access.set_tier(tier);
    }

    pub fn stop(mut self) {
        self.halt();
    }

    fn halt(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Some(join) = self.join.take() {
            let started = Instant::now();
            while !join.is_finished() && started.elapsed() < Duration::from_millis(400) {
                thread::sleep(Duration::from_millis(5));
            }
            let _ = join.join();
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.halt();
    }
}

fn bind_local(port: u16, fallback: bool) -> Result<TcpListener, String> {
    match TcpListener::bind(("127.0.0.1", port)) {
        Ok(listener) => Ok(listener),
        Err(err) if fallback && port != 0 => TcpListener::bind(("127.0.0.1", 0)).map_err(|fallback_err| {
            format!("Could not listen on 127.0.0.1:{port} ({err}) or a fallback port ({fallback_err})")
        }),
        Err(err) => Err(format!("Could not listen on 127.0.0.1:{port}: {err}")),
    }
}

pub fn launch_local(
    profile: &std::path::Path,
    host: Arc<dyn Host>,
    port: u16,
    access: Arc<Access>,
) -> Result<Server, String> {
    let token = persist::load_or_create_mcp_token(profile).map_err(|err| err.to_string())?;
    let server = Server::start_fallback(host, token, port, access)?;
    persist::write_mcp_endpoint(
        profile,
        server.port(),
        server.access.tier.lock().as_str(),
        None,
    )
    .map_err(|err| err.to_string())?;
    Ok(server)
}

pub fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn mcp_json(port: u16, token: &str) -> String {
    bot_connect::local_mcp_json(port, token)
}

pub fn status_line(listening: Option<u16>) -> String {
    match listening {
        Some(port) => format!("Listening on 127.0.0.1:{port}"),
        None => "Stopped".into(),
    }
}

pub fn apply_command(studio: &mut Studio, command: Command) -> Result<Value, String> {
    match command {
        Command::SwitchScene { scene } => {
            let index = find_scene(studio, &scene)?;
            studio.preview_scene = index;
            if !studio.studio_mode {
                studio.program_scene = index;
            }
            Ok(scene_json(studio, index))
        }
        Command::RenameScene { scene, name } => {
            let index = find_scene(studio, &scene)?;
            studio
                .rename_scene(index, &name)
                .map_err(|err| err.message().to_string())?;
            Ok(scene_json(studio, index))
        }
        Command::SetSourceVisibility { source, visible } => {
            let src = find_source_mut(studio, &source)?;
            src.visible = visible;
            Ok(json!({ "id": src.id, "name": src.name, "visible": src.visible }))
        }
        Command::SetMixerVolume { strip, volume } => {
            let row = find_strip_mut(studio, &strip)?;
            row.volume = volume.clamp(0.0, 1.0);
            Ok(
                json!({ "id": row.id, "label": row.label, "volume": row.volume, "muted": row.muted }),
            )
        }
        Command::SetMixerMute { strip, muted } => {
            let row = find_strip_mut(studio, &strip)?;
            row.muted = muted;
            Ok(
                json!({ "id": row.id, "label": row.label, "volume": row.volume, "muted": row.muted }),
            )
        }
        Command::SetStreamInfo {
            title,
            category,
            apply: _,
        } => {
            if let Some(title) = title {
                studio.title = title;
            }
            if let Some(category) = category {
                studio.category = category;
            }
            Ok(json!({ "title": studio.title, "category": studio.category }))
        }
        Command::SaveClip => Ok(json!({ "queued": true })),
        Command::AddCustomDock { name, url } => {
            let id = custom_docks::add_custom_dock(&mut studio.custom_docks, &name, &url)
                .ok_or_else(|| "A custom dock needs a name and a URL.".to_string())?;
            Ok(json!({ "id": id, "name": name.trim(), "url": url.trim() }))
        }
        Command::RemoveCustomDock { dock } => {
            let id = studio
                .custom_docks
                .iter()
                .find(|row| row.id == dock || row.name.eq_ignore_ascii_case(&dock))
                .map(|row| row.id.clone())
                .ok_or_else(|| format!("No custom dock named {dock}."))?;
            custom_docks::remove_custom_dock(&mut studio.custom_docks, &id);
            Ok(json!({ "id": id, "removed": true }))
        }
        Command::UpdateSettings { patch } => apply_settings_patch(studio, &patch),
        Command::SetBitrate { kbps } => {
            studio.video_kbps = crate::dynamic_bitrate::clamp_target(kbps);
            if !studio.live {
                studio.active_video_kbps = studio.video_kbps;
            }
            Ok(settings_json(studio))
        }
        Command::SetDynamicBitrate { enabled } => {
            studio.dynamic_bitrate = enabled;
            studio.dynamic_bitrate_state = if enabled { "holding" } else { "off" }.into();
            Ok(settings_json(studio))
        }
        Command::StartStreaming => {
            studio.live = true;
            Ok(json!({ "live": true, "recording": studio.recording }))
        }
        Command::StopStreaming => {
            studio.live = false;
            Ok(json!({ "live": false, "recording": studio.recording }))
        }
        Command::StartRecording => {
            studio.recording = true;
            Ok(json!({ "live": studio.live, "recording": true }))
        }
        Command::StopRecording => {
            studio.recording = false;
            Ok(json!({ "live": studio.live, "recording": false }))
        }
        Command::SetBotAwake { awake } => {
            studio.bot_awake = awake;
            Ok(bot_status_json(studio))
        }
        Command::SetBotLine { text } => {
            studio.bot_line = text.chars().take(240).collect();
            sync_cohost_text(studio);
            Ok(bot_status_json(studio))
        }
        Command::PlayBotAudio { path, data } => {
            if !studio.bot_awake {
                return Err("The bot is asleep. Wake the bot before playback.".into());
            }
            Ok(json!({
                "queued": true,
                "path": path,
                "has_data": data.as_ref().is_some_and(|value| !value.is_empty()),
            }))
        }
        Command::SpeakBot { text } => {
            if !studio.bot_awake {
                return Err("The bot is asleep. Wake the bot before playback.".into());
            }
            studio.bot_line = text.chars().take(240).collect();
            sync_cohost_text(studio);
            Ok(bot_status_json(studio))
        }
    }
}

pub fn read_tool(studio: &Studio, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "get_studio_status" => Ok(json!({
            "version": VERSION,
            "live": studio.live,
            "recording": studio.recording,
            "studio_mode": studio.studio_mode,
            "preview_scene": studio.preview().name,
            "program_scene": studio.program().name,
            "title": studio.title,
            "category": studio.category,
            "mcp_tier": studio.mcp_tier,
            "video_kbps": studio.video_kbps,
            "active_video_kbps": active_kbps(studio),
            "dynamic_bitrate": studio.dynamic_bitrate,
            "dynamic_bitrate_state": dynamic_state(studio),
            "voice": voice_status_json(studio),
        })),
        "get_settings" => Ok(settings_json(studio)),
        "get_voice_commands" => Ok(voice_events_json(studio, 0)),
        "poll_voice_events" => {
            let after = args
                .get("after")
                .and_then(Value::as_u64)
                .or_else(|| {
                    args.get("after")
                        .and_then(Value::as_i64)
                        .map(|n| n.max(0) as u64)
                })
                .unwrap_or(0);
            Ok(voice_events_json(studio, after))
        }
        "list_scenes" => Ok(json!({
            "preview_scene": studio.preview_scene,
            "program_scene": studio.program_scene,
            "scenes": studio.scenes.iter().enumerate().map(|(i, scene)| json!({
                "index": i,
                "id": scene.id,
                "name": scene.name,
                "sources": scene.sources.len(),
            })).collect::<Vec<_>>(),
        })),
        "list_sources" => {
            let scene = match args.get("scene").and_then(Value::as_str) {
                Some(name) => {
                    let index = find_scene(studio, name)?;
                    &studio.scenes[index]
                }
                None => studio.preview(),
            };
            Ok(json!({
                "scene": scene.name,
                "sources": scene.sources.iter().map(|src| json!({
                    "id": src.id,
                    "name": src.name,
                    "kind": src.kind.label(),
                    "visible": src.visible,
                    "locked": src.locked,
                })).collect::<Vec<_>>(),
            }))
        }
        "get_mixer" => Ok(json!({
            "master_mute": studio.master_mute,
            "strips": studio.mixer.iter().map(|strip| json!({
                "id": strip.id,
                "label": strip.label,
                "kind": strip.kind_name(),
                "volume": strip.volume,
                "muted": strip.muted,
            })).collect::<Vec<_>>(),
        })),
        "get_stream_info" => Ok(json!({
            "title": studio.title,
            "category": studio.category,
        })),
        "list_custom_docks" => Ok(json!({
            "docks": studio.custom_docks.iter().map(|dock| json!({
                "id": dock.id,
                "name": dock.name,
                "url": dock.url,
            })).collect::<Vec<_>>(),
        })),
        "get_bot_status" => Ok(bot_status_json(studio)),
        other => Err(format!("Unknown tool {other}.")),
    }
}

fn serve(
    listener: TcpListener,
    host: Arc<dyn Host>,
    token: Arc<Mutex<String>>,
    access: Arc<Access>,
    stop: Arc<AtomicBool>,
) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, addr)) => {
                if !addr.ip().is_loopback() {
                    continue;
                }
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                let host = host.clone();
                let token = token.lock().clone();
                let access = access.clone();
                thread::spawn(move || {
                    let _ = handle_client(stream, host, &token, access);
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
}

fn handle_client(
    mut stream: TcpStream,
    host: Arc<dyn Host>,
    token: &str,
    access: Arc<Access>,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(12)))?;
    stream.set_write_timeout(Some(Duration::from_secs(12)))?;
    let request = match read_request(&mut stream) {
        Ok(request) => request,
        Err(_) => {
            write_response(
                &mut stream,
                400,
                "Bad Request",
                "text/plain",
                b"Bad Request",
            )?;
            return Ok(());
        }
    };
    let path = request.path.trim_end_matches('/');
    if path != "/mcp" {
        write_response(
            &mut stream,
            405,
            "Method Not Allowed",
            "text/plain",
            b"POST /mcp",
        )?;
        return Ok(());
    }
    if request.method == "OPTIONS" {
        write_cors(
            &mut stream,
            204,
            "No Content",
            "text/plain",
            b"",
            request.origin.as_deref(),
        )?;
        return Ok(());
    }
    if !origin_allowed(request.origin.as_deref(), request.host.as_deref()) {
        write_cors(
            &mut stream,
            403,
            "Forbidden",
            "text/plain",
            b"Forbidden",
            request.origin.as_deref(),
        )?;
        return Ok(());
    }
    if !authorized(
        request.authorization.as_deref(),
        request.query_token.as_deref(),
        token,
    ) {
        write_cors(
            &mut stream,
            401,
            "Unauthorized",
            "text/plain",
            b"Unauthorized",
            request.origin.as_deref(),
        )?;
        return Ok(());
    }
    if request.method == "GET" {
        let body = json!({
            "ok": true,
            "server": SERVER_NAME,
            "version": VERSION,
            "transport": "http",
        });
        write_cors_json(&mut stream, 200, &body, request.origin.as_deref())?;
        return Ok(());
    }
    if request.method != "POST" {
        write_cors(
            &mut stream,
            405,
            "Method Not Allowed",
            "text/plain",
            b"POST /mcp",
            request.origin.as_deref(),
        )?;
        return Ok(());
    }
    access.touch_connected();
    let parsed: Value = match serde_json::from_slice(&request.body) {
        Ok(value) => value,
        Err(_) => {
            let body = rpc_error(Value::Null, -32700, "Parse error");
            write_json(&mut stream, 200, &body)?;
            return Ok(());
        }
    };
    match dispatch(&parsed, host.as_ref(), access.as_ref()) {
        Dispatch::Notification => {
            write_cors(
                &mut stream,
                202,
                "Accepted",
                "text/plain",
                b"",
                request.origin.as_deref(),
            )?;
        }
        Dispatch::Response(body) => {
            write_cors_json(&mut stream, 200, &body, request.origin.as_deref())?
        }
    }
    let _ = stream.shutdown(Shutdown::Both);
    Ok(())
}

enum Dispatch {
    Notification,
    Response(Value),
}

fn dispatch(message: &Value, host: &dyn Host, access: &Access) -> Dispatch {
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let id = message.get("id").cloned();
    if id.is_none() {
        return Dispatch::Notification;
    }
    let id = id.unwrap_or(Value::Null);
    let params = message.get("params").cloned().unwrap_or(json!({}));
    let result = match method {
        "initialize" => {
            let name = params
                .get("clientInfo")
                .and_then(|info| info.get("name"))
                .and_then(Value::as_str);
            access.mark_connected(&bot_connect::client_name(name));
            Ok(initialize_result(&params))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_list() })),
        "tools/call" => call_tool(host, access, &params),
        "" => Err((-32600, "Invalid Request".into())),
        other => Err((-32601, format!("Method not found: {other}"))),
    };
    Dispatch::Response(match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err((code, message)) => rpc_error(id, code, &message),
    })
}

fn initialize_result(params: &Value) -> Value {
    let requested = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or(PROTOCOL);
    let protocol = match requested {
        "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25" => requested,
        _ => PROTOCOL,
    };
    json!({
        "protocolVersion": protocol,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": SERVER_NAME, "version": VERSION },
    })
}

fn call_tool(host: &dyn Host, access: &Access, params: &Value) -> Result<Value, (i64, String)> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or((-32602, "tools/call needs a tool name.".into()))?;
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    let needed = tool_tier(name).ok_or((-32601, format!("Unknown tool {name}.")))?;
    if !access.allows_tool(name, needed) {
        let tier = *access.tier.lock();
        if needed == Tier::Full && tier == Tier::Live {
            let pending = access.request_full(name);
            return Err((
                -32002,
                format!(
                    "{} requested {}. Waiting for approval. Retry after the user allows it.",
                    pending.agent, pending.action
                ),
            ));
        }
        return Err((
            -32001,
            format!(
                "Tool {name} requires {}. Current tier is {}.",
                needed.label(),
                tier.label()
            ),
        ));
    }
    let outcome = if is_read_tool(name) {
        read_tool(&host.studio(), name, &args)
    } else {
        parse_command(name, &args).and_then(|command| host.run(command))
    };
    match outcome {
        Ok(value) => Ok(tool_text(&value, false)),
        Err(err) => Ok(tool_text(&json!({ "error": err }), true)),
    }
}

fn parse_command(name: &str, args: &Value) -> Result<Command, String> {
    match name {
        "switch_scene" => Ok(Command::SwitchScene {
            scene: required_string(args, &["scene", "name", "index"])?,
        }),
        "rename_scene" => Ok(Command::RenameScene {
            scene: required_string(args, &["scene", "index"])?,
            name: args
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing name.".to_string())?
                .to_string(),
        }),
        "set_source_visibility" => Ok(Command::SetSourceVisibility {
            source: required_string(args, &["source", "name", "id"])?,
            visible: required_bool(args, "visible")?,
        }),
        "set_mixer_volume" => Ok(Command::SetMixerVolume {
            strip: required_string(args, &["strip", "id", "label"])?,
            volume: required_f32(args, "volume")?,
        }),
        "set_mixer_mute" => Ok(Command::SetMixerMute {
            strip: required_string(args, &["strip", "id", "label"])?,
            muted: required_bool(args, "muted")?,
        }),
        "set_stream_info" => Ok(Command::SetStreamInfo {
            title: optional_string(args, "title"),
            category: optional_string(args, "category"),
            apply: args.get("apply").and_then(Value::as_bool).unwrap_or(true),
        }),
        "save_clip" => Ok(Command::SaveClip),
        "add_custom_dock" => Ok(Command::AddCustomDock {
            name: required_string(args, &["name"])?,
            url: required_string(args, &["url"])?,
        }),
        "remove_custom_dock" => Ok(Command::RemoveCustomDock {
            dock: required_string(args, &["dock", "id", "name"])?,
        }),
        "update_settings" => Ok(Command::UpdateSettings {
            patch: args.clone(),
        }),
        "set_bitrate" => Ok(Command::SetBitrate {
            kbps: required_u32(args, &["kbps", "bitrate", "video_kbps"])?,
        }),
        "set_dynamic_bitrate" => Ok(Command::SetDynamicBitrate {
            enabled: required_bool(args, "enabled")?,
        }),
        "start_streaming" => Ok(Command::StartStreaming),
        "stop_streaming" => Ok(Command::StopStreaming),
        "start_recording" => Ok(Command::StartRecording),
        "stop_recording" => Ok(Command::StopRecording),
        "set_bot_awake" => Ok(Command::SetBotAwake {
            awake: required_bool(args, "awake")?,
        }),
        "set_bot_line" => Ok(Command::SetBotLine {
            text: required_string(args, &["text", "line"])?,
        }),
        "play_bot_audio" => Ok(Command::PlayBotAudio {
            path: optional_string(args, "path"),
            data: optional_string(args, "data"),
        }),
        "speak_bot" => Ok(Command::SpeakBot {
            text: required_string(args, &["text", "line"])?,
        }),
        other => Err(format!("Unknown tool {other}.")),
    }
}

fn tool_tier(name: &str) -> Option<Tier> {
    Some(match name {
        "get_studio_status" | "list_scenes" | "list_sources" | "get_mixer" | "get_stream_info"
        | "list_custom_docks" | "get_settings" | "get_voice_commands" | "poll_voice_events"
        | "get_bot_status" => Tier::ReadOnly,
        "switch_scene"
        | "rename_scene"
        | "set_source_visibility"
        | "set_mixer_volume"
        | "set_mixer_mute"
        | "set_stream_info"
        | "save_clip"
        | "add_custom_dock"
        | "remove_custom_dock"
        | "update_settings"
        | "set_bitrate"
        | "set_dynamic_bitrate"
        | "set_bot_awake"
        | "set_bot_line"
        | "play_bot_audio"
        | "speak_bot" => Tier::Live,
        "start_streaming" | "stop_streaming" | "start_recording" | "stop_recording" => Tier::Full,
        _ => return None,
    })
}

fn is_read_tool(name: &str) -> bool {
    matches!(
        name,
        "get_studio_status"
            | "list_scenes"
            | "list_sources"
            | "get_mixer"
            | "get_stream_info"
            | "list_custom_docks"
            | "get_settings"
            | "get_voice_commands"
            | "poll_voice_events"
            | "get_bot_status"
    )
}

fn tool_list() -> Vec<Value> {
    vec![
        tool(
            "get_studio_status",
            "Read live, recording, scene, and title state.",
            json!({}),
        ),
        tool(
            "list_scenes",
            "List scenes and which one is preview or program.",
            json!({}),
        ),
        tool(
            "list_sources",
            "List sources on the preview scene, or on a named scene.",
            json!({ "scene": { "type": "string" } }),
        ),
        tool(
            "get_mixer",
            "Read mixer strips, volumes, and mutes.",
            json!({}),
        ),
        tool(
            "get_stream_info",
            "Read the stream title and category.",
            json!({}),
        ),
        tool("list_custom_docks", "List custom docks.", json!({})),
        tool(
            "get_settings",
            "Read output, recording, stream, and voice settings. Stream keys and tokens are omitted.",
            json!({}),
        ),
        tool(
            "get_voice_commands",
            "Read recent local voice transcripts and commands. Tokens are never included.",
            json!({}),
        ),
        tool(
            "poll_voice_events",
            "Read voice events newer than an optional sequence number.",
            json!({ "after": { "type": "integer" } }),
        ),
        tool(
            "switch_scene",
            "Switch the preview scene. Program follows unless Studio Mode is on.",
            json!({ "scene": { "type": "string", "description": "Scene name or index" } }),
        ),
        tool(
            "rename_scene",
            "Rename a scene in place. Sources, order, and the active scene stay the same.",
            json!({
                "scene": { "type": "string", "description": "Scene name or index" },
                "name": { "type": "string", "description": "New scene name" }
            }),
        ),
        tool(
            "set_source_visibility",
            "Show or hide a source on the preview scene.",
            json!({
                "source": { "type": "string" },
                "visible": { "type": "boolean" }
            }),
        ),
        tool(
            "set_mixer_volume",
            "Set a mixer strip volume from 0.0 to 1.0.",
            json!({
                "strip": { "type": "string" },
                "volume": { "type": "number" }
            }),
        ),
        tool(
            "set_mixer_mute",
            "Mute or unmute a mixer strip.",
            json!({
                "strip": { "type": "string" },
                "muted": { "type": "boolean" }
            }),
        ),
        tool(
            "set_stream_info",
            "Set the stream title and category.",
            json!({
                "title": { "type": "string" },
                "category": { "type": "string" },
                "apply": { "type": "boolean" }
            }),
        ),
        tool(
            "save_clip",
            "Save a replay clip from the current buffer.",
            json!({}),
        ),
        tool(
            "add_custom_dock",
            "Add a custom dock with a name and URL.",
            json!({
                "name": { "type": "string" },
                "url": { "type": "string" }
            }),
        ),
        tool(
            "remove_custom_dock",
            "Remove a custom dock by id or name.",
            json!({ "dock": { "type": "string" } }),
        ),
        tool(
            "update_settings",
            "Update output or recording settings. Stream keys and tokens cannot be set here.",
            json!({
                "video_kbps": { "type": "integer" },
                "dynamic_bitrate": { "type": "boolean" },
                "output_size": { "type": "string" },
                "output_fps": { "type": "integer" },
                "encoder": { "type": "string" },
                "keyframe_sec": { "type": "integer" }
            }),
        ),
        tool(
            "set_bitrate",
            "Set the target video bitrate in kbps.",
            json!({ "kbps": { "type": "integer" } }),
        ),
        tool(
            "set_dynamic_bitrate",
            "Turn Auto / Dynamic Bitrate on or off.",
            json!({ "enabled": { "type": "boolean" } }),
        ),
        tool(
            "start_streaming",
            "Start streaming to every destination that is on.",
            json!({}),
        ),
        tool("stop_streaming", "Stop streaming.", json!({})),
        tool(
            "start_recording",
            "Start recording the current encode.",
            json!({}),
        ),
        tool("stop_recording", "Stop recording.", json!({})),
        tool(
            "get_bot_status",
            "Read bot wake, mute, overlay line, and mixer state.",
            json!({}),
        ),
        tool(
            "set_bot_awake",
            "Wake or sleep the co-host bot.",
            json!({ "awake": { "type": "boolean" } }),
        ),
        tool(
            "set_bot_line",
            "Set the co-host overlay line.",
            json!({ "text": { "type": "string" } }),
        ),
        tool(
            "play_bot_audio",
            "Play a local audio file or base64 clip on the Bot mixer strip.",
            json!({
                "path": { "type": "string" },
                "data": { "type": "string" }
            }),
        ),
        tool(
            "speak_bot",
            "Speak text through the Bot mixer strip and co-host overlay.",
            json!({ "text": { "type": "string" } }),
        ),
    ]
}

fn tool(name: &str, description: &str, properties: Value) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
        }
    })
}

fn tool_text(value: &Value, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": value.to_string() }],
        "isError": is_error,
    })
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn active_kbps(studio: &Studio) -> u32 {
    if studio.active_video_kbps == 0 {
        studio.video_kbps
    } else {
        studio.active_video_kbps
    }
}

fn voice_status_json(studio: &Studio) -> Value {
    json!({
        "enabled": studio.voice_enabled,
        "status": voice_status_label(studio),
        "device": studio.voice_device,
        "wake_phrase": studio.voice_wake_phrase,
        "wake_enabled": studio.voice_wake_enabled,
        "hot_phrases": studio.voice_hot_phrases,
        "allow_stream_commands": studio.voice_allow_stream_commands,
        "last_command": studio.voice_last_command,
        "last_transcript": studio.voice_last_transcript,
        "backend": crate::whisper::BACKEND_NAME,
        "commands": crate::voice::BUILTIN_COMMANDS,
    })
}

fn voice_status_label(studio: &Studio) -> String {
    if !studio.voice_enabled {
        return "off".into();
    }
    if studio.voice_status.trim().is_empty() {
        "listening".into()
    } else {
        studio.voice_status.clone()
    }
}

fn voice_events_json(studio: &Studio, after: u64) -> Value {
    let events = crate::voice::events_since(&studio.voice_events, after);
    json!({
        "status": voice_status_label(studio),
        "last_command": studio.voice_last_command,
        "last_transcript": studio.voice_last_transcript,
        "seq": studio.voice_event_seq,
        "events": events.iter().map(|event| json!({
            "seq": event.seq,
            "kind": event.kind,
            "text": event.text,
            "command": event.command,
        })).collect::<Vec<_>>(),
    })
}

fn dynamic_state(studio: &Studio) -> String {
    if studio.dynamic_bitrate_state.trim().is_empty() {
        if studio.dynamic_bitrate {
            "holding".into()
        } else {
            "off".into()
        }
    } else {
        studio.dynamic_bitrate_state.clone()
    }
}

pub fn settings_json(studio: &Studio) -> Value {
    json!({
        "output_size": studio.output_size,
        "output_fps": studio.output_fps,
        "video_kbps": studio.video_kbps,
        "active_video_kbps": active_kbps(studio),
        "dynamic_bitrate": studio.dynamic_bitrate,
        "dynamic_bitrate_state": dynamic_state(studio),
        "keyframe_sec": studio.keyframe_sec,
        "encoder": studio.encoder,
        "software_encode": studio.software_encode,
        "sample_rate": studio.sample_rate,
        "audio_channels": studio.audio_channels,
        "downscale": studio.downscale,
        "recording_format": studio.recording_format,
        "clip_seconds": studio.clip_seconds,
        "title": studio.title,
        "category": studio.category,
        "mcp_enabled": studio.mcp_enabled,
        "mcp_port": studio.mcp_port,
        "mcp_tier": studio.mcp_tier,
        "voice_enabled": studio.voice_enabled,
        "voice_device": studio.voice_device,
        "voice_wake_phrase": studio.voice_wake_phrase,
        "voice_wake_enabled": studio.voice_wake_enabled,
        "voice_hot_phrases": studio.voice_hot_phrases,
        "voice_allow_stream_commands": studio.voice_allow_stream_commands,
        "voice": voice_status_json(studio),
        "destinations": studio.destinations.iter().map(|dest| json!({
            "id": dest.id,
            "label": dest.label,
            "enabled": dest.enabled,
            "custom": dest.custom,
            "server": dest.server,
            "key_configured": !dest.key_hint.trim().is_empty(),
        })).collect::<Vec<_>>(),
        "custom_docks": studio.custom_docks.iter().map(|dock| json!({
            "id": dock.id,
            "name": dock.name,
            "url": dock.url,
        })).collect::<Vec<_>>(),
    })
}

fn apply_settings_patch(studio: &mut Studio, patch: &Value) -> Result<Value, String> {
    const BLOCKED: &[&str] = &[
        "stream_key",
        "key",
        "token",
        "mcp_token",
        "password",
        "secret",
        "cookie",
        "access_token",
        "device_secret",
    ];
    if let Some(object) = patch.as_object() {
        for key in object.keys() {
            let lower = key.to_ascii_lowercase();
            if BLOCKED.iter().any(|blocked| lower.contains(blocked)) {
                return Err(
                    "Settings updates cannot include stream keys, tokens, or other secrets.".into(),
                );
            }
        }
    }
    let live_locked = studio.live || studio.recording;
    if live_locked
        && (patch.get("output_size").is_some()
            || patch.get("output_fps").is_some()
            || patch.get("encoder").is_some()
            || patch.get("keyframe_sec").is_some())
    {
        return Err("Stop streaming or recording to change output size, fps, encoder, or keyframe interval.".into());
    }
    let size_changed = patch.get("output_size").is_some();
    let fps_changed = patch.get("output_fps").is_some();
    if let Some(size) = patch.get("output_size").and_then(Value::as_str) {
        studio.output_size = crate::encode::normalize_output_size(size).into();
    }
    if let Some(fps) = patch.get("output_fps").and_then(Value::as_u64) {
        studio.output_fps = crate::encode::normalize_output_fps(fps as u32);
    }
    if let Some(kbps) = patch
        .get("video_kbps")
        .or_else(|| patch.get("kbps"))
        .and_then(Value::as_u64)
    {
        studio.video_kbps = crate::dynamic_bitrate::clamp_target(kbps as u32);
        if !studio.live {
            studio.active_video_kbps = studio.video_kbps;
        }
    } else if size_changed || fps_changed {
        studio.video_kbps = crate::dynamic_bitrate::clamp_target(crate::encode::default_video_kbps(
            &studio.output_size,
            studio.output_fps,
        ));
        if !studio.live {
            studio.active_video_kbps = studio.video_kbps;
        }
    }
    if let Some(enabled) = patch.get("dynamic_bitrate").and_then(Value::as_bool) {
        studio.dynamic_bitrate = enabled;
        studio.dynamic_bitrate_state = if enabled { "holding" } else { "off" }.into();
    }
    if let Some(sec) = patch.get("keyframe_sec").and_then(Value::as_u64) {
        studio.keyframe_sec = (sec as u32).clamp(1, 10);
    }
    if let Some(encoder) = patch.get("encoder").and_then(Value::as_str) {
        studio.encoder = match encoder {
            "h264_nvenc" | "h264_vaapi" | "libx264" | "auto" => encoder.into(),
            _ => "auto".into(),
        };
        studio.software_encode = studio.encoder == "libx264";
        studio.software_encode_explicit = true;
    }
    if let Some(format) = patch.get("recording_format").and_then(Value::as_str) {
        studio.recording_format = if format == "mp4" {
            "mp4".into()
        } else {
            "mkv".into()
        };
    }
    Ok(settings_json(studio))
}

fn find_scene(studio: &Studio, scene: &str) -> Result<usize, String> {
    if let Ok(index) = scene.parse::<usize>() {
        if index < studio.scenes.len() {
            return Ok(index);
        }
    }
    studio
        .scenes
        .iter()
        .position(|row| row.name.eq_ignore_ascii_case(scene) || row.id == scene)
        .ok_or_else(|| format!("No scene named {scene}."))
}

fn find_source_mut<'a>(
    studio: &'a mut Studio,
    source: &str,
) -> Result<&'a mut crate::model::Source, String> {
    let scene = studio.preview_mut();
    scene
        .sources
        .iter_mut()
        .find(|src| src.id == source || src.name.eq_ignore_ascii_case(source))
        .ok_or_else(|| format!("No source named {source}."))
}

fn find_strip_mut<'a>(
    studio: &'a mut Studio,
    strip: &str,
) -> Result<&'a mut crate::model::MixerStrip, String> {
    studio
        .mixer
        .iter_mut()
        .find(|row| row.id == strip || row.label.eq_ignore_ascii_case(strip))
        .ok_or_else(|| format!("No mixer strip named {strip}."))
}

fn scene_json(studio: &Studio, index: usize) -> Value {
    json!({
        "index": index,
        "name": studio.scenes[index].name,
        "preview_scene": studio.preview_scene,
        "program_scene": studio.program_scene,
    })
}

fn required_string(args: &Value, keys: &[&str]) -> Result<String, String> {
    for key in keys {
        if let Some(value) = args.get(*key) {
            if let Some(text) = value.as_str() {
                if !text.trim().is_empty() {
                    return Ok(text.trim().to_string());
                }
            }
            if let Some(index) = value.as_u64() {
                return Ok(index.to_string());
            }
            if let Some(index) = value.as_i64() {
                return Ok(index.to_string());
            }
        }
    }
    Err(format!("Missing {}.", keys[0]))
}

fn optional_string(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(|text| text.to_string())
}

fn required_u32(args: &Value, keys: &[&str]) -> Result<u32, String> {
    for key in keys {
        if let Some(value) = args.get(*key).and_then(Value::as_u64) {
            return Ok(value as u32);
        }
        if let Some(value) = args.get(*key).and_then(Value::as_i64) {
            if value >= 0 {
                return Ok(value as u32);
            }
        }
    }
    Err(format!("Missing {}.", keys[0]))
}

fn required_bool(args: &Value, key: &str) -> Result<bool, String> {
    args.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("Missing {key}."))
}

fn required_f32(args: &Value, key: &str) -> Result<f32, String> {
    args.get(key)
        .and_then(Value::as_f64)
        .map(|value| value as f32)
        .ok_or_else(|| format!("Missing {key}."))
}

fn authorized(header: Option<&str>, query_token: Option<&str>, token: &str) -> bool {
    if let Some(header) = header {
        if let Some(got) = header
            .strip_prefix("Bearer ")
            .or_else(|| header.strip_prefix("bearer "))
        {
            if token_eq(got.trim(), token) {
                return true;
            }
        }
    }
    query_token
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some_and(|got| token_eq(got, token))
}

fn now_stamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn token_eq(left: &str, right: &str) -> bool {
    let left = Sha256::digest(left.as_bytes());
    let right = Sha256::digest(right.as_bytes());
    let mut diff = 0u8;
    for i in 0..left.len() {
        diff |= left[i] ^ right[i];
    }
    diff == 0
}

fn origin_allowed(origin: Option<&str>, host: Option<&str>) -> bool {
    let Some(origin) = origin.map(str::trim).filter(|value| !value.is_empty()) else {
        return true;
    };
    if origin.eq_ignore_ascii_case("null") {
        return true;
    }
    let Ok(url) = url::Url::parse(origin) else {
        return false;
    };
    if matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1")) {
        return true;
    }
    let Some(host) = host.map(str::trim).filter(|value| !value.is_empty()) else {
        return false;
    };
    let host_name = host.split(':').next().unwrap_or(host);
    if matches!(host_name, "127.0.0.1" | "localhost" | "::1") {
        return false;
    }
    url.host_str()
        .is_some_and(|origin_host| origin_host.eq_ignore_ascii_case(host_name))
        || host_name.ends_with(".trycloudflare.com")
}

struct HttpRequest {
    method: String,
    path: String,
    query_token: Option<String>,
    authorization: Option<String>,
    origin: Option<String>,
    host: Option<String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> std::io::Result<HttpRequest> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    loop {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > 16 * 1024 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "headers too large",
            ));
        }
    }
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "no headers"))?;
    let header_text = String::from_utf8_lossy(&buf[..split]).into_owned();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let raw_path = parts.next().unwrap_or("");
    let (path, query) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    let path = path.to_string();
    let query_token = query_token(query);
    let mut authorization = None;
    let mut origin = None;
    let mut host = None;
    let mut length = 0usize;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "authorization" => authorization = Some(value.to_string()),
            "origin" => origin = Some(value.to_string()),
            "host" => host = Some(value.to_string()),
            "content-length" => length = value.parse().unwrap_or(0),
            _ => {}
        }
    }
    if length > MAX_BODY {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "body too large",
        ));
    }
    let mut body = buf[split + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(length);
    Ok(HttpRequest {
        method,
        path,
        query_token,
        authorization,
        origin,
        host,
        body,
    })
}

fn query_token(query: &str) -> Option<String> {
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if key.eq_ignore_ascii_case("token") {
            let token = value.trim().to_string();
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    None
}

fn write_json(stream: &mut TcpStream, status: u16, body: &Value) -> std::io::Result<()> {
    write_cors_json(stream, status, body, None)
}

fn write_cors_json(
    stream: &mut TcpStream,
    status: u16,
    body: &Value,
    origin: Option<&str>,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    write_cors(stream, status, "OK", "application/json", &bytes, origin)
}

fn write_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    write_cors(stream, status, reason, content_type, body, None)
}

fn write_cors(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    origin: Option<&str>,
) -> std::io::Result<()> {
    let allow_origin = origin
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("*");
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: {allow_origin}\r\nAccess-Control-Allow-Headers: Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Expose-Headers: Mcp-Session-Id\r\nVary: Origin\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn bot_status_json(studio: &Studio) -> Value {
    let muted = studio
        .mixer
        .iter()
        .find(|strip| strip.id == "bot" || strip.kind_name() == "bot")
        .map(|strip| strip.muted)
        .unwrap_or(false);
    json!({
        "awake": studio.bot_awake,
        "muted": muted,
        "line": studio.bot_line,
        "strip": "bot",
    })
}

fn sync_cohost_text(studio: &mut Studio) {
    let line = studio.bot_line.clone();
    for scene in &mut studio.scenes {
        for source in &mut scene.sources {
            if source.kind == crate::model::SourceKind::Cohost {
                source.text = if line.trim().is_empty() {
                    "Co-host".into()
                } else {
                    line.clone()
                };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SourceKind;
    use std::io::{BufRead, BufReader};

    fn start_host(tier: Tier) -> (Arc<MemoryHost>, Server, String) {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Test);
        let host = Arc::new(MemoryHost::new(studio));
        let token = generate_token();
        let server = Server::start(host.clone(), token.clone(), 0, tier).unwrap();
        (host, server, token)
    }

    fn post(port: u16, token: Option<&str>, origin: Option<&str>, body: &str) -> (u16, String) {
        post_to(port, "/mcp", token, origin, body)
    }

    fn post_to(
        port: u16,
        path: &str,
        token: Option<&str>,
        origin: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        post_with_host(port, path, token, origin, None, body)
    }

    fn post_with_host(
        port: u16,
        path: &str,
        token: Option<&str>,
        origin: Option<&str>,
        host: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        request_to_host(port, "POST", path, token, origin, body, host)
    }

    fn request_to(
        port: u16,
        method: &str,
        path: &str,
        token: Option<&str>,
        origin: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        request_to_host(port, method, path, token, origin, body, None)
    }

    fn request_to_host(
        port: u16,
        method: &str,
        path: &str,
        token: Option<&str>,
        origin: Option<&str>,
        body: &str,
        host: Option<&str>,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let host_header = host
            .map(|value| value.to_string())
            .unwrap_or_else(|| format!("127.0.0.1:{port}"));
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        );
        if let Some(token) = token {
            request.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        if let Some(origin) = origin {
            request.push_str(&format!("Origin: {origin}\r\n"));
        }
        request.push_str("\r\n");
        request.push_str(body);
        stream.write_all(request.as_bytes()).unwrap();
        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).unwrap();
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" || line.is_empty() {
                break;
            }
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        let mut body = vec![0u8; length];
        if length > 0 {
            reader.read_exact(&mut body).unwrap();
        }
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    fn rpc(port: u16, token: &str, method: &str, params: Value) -> Value {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let (status, text) = post(port, Some(token), None, &body.to_string());
        assert_eq!(status, 200, "{text}");
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn missing_and_wrong_tokens_are_unauthorized() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let (missing, _) = post(server.port(), None, None, body);
        let (wrong, _) = post(server.port(), Some("not-the-token"), None, body);
        let (ok, _) = post(server.port(), Some(&token), None, body);
        assert_eq!(missing, 401);
        assert_eq!(wrong, 401);
        assert_eq!(ok, 200);
        server.stop();
    }

    #[test]
    fn query_token_authorizes_mcp_requests() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let path = format!("/mcp?token={token}");
        let (ok, _) = post_to(server.port(), &path, None, None, body);
        let (wrong, _) = post_to(server.port(), "/mcp?token=not-the-token", None, None, body);
        let (missing, _) = post_to(server.port(), "/mcp?token=", None, None, body);
        assert_eq!(ok, 200);
        assert_eq!(wrong, 401);
        assert_eq!(missing, 401);
        let (foreign, _) = post_to(
            server.port(),
            &path,
            None,
            Some("https://evil.example"),
            body,
        );
        assert_eq!(foreign, 403);
        server.stop();
    }

    #[test]
    fn foreign_origin_is_forbidden() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let (status, _) = post(
            server.port(),
            Some(&token),
            Some("https://evil.example"),
            body,
        );
        assert_eq!(status, 403);
        let (local, _) = post(
            server.port(),
            Some(&token),
            Some("http://127.0.0.1:47832"),
            body,
        );
        assert_eq!(local, 200);
        server.stop();
    }

    #[test]
    fn cloud_tunnel_origin_and_get_probe_are_reachable() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let (cloud, _) = post_with_host(
            server.port(),
            "/mcp",
            Some(&token),
            Some("https://abc-def.trycloudflare.com"),
            Some("abc-def.trycloudflare.com"),
            body,
        );
        assert_eq!(cloud, 200);
        let (connector, _) = post_with_host(
            server.port(),
            "/mcp",
            Some(&token),
            Some("https://cursor.com"),
            Some("abc-def.trycloudflare.com"),
            body,
        );
        assert_eq!(connector, 200);
        let (local_foreign, _) = post_with_host(
            server.port(),
            "/mcp",
            Some(&token),
            Some("https://evil.example"),
            Some("127.0.0.1"),
            body,
        );
        assert_eq!(local_foreign, 403);
        let (get_status, get_body) = request_to(
            server.port(),
            "GET",
            &format!("/mcp?token={token}"),
            None,
            None,
            "",
        );
        assert_eq!(get_status, 200);
        assert!(get_body.contains("Off-Brand Studio"));
        let (options, _) = request_to(
            server.port(),
            "OPTIONS",
            "/mcp",
            None,
            Some("https://cursor.com"),
            "",
        );
        assert_eq!(options, 204);
        server.stop();
    }

    #[test]
    fn bot_wake_and_playback_tools_work_on_live_tier() {
        let (host, server, token) = start_host(Tier::Live);
        let asleep = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "speak_bot", "arguments": { "text": "hello" } }),
        );
        assert_eq!(asleep["result"]["isError"], true);
        let woke = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "set_bot_awake", "arguments": { "awake": true } }),
        );
        assert_eq!(woke["result"]["isError"], false);
        assert!(host.studio().bot_awake);
        let line = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "set_bot_line", "arguments": { "text": "On air" } }),
        );
        assert_eq!(line["result"]["isError"], false);
        assert_eq!(host.studio().bot_line, "On air");
        let status = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_bot_status", "arguments": {} }),
        );
        let text = status["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("\"awake\":true"));
        server.stop();
    }

    #[test]
    fn initialize_reports_off_brand_studio() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let reply = rpc(
            server.port(),
            &token,
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "0" }
            }),
        );
        assert_eq!(reply["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(reply["result"]["serverInfo"]["version"], VERSION);
        let (status, _) = post(
            server.port(),
            Some(&token),
            None,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        );
        assert_eq!(status, 202);
        server.stop();
    }

    #[test]
    fn tools_list_includes_read_and_control_tools() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let reply = rpc(server.port(), &token, "tools/list", json!({}));
        let names: Vec<&str> = reply["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        for name in [
            "get_studio_status",
            "list_scenes",
            "list_sources",
            "get_mixer",
            "get_stream_info",
            "list_custom_docks",
            "get_settings",
            "get_voice_commands",
            "poll_voice_events",
            "switch_scene",
            "rename_scene",
            "set_bitrate",
            "set_dynamic_bitrate",
            "update_settings",
            "start_streaming",
        ] {
            assert!(names.contains(&name), "missing {name}");
        }
        server.stop();
    }

    #[test]
    fn permission_tiers_block_tools_above_the_active_tier() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let live = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "switch_scene", "arguments": { "scene": "Camera" } }),
        );
        assert_eq!(live["error"]["code"], -32001);
        assert!(live["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Live control"));
        server.set_tier(Tier::Live);
        let full = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "start_streaming", "arguments": {} }),
        );
        assert_eq!(full["error"]["code"], -32002);
        assert!(full["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Waiting for approval"));
        server.stop();
    }

    #[test]
    fn tools_call_changes_scene_mixer_and_sources() {
        let (host, server, token) = start_host(Tier::Live);
        let muted = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "set_mixer_mute", "arguments": { "strip": "mic", "muted": true } }),
        );
        assert_eq!(muted["result"]["isError"], false);
        assert!(host
            .snapshot()
            .mixer
            .iter()
            .any(|strip| strip.id == "mic" && strip.muted));
        let hidden = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "set_source_visibility",
                "arguments": { "source": "Test Pattern", "visible": false }
            }),
        );
        assert_eq!(hidden["result"]["isError"], false);
        assert!(!host.snapshot().preview().sources[0].visible);
        let switched = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "switch_scene", "arguments": { "scene": "Camera" } }),
        );
        assert_eq!(switched["result"]["isError"], false);
        assert_eq!(host.snapshot().preview().name, "Camera");
        assert_eq!(host.snapshot().program_scene, 1);
        let dock = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "add_custom_dock",
                "arguments": { "name": "Dash", "url": "https://example.test/dash" }
            }),
        );
        assert_eq!(dock["result"]["isError"], false);
        assert_eq!(host.snapshot().custom_docks.len(), 1);
        server.stop();
    }

    #[test]
    fn rename_scene_updates_list_switch_and_status_immediately() {
        let (host, server, token) = start_host(Tier::Live);
        let renamed = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "rename_scene",
                "arguments": { "scene": "Live", "name": "  Main Stage  " }
            }),
        );
        assert_eq!(renamed["result"]["isError"], false);
        assert_eq!(host.snapshot().scenes[0].name, "Main Stage");
        assert_eq!(host.snapshot().preview_scene, 0);
        assert_eq!(host.snapshot().program_scene, 0);
        let listed = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "list_scenes", "arguments": {} }),
        );
        let text = listed["result"]["content"][0]["text"].as_str().unwrap();
        let scenes: Value = serde_json::from_str(text).unwrap();
        assert_eq!(scenes["scenes"][0]["name"], "Main Stage");
        let status = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_studio_status", "arguments": {} }),
        );
        let status_text = status["result"]["content"][0]["text"].as_str().unwrap();
        let status_json: Value = serde_json::from_str(status_text).unwrap();
        assert_eq!(status_json["preview_scene"], "Main Stage");
        assert_eq!(status_json["program_scene"], "Main Stage");
        let switched = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "switch_scene", "arguments": { "scene": "Main Stage" } }),
        );
        assert_eq!(switched["result"]["isError"], false);
        let empty = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "rename_scene", "arguments": { "scene": "Main Stage", "name": "   " } }),
        );
        assert_eq!(empty["result"]["isError"], true);
        assert_eq!(host.snapshot().scenes[0].name, "Main Stage");
        let duplicate = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "rename_scene", "arguments": { "scene": "Main Stage", "name": "Camera" } }),
        );
        assert_eq!(duplicate["result"]["isError"], true);
        assert_eq!(host.snapshot().scenes[0].name, "Main Stage");
        server.stop();
    }

    #[test]
    fn get_settings_masks_secrets_and_bitrate_tools_respect_tiers() {
        let (host, server, token) = start_host(Tier::ReadOnly);
        host.edit(|studio| {
            studio.destinations[0].key_hint = "super-secret-stream-key".into();
            studio.video_kbps = 2500;
        });
        let settings = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_settings", "arguments": {} }),
        );
        assert_eq!(settings["result"]["isError"], false);
        let text = settings["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!text.contains("super-secret-stream-key"), "{text}");
        assert!(!text.to_ascii_lowercase().contains("mcp-token"));
        let parsed: Value = serde_json::from_str(text).unwrap();
        assert_eq!(parsed["video_kbps"], 2500);
        assert_eq!(parsed["destinations"][0]["key_configured"], true);
        assert!(parsed["destinations"][0].get("key").is_none());
        assert!(parsed.get("mcp_token").is_none());
        let blocked = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "set_bitrate", "arguments": { "kbps": 1800 } }),
        );
        assert_eq!(blocked["error"]["code"], -32001);
        server.set_tier(Tier::Live);
        let bitrate = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "set_bitrate", "arguments": { "kbps": 1800 } }),
        );
        assert_eq!(bitrate["result"]["isError"], false);
        assert_eq!(host.snapshot().video_kbps, 1800);
        let dynamic = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "set_dynamic_bitrate", "arguments": { "enabled": true } }),
        );
        assert_eq!(dynamic["result"]["isError"], false);
        assert!(host.snapshot().dynamic_bitrate);
        let secret = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "update_settings",
                "arguments": { "stream_key": "should-not-land", "video_kbps": 2000 }
            }),
        );
        assert_eq!(secret["result"]["isError"], true);
        assert_eq!(host.snapshot().video_kbps, 1800);
        let updated = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "update_settings",
                "arguments": { "video_kbps": 2200, "dynamic_bitrate": false }
            }),
        );
        assert_eq!(updated["result"]["isError"], false);
        assert_eq!(host.snapshot().video_kbps, 2200);
        assert!(!host.snapshot().dynamic_bitrate);
        let status = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_studio_status", "arguments": {} }),
        );
        let status_text = status["result"]["content"][0]["text"].as_str().unwrap();
        let status_json: Value = serde_json::from_str(status_text).unwrap();
        assert_eq!(status_json["video_kbps"], 2200);
        assert_eq!(status_json["dynamic_bitrate"], false);
        let sized = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "update_settings",
                "arguments": { "output_size": "1440p", "output_fps": 60 }
            }),
        );
        assert_eq!(sized["result"]["isError"], false);
        assert_eq!(host.snapshot().output_size, "1440p");
        assert_eq!(host.snapshot().output_fps, 60);
        assert_eq!(host.snapshot().video_kbps, 16000);
        let alias = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({
                "name": "update_settings",
                "arguments": { "output_size": "2k", "output_fps": 30, "video_kbps": 11000 }
            }),
        );
        assert_eq!(alias["result"]["isError"], false);
        assert_eq!(host.snapshot().output_size, "1440p");
        assert_eq!(host.snapshot().output_fps, 30);
        assert_eq!(host.snapshot().video_kbps, 11000);
        server.stop();
    }

    #[test]
    fn voice_status_and_events_are_readable_without_tokens() {
        let (host, server, token) = start_host(Tier::ReadOnly);
        host.edit(|studio| {
            studio.voice_enabled = true;
            studio.voice_status = "listening".into();
            studio.voice_wake_phrase = "hey studio".into();
            studio.voice_last_transcript = "hey bot do a postgame interview with the wall".into();
            studio.voice_last_command = "custom".into();
            crate::voice::push_event(
                &mut studio.voice_events,
                &mut studio.voice_event_seq,
                "custom",
                "do a postgame interview with the wall",
                "custom",
            );
        });
        let status = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_studio_status", "arguments": {} }),
        );
        let status_text = status["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!status_text.to_ascii_lowercase().contains("mcp-token"));
        assert!(!status_text.contains(&token));
        let status_json: Value = serde_json::from_str(status_text).unwrap();
        assert_eq!(status_json["voice"]["enabled"], true);
        assert_eq!(status_json["voice"]["status"], "listening");
        let settings = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_settings", "arguments": {} }),
        );
        let settings_text = settings["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!settings_text.contains(&token));
        let settings_json: Value = serde_json::from_str(settings_text).unwrap();
        assert_eq!(settings_json["voice_wake_phrase"], "hey studio");
        let events = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "poll_voice_events", "arguments": { "after": 0 } }),
        );
        let events_text = events["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!events_text.contains(&token));
        let events_json: Value = serde_json::from_str(events_text).unwrap();
        assert_eq!(events_json["events"][0]["kind"], "custom");
        assert_eq!(
            events_json["events"][0]["text"],
            "do a postgame interview with the wall"
        );
        let listed = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "get_voice_commands", "arguments": {} }),
        );
        assert_eq!(listed["result"]["isError"], false);
        server.stop();
    }

    #[test]
    fn studio_mode_keeps_the_program_scene_when_mcp_switches_preview() {
        let mut studio = Studio::default();
        studio.studio_mode = true;
        studio.program_scene = 0;
        studio.preview_scene = 0;
        apply_command(
            &mut studio,
            Command::SwitchScene {
                scene: "Camera".into(),
            },
        )
        .unwrap();
        assert_eq!(studio.preview_scene, 1);
        assert_eq!(studio.program_scene, 0);
    }

    #[test]
    fn server_shutdown_releases_the_port_quickly() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let port = server.port();
        let started = Instant::now();
        server.stop();
        assert!(started.elapsed() < Duration::from_millis(500));
        let again = TcpListener::bind(("127.0.0.1", port));
        assert!(again.is_ok(), "port {port} stayed bound after shutdown");
        drop(again);
        let _ = token;
    }

    #[test]
    fn generated_token_is_32_bytes_of_hex() {
        let token = generate_token();
        assert_eq!(token.len(), 64);
        assert!(token.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert_ne!(token, generate_token());
    }

    #[test]
    fn live_control_asks_for_approval_before_full_tools() {
        let (host, server, token) = start_host(Tier::Live);
        let _ = rpc(
            server.port(),
            &token,
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "Desk Bot", "version": "0" }
            }),
        );
        let blocked = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "start_streaming", "arguments": {} }),
        );
        assert_eq!(blocked["error"]["code"], -32002);
        let pending = server.access().pending().expect("approval");
        assert_eq!(pending.agent, "Desk Bot");
        assert_eq!(pending.action, "Start streaming");
        assert!(!host.snapshot().live);
        server.access().allow_once();
        let allowed = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "start_streaming", "arguments": {} }),
        );
        assert_eq!(allowed["result"]["isError"], false);
        assert!(host.snapshot().live);
        let again = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "stop_streaming", "arguments": {} }),
        );
        assert_eq!(again["error"]["code"], -32002);
        server.access().allow_session();
        let session = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "stop_streaming", "arguments": {} }),
        );
        assert_eq!(session["result"]["isError"], false);
        assert!(!host.snapshot().live);
        server.access().clear_session();
        let denied_setup = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "start_recording", "arguments": {} }),
        );
        assert_eq!(denied_setup["error"]["code"], -32002);
        server.access().deny();
        assert!(server.access().pending().is_none());
        let still = rpc(
            server.port(),
            &token,
            "tools/call",
            json!({ "name": "start_recording", "arguments": {} }),
        );
        assert_eq!(still["error"]["code"], -32002);
        assert!(!host.snapshot().recording);
        server.stop();
    }

    #[test]
    fn busy_default_port_falls_back_to_localhost() {
        let held = TcpListener::bind(("127.0.0.1", DEFAULT_PORT)).ok();
        let host = Arc::new(MemoryHost::new(Studio::default()));
        let token = generate_token();
        let access = Arc::new(Access::new(Tier::Live));
        let server =
            Server::start_fallback(host, token, DEFAULT_PORT, access).expect("fallback listen");
        if held.is_some() {
            assert_ne!(server.port(), DEFAULT_PORT);
        }
        let addr = format!("127.0.0.1:{}", server.port());
        assert!(TcpStream::connect(&addr).is_ok());
        server.stop();
        drop(held);
    }

    #[test]
    fn launch_writes_endpoint_and_shutdown_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let host = Arc::new(MemoryHost::new(Studio::default()));
        let access = Arc::new(Access::new(Tier::Live));
        let server = launch_local(dir.path(), host, 0, access).unwrap();
        let endpoint = persist::mcp_endpoint_path(dir.path());
        let raw = std::fs::read_to_string(&endpoint).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["version"], VERSION);
        assert_eq!(value["port"], server.port());
        assert_eq!(value["default_tier"], "live");
        assert_eq!(value["pid"], std::process::id());
        let token = persist::load_or_create_mcp_token(dir.path()).unwrap();
        assert!(!raw.contains(&token));
        assert!(persist::mcp_token_path(dir.path()).exists());
        let port = server.port();
        let started = Instant::now();
        server.stop();
        persist::remove_mcp_endpoint(dir.path());
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(!endpoint.exists());
        assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());
    }

    #[test]
    fn initialize_detects_client_info_name_and_falls_back() {
        let (_host, server, token) = start_host(Tier::Live);
        let named = rpc(
            server.port(),
            &token,
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "Desk Bot", "version": "1" }
            }),
        );
        assert_eq!(named["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(server.access().connected_name(), "Desk Bot");
        assert!(!server.access().last_seen().is_empty());
        let fallback = rpc(
            server.port(),
            &token,
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {}
            }),
        );
        assert_eq!(fallback["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(server.access().connected_name(), "Connected Bot");
        server.stop();
    }

    #[test]
    fn token_rotation_invalidates_the_previous_token() {
        let (_host, server, token) = start_host(Tier::ReadOnly);
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let (before, _) = post(server.port(), Some(&token), None, body);
        assert_eq!(before, 200);
        let rotated = generate_token();
        server.set_token(rotated.clone());
        let (old_header, _) = post(server.port(), Some(&token), None, body);
        let (old_query, _) = post_to(
            server.port(),
            &format!("/mcp?token={token}"),
            None,
            None,
            body,
        );
        let (new_header, _) = post(server.port(), Some(&rotated), None, body);
        let (new_query, _) = post_to(
            server.port(),
            &format!("/mcp?token={rotated}"),
            None,
            None,
            body,
        );
        assert_eq!(old_header, 401);
        assert_eq!(old_query, 401);
        assert_eq!(new_header, 200);
        assert_eq!(new_query, 200);
        server.access().mark_connected("Desk Bot");
        server.access().clear_connected();
        assert!(server.access().connected_name().is_empty());
        server.stop();
    }
}
