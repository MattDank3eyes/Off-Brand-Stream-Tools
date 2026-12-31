use serde::{Deserialize, Serialize};

use crate::sinks::SINKS;
use crate::CANVAS_H;
use crate::CANVAS_W;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceKind {
    Screen,
    Window,
    Game,
    Camera,
    Capture,
    Image,
    Text,
    Color,
    Browser,
    Media,
    Cohost,
    Test,
}

impl SourceKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Screen => "Screen Capture",
            Self::Window => "Window Capture",
            Self::Game => "Game Capture",
            Self::Camera => "Camera",
            Self::Capture => "Capture Card",
            Self::Image => "Image",
            Self::Text => "Text",
            Self::Color => "Color",
            Self::Browser => "Browser / Widget",
            Self::Media => "Media",
            Self::Cohost => "Co-host",
            Self::Test => "Test Pattern",
        }
    }

    pub fn add_menu() -> &'static [SourceKind] {
        &[
            Self::Screen,
            Self::Window,
            Self::Game,
            Self::Camera,
            Self::Capture,
            Self::Image,
            Self::Text,
            Self::Color,
            Self::Browser,
            Self::Media,
            Self::Cohost,
        ]
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ColorGrade {
    pub brightness: f32,
    pub contrast: f32,
    pub saturation: f32,
}

impl Default for ColorGrade {
    fn default() -> Self {
        Self {
            brightness: 0.0,
            contrast: 1.0,
            saturation: 1.0,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Source {
    pub id: String,
    pub name: String,
    pub kind: SourceKind,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub visible: bool,
    pub locked: bool,
    pub opacity: f32,
    pub crop_l: f32,
    pub crop_t: f32,
    pub crop_r: f32,
    pub crop_b: f32,
    pub text: String,
    pub fill: [u8; 3],
    pub url: String,
    #[serde(default)]
    pub looping: bool,
    pub chroma: bool,
    pub chroma_rgb: [u8; 3],
    pub cutout: bool,
    #[serde(default = "default_edge_tightness")]
    pub edge_tightness: f32,
    #[serde(default = "default_cutout_smoothing")]
    pub smoothing: f32,
    pub color: ColorGrade,
    pub device: String,
}

fn default_edge_tightness() -> f32 {
    0.68
}

fn default_cutout_smoothing() -> f32 {
    0.52
}

impl Source {
    pub fn new(kind: SourceKind, name: impl Into<String>) -> Self {
        let full = matches!(
            kind,
            SourceKind::Screen
                | SourceKind::Window
                | SourceKind::Game
                | SourceKind::Capture
                | SourceKind::Test
        );
        Self {
            id: new_id(),
            name: name.into(),
            kind,
            x: if full { 0.0 } else { 80.0 },
            y: if full { 0.0 } else { 80.0 },
            w: if full { CANVAS_W as f32 } else { 480.0 },
            h: if full { CANVAS_H as f32 } else { 270.0 },
            visible: true,
            locked: false,
            opacity: 1.0,
            crop_l: 0.0,
            crop_t: 0.0,
            crop_r: 0.0,
            crop_b: 0.0,
            text: if kind == SourceKind::Text {
                "Off-Brand".into()
            } else if kind == SourceKind::Cohost {
                "Co-host".into()
            } else {
                String::new()
            },
            fill: match kind {
                SourceKind::Color => [0x20, 0x20, 0x21],
                SourceKind::Camera => [0x13, 0x13, 0x14],
                SourceKind::Cohost => [0x13, 0x13, 0x14],
                _ => [0x07, 0x07, 0x08],
            },
            url: String::new(),
            looping: kind == SourceKind::Media,
            chroma: false,
            chroma_rgb: [0, 255, 0],
            cutout: false,
            edge_tightness: default_edge_tightness(),
            smoothing: default_cutout_smoothing(),
            color: ColorGrade::default(),
            device: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Scene {
    pub id: String,
    pub name: String,
    pub sources: Vec<Source>,
    #[serde(default)]
    pub transition: String,
}

impl Scene {
    pub fn empty(name: impl Into<String>) -> Self {
        Self {
            id: new_id(),
            name: name.into(),
            sources: Vec::new(),
            transition: String::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenameSceneError {
    Missing,
    Empty,
    Duplicate,
}

impl RenameSceneError {
    pub fn message(self) -> &'static str {
        match self {
            Self::Missing => "That scene is gone.",
            Self::Empty => "A scene needs a name.",
            Self::Duplicate => "That scene name is already used.",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MixerStrip {
    pub id: String,
    pub label: String,
    pub volume: f32,
    pub muted: bool,
    pub offset_ms: i32,
    pub monitor: bool,
    pub mono: bool,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub device: String,
    #[serde(default)]
    pub app_name: String,
}

impl MixerStrip {
    pub fn new(id: &str, label: &str) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            volume: 0.8,
            muted: false,
            offset_ms: 0,
            monitor: false,
            mono: false,
            kind: id.into(),
            device: String::new(),
            app_name: String::new(),
        }
    }

    pub fn kind_name(&self) -> &str {
        if self.kind.is_empty() {
            self.id.as_str()
        } else {
            self.kind.as_str()
        }
    }

    pub fn captures_audio(&self) -> bool {
        matches!(self.kind_name(), "mic" | "desktop" | "card" | "app" | "window")
    }

    pub fn plays_audio(&self) -> bool {
        matches!(self.kind_name(), "alert" | "bot")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MicFilters {
    pub rnnoise: bool,
    pub gate: bool,
    pub compressor: bool,
    pub monitor: String,
}

impl Default for MicFilters {
    fn default() -> Self {
        Self {
            rnnoise: false,
            gate: false,
            compressor: false,
            monitor: "off".into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Destination {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    pub custom: bool,
    pub server: String,
    #[serde(skip)]
    pub key_hint: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WidgetSwitch {
    pub id: String,
    pub label: String,
    pub on: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatLine {
    pub platform: String,
    pub user: String,
    pub text: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub badges: Vec<String>,
    #[serde(default)]
    pub ts_ms: i64,
}

#[derive(Clone, Debug, Default)]
pub struct AlertPaint {
    pub theme: String,
    pub animation: String,
    pub visual: String,
    pub size: String,
    pub banner: String,
    pub message: String,
    pub elapsed_ms: u32,
    pub duration_ms: u32,
}

#[derive(Clone, Debug, Default)]
pub struct DashPaint {
    pub hidden: bool,
    pub goal_line: String,
    pub follow_line: String,
    pub media_line: String,
    pub recent: Vec<String>,
    pub tip_pct: f32,
    pub follow_pct: f32,
    pub alert: AlertPaint,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct OverlayPos {
    pub x: f32,
    pub y: f32,
}

impl OverlayPos {
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

pub fn default_alerts_pos() -> OverlayPos {
    OverlayPos::new(280.0, 36.0)
}

pub fn default_chat_pos() -> OverlayPos {
    OverlayPos::new(980.0, 240.0)
}

pub fn default_goal_pos() -> OverlayPos {
    OverlayPos::new(280.0, 640.0)
}

pub fn default_media_pos() -> OverlayPos {
    OverlayPos::new(40.0, 120.0)
}

pub fn default_recent_pos() -> OverlayPos {
    OverlayPos::new(40.0, 40.0)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OverlayPositions {
    #[serde(default = "default_alerts_pos")]
    pub alerts: OverlayPos,
    #[serde(default = "default_chat_pos")]
    pub chat: OverlayPos,
    #[serde(default = "default_goal_pos")]
    pub goal: OverlayPos,
    #[serde(default = "default_media_pos")]
    pub media: OverlayPos,
    #[serde(default = "default_recent_pos")]
    pub recent: OverlayPos,
}

impl Default for OverlayPositions {
    fn default() -> Self {
        Self {
            alerts: default_alerts_pos(),
            chat: default_chat_pos(),
            goal: default_goal_pos(),
            media: default_media_pos(),
            recent: default_recent_pos(),
        }
    }
}

pub fn overlay_box_size(id: &str, recent_rows: usize) -> (f32, f32) {
    match id {
        "alerts" => (720.0, 168.0),
        "chat" => (280.0, 440.0),
        "goal" => (720.0, 60.0),
        "media" => (480.0, 48.0),
        "recent" => (320.0, 28.0 + recent_rows.max(1) as f32 * 22.0),
        _ => (0.0, 0.0),
    }
}

pub fn clamp_overlay_pos(x: f32, y: f32, w: f32, h: f32) -> OverlayPos {
    OverlayPos {
        x: x.clamp(0.0, (CANVAS_W as f32 - w).max(0.0)),
        y: y.clamp(0.0, (CANVAS_H as f32 - h).max(0.0)),
    }
}

impl OverlayPositions {
    pub fn get(&self, id: &str) -> OverlayPos {
        match id {
            "alerts" => self.alerts,
            "chat" => self.chat,
            "goal" => self.goal,
            "media" => self.media,
            "recent" => self.recent,
            _ => OverlayPos::new(0.0, 0.0),
        }
    }

    pub fn set(&mut self, id: &str, pos: OverlayPos) {
        match id {
            "alerts" => self.alerts = pos,
            "chat" => self.chat = pos,
            "goal" => self.goal = pos,
            "media" => self.media = pos,
            "recent" => self.recent = pos,
            _ => {}
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Studio {
    pub scenes: Vec<Scene>,
    pub preview_scene: usize,
    pub program_scene: usize,
    pub studio_mode: bool,
    pub transition: String,
    pub transition_ms: u32,
    #[serde(default = "default_transition_color")]
    pub transition_color: [u8; 3],
    #[serde(default)]
    pub stinger_path: String,
    #[serde(default = "default_stinger_point")]
    pub stinger_point: f32,
    pub mixer: Vec<MixerStrip>,
    pub master_mute: bool,
    pub mic_filters: MicFilters,
    pub destinations: Vec<Destination>,
    pub widgets: Vec<WidgetSwitch>,
    pub title: String,
    pub category: String,
    pub output_size: String,
    pub output_fps: u32,
    pub video_kbps: u32,
    #[serde(default)]
    pub dynamic_bitrate: bool,
    #[serde(skip)]
    pub active_video_kbps: u32,
    #[serde(skip)]
    pub dynamic_bitrate_state: String,
    pub software_encode: bool,
    #[serde(default)]
    pub software_encode_explicit: bool,
    pub recording: bool,
    pub live: bool,
    pub chat_tts: bool,
    pub account_name: String,
    pub wizard_done: bool,
    pub tip_dismissed: bool,
    pub chat: Vec<ChatLine>,
    pub alert_banner: String,
    #[serde(default)]
    pub alert_style: crate::alert_style::AlertStyle,
    #[serde(skip)]
    pub dash_paint: DashPaint,

    #[serde(default)]
    pub overlay_pos: OverlayPositions,

    #[serde(default)]
    pub left_collapsed: bool,

    #[serde(default = "default_clip_seconds")]
    pub clip_seconds: u32,

    #[serde(default = "default_keyframe_sec")]
    pub keyframe_sec: u32,

    #[serde(default = "default_encoder")]
    pub encoder: String,

    #[serde(default)]
    pub recording_dir: String,

    #[serde(default = "default_recording_format")]
    pub recording_format: String,
    #[serde(default = "default_sample_rate")]
    pub sample_rate: u32,

    #[serde(default = "default_audio_channels")]
    pub audio_channels: u32,

    #[serde(default = "default_downscale")]
    pub downscale: String,

    #[serde(default = "default_clip_hotkey")]
    pub clip_hotkey: String,

    #[serde(default)]
    pub keybinds: Vec<crate::keybinds::Keybind>,

    #[serde(default)]
    pub bot_awake: bool,

    #[serde(default)]
    pub bot_line: String,

    #[serde(default)]
    pub cloud_link: bool,

    #[serde(default)]
    pub custom_docks: Vec<crate::custom_docks::CustomDock>,

    #[serde(default)]
    pub chat_filter: crate::chat_filter::ChatFilterState,

    #[serde(default = "default_mcp_enabled")]
    pub mcp_enabled: bool,

    #[serde(default = "default_mcp_port")]
    pub mcp_port: u16,

    #[serde(default = "default_mcp_tier")]
    pub mcp_tier: String,

    #[serde(default)]
    pub mcp_ready: bool,

    #[serde(default)]
    pub voice_enabled: bool,

    #[serde(default)]
    pub voice_device: String,

    #[serde(default = "default_voice_wake")]
    pub voice_wake_phrase: String,

    #[serde(default = "default_true")]
    pub voice_wake_enabled: bool,

    #[serde(default = "default_true")]
    pub voice_hot_phrases: bool,

    #[serde(default)]
    pub voice_allow_stream_commands: bool,

    #[serde(skip)]
    pub voice_status: String,

    #[serde(skip)]
    pub voice_last_command: String,

    #[serde(skip)]
    pub voice_last_transcript: String,

    #[serde(skip)]
    pub voice_events: Vec<crate::voice::VoiceEvent>,

    #[serde(skip)]
    pub voice_event_seq: u64,

    #[serde(default)]
    pub window_audio: bool,
}

fn default_clip_seconds() -> u32 {
    30
}

fn default_keyframe_sec() -> u32 {
    2
}

fn default_encoder() -> String {
    "auto".into()
}

fn default_recording_format() -> String {
    "mkv".into()
}

fn default_sample_rate() -> u32 {
    48000
}

fn default_audio_channels() -> u32 {
    2
}

fn default_downscale() -> String {
    "bilinear".into()
}

fn default_clip_hotkey() -> String {
    "F8".into()
}

fn default_mcp_enabled() -> bool {
    true
}

fn default_mcp_port() -> u16 {
    47832
}

fn default_mcp_tier() -> String {
    "live".into()
}

fn default_voice_wake() -> String {
    crate::voice::DEFAULT_WAKE.into()
}

fn default_true() -> bool {
    true
}

fn default_transition_color() -> [u8; 3] {
    [8, 8, 10]
}

fn default_stinger_point() -> f32 {
    0.5
}

impl Default for Studio {
    fn default() -> Self {
        let live = Scene::empty("Live");
        let camera = Scene::empty("Camera");
        Self {
            scenes: vec![live, camera],
            preview_scene: 0,
            program_scene: 0,
            studio_mode: false,
            transition: "fade".into(),
            transition_ms: 300,
            transition_color: default_transition_color(),
            stinger_path: String::new(),
            stinger_point: default_stinger_point(),
            mixer: vec![
                MixerStrip::new("card", "Capture card"),
                MixerStrip::new("desktop", "Desktop audio"),
                MixerStrip::new("mic", "Microphone"),
                MixerStrip::new("window", "Window audio"),
                MixerStrip::new("alert", "Alert and TTS"),
                MixerStrip::new("bot", "Bot"),
            ],
            master_mute: false,
            mic_filters: MicFilters::default(),
            destinations: SINKS
                .iter()
                .map(|s| Destination {
                    id: s.id.into(),
                    label: s.label.into(),
                    enabled: false,
                    custom: false,
                    server: String::new(),
                    key_hint: String::new(),
                })
                .collect(),
            widgets: vec![
                WidgetSwitch {
                    id: "alerts".into(),
                    label: "Alerts".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "chat".into(),
                    label: "Chat".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "media".into(),
                    label: "Media share".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "goal".into(),
                    label: "Tip goal".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "viewers".into(),
                    label: "Viewer count".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "emotes".into(),
                    label: "Emote wall".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "top".into(),
                    label: "Top tippers".into(),
                    on: false,
                },
                WidgetSwitch {
                    id: "recent".into(),
                    label: "Recent events".into(),
                    on: false,
                },
            ],
            title: String::new(),
            category: String::new(),
            output_size: "720p".into(),
            output_fps: 30,
            video_kbps: 2500,
            dynamic_bitrate: false,
            active_video_kbps: 2500,
            dynamic_bitrate_state: "off".into(),
            software_encode: false,
            software_encode_explicit: false,
            recording: false,
            live: false,
            chat_tts: false,
            account_name: String::new(),
            wizard_done: false,
            tip_dismissed: false,
            chat: Vec::new(),
            alert_banner: String::new(),
            alert_style: crate::alert_style::AlertStyle::default(),
            dash_paint: DashPaint::default(),
            overlay_pos: OverlayPositions::default(),
            left_collapsed: false,
            clip_seconds: 30,
            keyframe_sec: default_keyframe_sec(),
            encoder: default_encoder(),
            recording_dir: String::new(),
            recording_format: default_recording_format(),
            sample_rate: default_sample_rate(),
            audio_channels: default_audio_channels(),
            downscale: default_downscale(),
            clip_hotkey: default_clip_hotkey(),
            keybinds: crate::keybinds::default_keybinds(),
            bot_awake: false,
            bot_line: String::new(),
            cloud_link: false,
            custom_docks: Vec::new(),
            chat_filter: crate::chat_filter::ChatFilterState::default(),
            mcp_enabled: default_mcp_enabled(),
            mcp_port: default_mcp_port(),
            mcp_tier: default_mcp_tier(),
            mcp_ready: true,
            voice_enabled: false,
            voice_device: String::new(),
            voice_wake_phrase: default_voice_wake(),
            voice_wake_enabled: true,
            voice_hot_phrases: true,
            voice_allow_stream_commands: false,
            voice_status: "off".into(),
            voice_last_command: String::new(),
            voice_last_transcript: String::new(),
            voice_events: Vec::new(),
            voice_event_seq: 0,
            window_audio: false,
        }
    }
}

impl Studio {
    pub fn adopt_voice(&mut self) {
        if self.voice_wake_phrase.trim().is_empty() {
            self.voice_wake_phrase = default_voice_wake();
        }
        if self.voice_status.trim().is_empty() {
            self.voice_status = if self.voice_enabled {
                "listening".into()
            } else {
                "off".into()
            };
        }
    }
}

impl Studio {
    pub fn adopt_mcp(&mut self) {
        if self.mcp_ready {
            if self.mcp_tier.trim().is_empty() {
                self.mcp_tier = default_mcp_tier();
            }
            return;
        }
        self.mcp_enabled = true;
        if self.mcp_tier.trim().is_empty() || self.mcp_tier == "read-only" {
            self.mcp_tier = default_mcp_tier();
        }
        self.mcp_ready = true;
    }

    pub fn adopt_cohost(&mut self) {
        self.normalize_mixer();
        if !self
            .mixer
            .iter()
            .any(|strip| strip.kind_name() == "bot" || strip.id == "bot")
        {
            self.mixer.push(MixerStrip::new("bot", "Bot"));
        }
        crate::keybinds::ensure_defaults(&mut self.keybinds);
        if !self.clip_hotkey.trim().is_empty() {
            crate::keybinds::set_key(&mut self.keybinds, "save_clip", &self.clip_hotkey);
        } else if let Some(clip) = crate::keybinds::key_for(&self.keybinds, "save_clip") {
            self.clip_hotkey = clip.to_string();
        }
    }
}

impl Studio {
    pub fn normalize_loaded(&mut self) {
        if self.scenes.is_empty() {
            self.scenes = Studio::default().scenes;
        }
        let last = self.scenes.len() - 1;
        self.preview_scene = self.preview_scene.min(last);
        self.program_scene = self.program_scene.min(last);
        if self.mixer.is_empty() {
            self.mixer = Studio::default().mixer;
        }
        if self.destinations.is_empty() {
            self.destinations = Studio::default().destinations;
        } else {
            for sink in SINKS {
                if self.destinations.iter().any(|dest| dest.id == sink.id) {
                    continue;
                }
                let insert_at = self
                    .destinations
                    .iter()
                    .position(|dest| dest.label.as_str() > sink.label)
                    .unwrap_or(self.destinations.len());
                self.destinations.insert(
                    insert_at,
                    Destination {
                        id: sink.id.into(),
                        label: sink.label.into(),
                        enabled: false,
                        custom: false,
                        server: String::new(),
                        key_hint: String::new(),
                    },
                );
            }
        }
        if self.widgets.is_empty() {
            self.widgets = Studio::default().widgets;
        }
    }

    pub fn preview(&self) -> &Scene {
        &self.scenes[self.preview_scene.min(self.scenes.len().saturating_sub(1))]
    }

    pub fn preview_mut(&mut self) -> &mut Scene {
        let i = self.preview_scene.min(self.scenes.len().saturating_sub(1));
        &mut self.scenes[i]
    }

    pub fn program(&self) -> &Scene {
        let i = if self.studio_mode {
            self.program_scene
        } else {
            self.preview_scene
        };
        &self.scenes[i.min(self.scenes.len().saturating_sub(1))]
    }

    pub fn add_scene(&mut self, name: &str) {
        self.scenes.push(Scene::empty(name));
        self.preview_scene = self.scenes.len() - 1;
    }

    pub fn rename_scene(&mut self, index: usize, name: &str) -> Result<(), RenameSceneError> {
        if index >= self.scenes.len() {
            return Err(RenameSceneError::Missing);
        }
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(RenameSceneError::Empty);
        }
        let taken = self
            .scenes
            .iter()
            .enumerate()
            .any(|(i, scene)| i != index && scene.name.eq_ignore_ascii_case(trimmed));
        if taken {
            return Err(RenameSceneError::Duplicate);
        }
        self.scenes[index].name = trimmed.to_string();
        Ok(())
    }

    pub fn remove_scene(&mut self) {
        if self.scenes.len() <= 1 {
            return;
        }
        let i = self.preview_scene.min(self.scenes.len() - 1);
        self.scenes.remove(i);
        self.preview_scene = self.preview_scene.min(self.scenes.len() - 1);
        self.program_scene = self.program_scene.min(self.scenes.len() - 1);
    }

    pub fn move_scene(&mut self, dir: isize) {
        let i = self.preview_scene;
        let j = i as isize + dir;
        if j < 0 || j as usize >= self.scenes.len() {
            return;
        }
        self.reorder_scene(i, j as usize);
    }

    pub fn reorder_scene(&mut self, from: usize, to: usize) {
        if from >= self.scenes.len() || to >= self.scenes.len() || from == to {
            return;
        }
        let scene = self.scenes.remove(from);
        self.scenes.insert(to, scene);
        self.preview_scene = remap_index(self.preview_scene, from, to);
        self.program_scene = remap_index(self.program_scene, from, to);
    }

    pub fn add_source(&mut self, kind: SourceKind) -> usize {
        let name = kind.label().to_string();
        let source = Source::new(kind, name);
        let scene = self.preview_mut();
        if kind == SourceKind::Screen {
            scene.sources.insert(0, source);
            0
        } else {
            scene.sources.push(source);
            scene.sources.len() - 1
        }
    }

    pub fn move_source(&mut self, index: usize, dir: isize) -> Option<usize> {
        let sources = &mut self.preview_mut().sources;
        if index >= sources.len() {
            return None;
        }
        let next = index as isize + dir;
        if next < 0 || next as usize >= sources.len() {
            return None;
        }
        sources.swap(index, next as usize);
        Some(next as usize)
    }

    pub fn reorder_source(&mut self, from: usize, to: usize) -> Option<usize> {
        let sources = &mut self.preview_mut().sources;
        if from >= sources.len() || to >= sources.len() {
            return None;
        }
        if from == to {
            return Some(from);
        }
        let source = sources.remove(from);
        sources.insert(to, source);
        Some(to)
    }

    pub fn take(&mut self) {
        self.program_scene = self.preview_scene;
    }
}

fn remap_index(index: usize, from: usize, to: usize) -> usize {
    if index == from {
        to
    } else if from < to && index > from && index <= to {
        index - 1
    } else if to < from && index >= to && index < from {
        index + 1
    } else {
        index
    }
}

impl Studio {
    pub fn enabled_destinations(&self) -> Vec<&Destination> {
        self.destinations.iter().filter(|d| d.enabled).collect()
    }

    pub fn rename_custom_destination(&mut self, id: &str, label: &str) -> bool {
        let label = label.trim();
        if label.is_empty() {
            return false;
        }
        let Some(dest) = self
            .destinations
            .iter_mut()
            .find(|dest| dest.id == id && (dest.custom || dest.id.starts_with("custom")))
        else {
            return false;
        };
        dest.label = label.to_string();
        true
    }

    pub fn remove_custom_destination(&mut self, id: &str) -> bool {
        let before = self.destinations.len();
        self.destinations
            .retain(|dest| !(dest.id == id && (dest.custom || dest.id.starts_with("custom"))));
        self.destinations.len() != before
    }

    pub fn move_destination(&mut self, index: usize, dir: isize) -> Option<usize> {
        if index >= self.destinations.len() {
            return None;
        }
        let next = index as isize + dir;
        if next < 0 || next as usize >= self.destinations.len() {
            return None;
        }
        self.destinations.swap(index, next as usize);
        Some(next as usize)
    }

    pub fn add_audio_strip(
        &mut self,
        kind: &str,
        label: &str,
        device: &str,
        app_name: &str,
    ) -> String {
        let id = format!("{kind}-{}", new_id());
        let mut strip = MixerStrip::new(&id, label);
        strip.kind = kind.into();
        strip.device = device.into();
        strip.app_name = if kind == "app" && app_name.trim().is_empty() {
            label.into()
        } else {
            app_name.into()
        };
        self.mixer.push(strip);
        id
    }

    pub fn normalize_mixer(&mut self) {
        for strip in &mut self.mixer {
            if strip.id.starts_with("app-") {
                if strip.kind.is_empty() {
                    strip.kind = "app".into();
                }
                if strip.app_name.is_empty() {
                    strip.app_name = strip.label.clone();
                }
            } else if strip.kind.is_empty() {
                strip.kind = strip.id.clone();
            }
        }
        if !self
            .mixer
            .iter()
            .any(|strip| strip.id == "alert" || strip.kind_name() == "alert")
        {
            self.mixer.push(MixerStrip::new("alert", "Alert and TTS"));
        }
        if !self
            .mixer
            .iter()
            .any(|strip| strip.id == "bot" || strip.kind_name() == "bot")
        {
            self.mixer.push(MixerStrip::new("bot", "Bot"));
        }
        if !self
            .mixer
            .iter()
            .any(|strip| strip.id == "window" || strip.kind_name() == "window")
        {
            let insert = self
                .mixer
                .iter()
                .position(|strip| strip.id == "mic" || strip.kind_name() == "mic")
                .map(|index| index + 1)
                .unwrap_or(self.mixer.len());
            self.mixer
                .insert(insert, MixerStrip::new("window", "Window audio"));
        }
    }

    pub fn remove_audio_strip(&mut self, id: &str) -> bool {
        let before = self.mixer.len();
        self.mixer.retain(|strip| strip.id != id);
        self.mixer.len() != before
    }
}

fn new_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{n:x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_studio_starts_empty_and_destinations_are_alphabetical() {
        let s = Studio::default();
        assert!(s.scenes[0].sources.is_empty());
        let labels: Vec<_> = s.destinations.iter().map(|d| d.label.as_str()).collect();
        assert_eq!(
            labels,
            ["AntiSlave", "Kick", "Rumble", "Rumble Studio", "Twitch", "X", "YouTube"]
        );
        assert!(s.destinations.iter().all(|d| !d.enabled));
    }

    #[test]
    fn moving_a_destination_keeps_ids_and_servers() {
        let mut studio = Studio::default();
        studio.destinations[2].server = "rtmp://rtmp.rumble.com/live".into();
        studio
            .destinations
            .iter_mut()
            .find(|dest| dest.id == "twitch")
            .unwrap()
            .server = "rtmp://live.twitch.tv/app".into();
        let before: Vec<(String, String, String)> = studio
            .destinations
            .iter()
            .map(|dest| (dest.id.clone(), dest.label.clone(), dest.server.clone()))
            .collect();
        assert_eq!(studio.move_destination(2, -1), Some(1));
        assert_eq!(studio.destinations[1].id, "rumble");
        assert_eq!(studio.destinations[1].server, "rtmp://rtmp.rumble.com/live");
        assert_eq!(studio.move_destination(1, 1), Some(2));
        let after: Vec<(String, String, String)> = studio
            .destinations
            .iter()
            .map(|dest| (dest.id.clone(), dest.label.clone(), dest.server.clone()))
            .collect();
        assert_eq!(after, before);
        assert_eq!(studio.move_destination(0, -1), None);
        assert_eq!(
            studio.move_destination(studio.destinations.len() - 1, 1),
            None
        );
    }

    #[test]
    fn adding_and_removing_mixer_strips_keeps_the_rest() {
        let mut studio = Studio::default();
        let start = studio.mixer.len();
        let id = studio.add_audio_strip("app", "Firefox", "", "Firefox");
        assert_eq!(studio.mixer.len(), start + 1);
        let added = studio.mixer.iter().find(|strip| strip.id == id).unwrap();
        assert_eq!(added.kind_name(), "app");
        assert_eq!(added.app_name, "Firefox");
        assert!(studio.remove_audio_strip(&id));
        assert_eq!(studio.mixer.len(), start);
        assert!(studio.remove_audio_strip("mic"));
        assert!(studio.mixer.iter().all(|strip| strip.id != "mic"));
    }

    #[test]
    fn removing_the_last_mixer_strip_leaves_the_rest_indexable() {
        let mut studio = Studio::default();
        let id = studio.add_audio_strip("app", "Firefox", "", "Firefox");
        let last = studio.mixer.len() - 1;
        assert_eq!(studio.mixer[last].id, id);
        assert!(studio.remove_audio_strip(&id));
        assert!(studio.mixer.iter().all(|strip| strip.id != id));
        for index in 0..studio.mixer.len() {
            let _ = studio.mixer[index].kind_name();
        }
    }

    #[test]
    fn adding_an_app_strip_keeps_kind_and_app_name() {
        let mut studio = Studio::default();
        let id = studio.add_audio_strip("app", "@spawn/desktop", "", "@spawn/desktop");
        let added = studio.mixer.iter().find(|strip| strip.id == id).unwrap();
        assert_eq!(added.kind, "app");
        assert_eq!(added.app_name, "@spawn/desktop");
        assert!(!added.kind.is_empty());
        assert!(!added.app_name.is_empty());
    }

    #[test]
    fn window_audio_strip_sits_next_to_the_microphone() {
        let studio = Studio::default();
        let mic = studio
            .mixer
            .iter()
            .position(|strip| strip.kind_name() == "mic")
            .unwrap();
        assert_eq!(studio.mixer[mic + 1].kind_name(), "window");
        assert_eq!(studio.mixer[mic + 1].label, "Window audio");
        let mut legacy = Studio::default();
        legacy.mixer.retain(|strip| strip.kind_name() != "window");
        legacy.normalize_mixer();
        let mic = legacy
            .mixer
            .iter()
            .position(|strip| strip.kind_name() == "mic")
            .unwrap();
        assert_eq!(legacy.mixer[mic + 1].id, "window");
        assert!(!legacy.window_audio);
    }

    #[test]
    fn legacy_app_strips_backfill_kind_and_app_name_from_the_label() {
        let mut studio = Studio::default();
        studio.mixer.push(MixerStrip {
            id: "app-18f379ae9544557f".into(),
            label: "@spawn/desktop".into(),
            volume: 0.8,
            muted: false,
            offset_ms: 0,
            monitor: false,
            mono: false,
            kind: String::new(),
            device: String::new(),
            app_name: String::new(),
        });
        studio.normalize_mixer();
        let added = studio
            .mixer
            .iter()
            .find(|strip| strip.id == "app-18f379ae9544557f")
            .unwrap();
        assert_eq!(added.kind, "app");
        assert_eq!(added.app_name, "@spawn/desktop");
    }

    #[test]
    fn missing_alert_strip_comes_back_for_widget_tts() {
        let mut studio = Studio::default();
        studio.mixer.retain(|strip| strip.kind_name() != "alert");
        studio.normalize_mixer();
        assert!(studio.mixer.iter().any(|strip| strip.kind_name() == "alert" && !strip.muted));
    }

    #[test]
    fn adding_a_source_lands_on_the_open_scene() {
        let mut s = Studio::default();
        s.preview_scene = 1;
        s.add_source(SourceKind::Camera);
        assert_eq!(s.scenes[1].sources.len(), 1);
        assert_eq!(s.scenes[0].sources.len(), 0);
    }

    #[test]
    fn a_screen_source_is_inserted_behind_the_others() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Camera);
        let screen = studio.add_source(SourceKind::Screen);
        assert_eq!(screen, 0);
        assert_eq!(studio.preview().sources[0].kind, SourceKind::Screen);
        assert_eq!(studio.preview().sources[1].kind, SourceKind::Camera);
        let raised = studio.move_source(0, 1).unwrap();
        assert_eq!(raised, 1);
        assert_eq!(studio.preview().sources[1].kind, SourceKind::Screen);
    }

    #[test]
    fn moving_the_live_scene_keeps_program_on_that_scene() {
        let mut studio = Studio::default();
        studio.add_scene("Second");
        studio.preview_scene = 0;
        studio.program_scene = 0;
        let live = studio.scenes[0].id.clone();
        studio.move_scene(1);
        assert_eq!(studio.program_scene, 1);
        assert_eq!(studio.preview_scene, 1);
        assert_eq!(studio.scenes[1].id, live);
    }

    #[test]
    fn moving_another_scene_does_not_change_the_live_program_scene() {
        let mut studio = Studio::default();
        studio.add_scene("Second");
        studio.add_scene("Third");
        studio.program_scene = 0;
        studio.preview_scene = 2;
        let live = studio.scenes[0].id.clone();
        studio.reorder_scene(2, 0);
        assert_eq!(studio.scenes[studio.program_scene].id, live);
        assert_eq!(studio.program_scene, 1);
        assert_eq!(studio.preview_scene, 0);
    }

    #[test]
    fn dragging_a_source_changes_its_paint_order() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Color);
        studio.add_source(SourceKind::Text);
        studio.add_source(SourceKind::Image);
        let landed = studio.reorder_source(0, 2).unwrap();
        assert_eq!(landed, 2);
        assert_eq!(studio.preview().sources[2].kind, SourceKind::Color);
        assert_eq!(studio.preview().sources[0].kind, SourceKind::Text);
    }

    #[test]
    fn renaming_a_scene_keeps_order_sources_and_active_state() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Camera);
        studio.add_scene("Second");
        studio.add_source(SourceKind::Text);
        studio.preview_scene = 0;
        studio.program_scene = 0;
        studio.studio_mode = true;
        studio.scenes[0].transition = "cut".into();
        let live_id = studio.scenes[0].id.clone();
        let camera_id = studio.scenes[1].id.clone();
        let second_id = studio.scenes[2].id.clone();
        let live_sources: Vec<_> = studio.scenes[0]
            .sources
            .iter()
            .map(|source| source.id.clone())
            .collect();
        studio.rename_scene(0, "  Main  ").unwrap();
        assert_eq!(studio.scenes[0].name, "Main");
        assert_eq!(studio.scenes[0].id, live_id);
        assert_eq!(studio.scenes[1].id, camera_id);
        assert_eq!(studio.scenes[2].id, second_id);
        assert_eq!(
            studio
                .scenes
                .iter()
                .map(|scene| scene.name.as_str())
                .collect::<Vec<_>>(),
            ["Main", "Camera", "Second"]
        );
        assert_eq!(
            studio.scenes[0]
                .sources
                .iter()
                .map(|source| source.id.clone())
                .collect::<Vec<_>>(),
            live_sources
        );
        assert_eq!(studio.scenes[0].transition, "cut");
        assert_eq!(studio.preview_scene, 0);
        assert_eq!(studio.program_scene, 0);
        assert_eq!(studio.preview().name, "Main");
        assert_eq!(studio.program().name, "Main");
        assert_eq!(studio.scenes[2].sources.len(), 1);
    }

    #[test]
    fn renaming_the_active_scene_keeps_preview_and_program_on_it() {
        let mut studio = Studio::default();
        studio.preview_scene = 1;
        studio.program_scene = 1;
        studio.rename_scene(1, "Guest").unwrap();
        assert_eq!(studio.preview_scene, 1);
        assert_eq!(studio.program_scene, 1);
        assert_eq!(studio.preview().name, "Guest");
        assert_eq!(studio.program().name, "Guest");
        assert_eq!(studio.scenes[0].name, "Live");
    }

    #[test]
    fn empty_and_duplicate_scene_names_are_rejected_without_changing_state() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Color);
        let before = studio.scenes[0].name.clone();
        let source_id = studio.scenes[0].sources[0].id.clone();
        assert_eq!(studio.rename_scene(0, "   "), Err(RenameSceneError::Empty));
        assert_eq!(studio.scenes[0].name, before);
        assert_eq!(
            studio.rename_scene(0, "camera"),
            Err(RenameSceneError::Duplicate)
        );
        assert_eq!(studio.scenes[0].name, before);
        assert_eq!(studio.scenes[1].name, "Camera");
        assert_eq!(studio.scenes[0].sources[0].id, source_id);
        assert_eq!(studio.preview_scene, 0);
        studio.rename_scene(0, "Live").unwrap();
        assert_eq!(studio.scenes[0].name, "Live");
    }

    #[test]
    fn custom_destinations_rename_and_delete_while_builtins_stay() {
        let mut studio = Studio::default();
        studio.destinations.push(Destination {
            id: "custom-1".into(),
            label: "Custom 1".into(),
            enabled: false,
            custom: true,
            server: "rtmp://example.test/live".into(),
            key_hint: String::new(),
        });
        assert!(studio.rename_custom_destination("custom-1", "Backup RTMP"));
        assert_eq!(
            studio
                .destinations
                .iter()
                .find(|dest| dest.id == "custom-1")
                .unwrap()
                .label,
            "Backup RTMP"
        );
        assert!(!studio.rename_custom_destination("rumble", "Nope"));
        assert!(!studio.remove_custom_destination("kick"));
        assert!(!studio.remove_custom_destination("rumble"));
        assert!(!studio.remove_custom_destination("x"));
        assert!(!studio.remove_custom_destination("antislave"));
        assert!(!studio.remove_custom_destination("twitch"));
        assert!(!studio.remove_custom_destination("youtube"));
        assert!(studio.destinations.iter().any(|dest| dest.id == "rumble" && !dest.custom));
        assert!(studio.remove_custom_destination("custom-1"));
        assert!(!studio.destinations.iter().any(|dest| dest.id == "custom-1"));
    }

    #[test]
    fn overlay_positions_clamp_inside_the_canvas() {
        let goal = clamp_overlay_pos(-40.0, 900.0, 720.0, 60.0);
        assert_eq!(goal, OverlayPos::new(0.0, 660.0));
        let chat = clamp_overlay_pos(2000.0, -10.0, 280.0, 440.0);
        assert_eq!(chat, OverlayPos::new(1000.0, 0.0));
        let inside = clamp_overlay_pos(280.0, 640.0, 720.0, 60.0);
        assert_eq!(inside, OverlayPos::new(280.0, 640.0));
    }

    #[test]
    fn overlay_positions_default_when_studio_json_omits_them() {
        let mut value = serde_json::to_value(Studio::default()).unwrap();
        value.as_object_mut().unwrap().remove("overlay_pos");
        let studio: Studio = serde_json::from_value(value).unwrap();
        assert_eq!(studio.overlay_pos, OverlayPositions::default());
        assert_eq!(studio.overlay_pos.alerts, OverlayPos::new(280.0, 36.0));
        assert_eq!(studio.overlay_pos.chat, OverlayPos::new(980.0, 240.0));
        assert_eq!(studio.overlay_pos.goal, OverlayPos::new(280.0, 640.0));
        assert_eq!(studio.overlay_pos.media, OverlayPos::new(40.0, 120.0));
        assert_eq!(studio.overlay_pos.recent, OverlayPos::new(40.0, 40.0));
    }

    #[test]
    fn an_older_source_without_looping_still_loads() {
        let raw = r#"{
            "id":"a","name":"Image","kind":"image",
            "x":0.0,"y":0.0,"w":100.0,"h":100.0,
            "visible":true,"locked":false,"opacity":1.0,
            "crop_l":0.0,"crop_t":0.0,"crop_r":0.0,"crop_b":0.0,
            "text":"","fill":[1,2,3],"url":"/tmp/pic.png",
            "chroma":false,"chroma_rgb":[0,255,0],"cutout":false,
            "color":{"brightness":0.0,"contrast":1.0,"saturation":1.0},
            "device":""
        }"#;
        let source: Source = serde_json::from_str(raw).unwrap();
        assert_eq!(source.url, "/tmp/pic.png");
        assert!(!source.looping);
        assert!((source.edge_tightness - 0.68).abs() < f32::EPSILON);
        assert!((source.smoothing - 0.52).abs() < f32::EPSILON);
    }
}
