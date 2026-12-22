use serde::{Deserialize, Serialize};

use crate::sinks::SINKS;
use crate::transitions::{LumaKind, TransitionKind};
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
    pub chroma: bool,
    pub chroma_rgb: [u8; 3],
    pub cutout: bool,
    pub color: ColorGrade,
    pub device: String,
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
            } else {
                String::new()
            },
            fill: match kind {
                SourceKind::Color => [0x3a, 0x2a, 0x1c],
                SourceKind::Camera => [0x2a, 0x24, 0x1c],
                _ => [0x1a, 0x16, 0x12],
            },
            url: String::new(),
            chroma: false,
            chroma_rgb: [0, 255, 0],
            cutout: false,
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
}

impl Scene {
    pub fn empty(name: impl Into<String>) -> Self {
        Self {
            id: new_id(),
            name: name.into(),
            sources: Vec::new(),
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
        }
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
    /// Stream key is stored separately and never serialized into the studio file.
    #[serde(skip)]
    pub key_hint: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WidgetSwitch {
    pub id: String,
    pub label: String,
    pub on: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChatLine {
    pub platform: String,
    pub user: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Studio {
    pub scenes: Vec<Scene>,
    pub preview_scene: usize,
    pub program_scene: usize,
    pub studio_mode: bool,
    pub transition: String,
    pub transition_ms: u32,
    #[serde(default = "default_fade_rgb")]
    pub transition_fade_rgb: [u8; 3],
    #[serde(default = "default_softness")]
    pub transition_softness: f32,
    #[serde(default)]
    pub transition_luma: String,
    #[serde(default)]
    pub stinger_path: String,
    #[serde(default = "default_stinger_point")]
    pub stinger_point_ms: u32,
    /// Runtime only. Preview, stream, and recording read this same run.
    #[serde(skip)]
    pub transition_run: Option<TransitionRun>,
    #[serde(skip)]
    pub preview_run: Option<TransitionRun>,
    #[serde(default)]
    pub countdown_label: String,
    #[serde(default)]
    pub countdown_left_ms: u32,
    #[serde(default)]
    pub portrait_guides: bool,
    #[serde(default = "default_true")]
    pub hotkeys: bool,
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
    pub software_encode: bool,
    /// Set when the user turns Software H.264 on or off. An older profile has no
    /// such choice saved, so the studio prefers a hardware encoder when one opens.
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
    /// Scenes and sources share the left dock. Remember whether it is collapsed.
    #[serde(default)]
    pub left_collapsed: bool,
    /// Replay length for Save Clip, in seconds. 15, 30, or 60.
    #[serde(default = "default_clip_seconds")]
    pub clip_seconds: u32,
}

fn default_clip_seconds() -> u32 {
    30
}

fn default_fade_rgb() -> [u8; 3] {
    [8, 8, 10]
}

fn default_softness() -> f32 {
    0.08
}

fn default_stinger_point() -> u32 {
    150
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug)]
pub struct TransitionRun {
    pub from_scene: usize,
    pub to_scene: usize,
    pub kind: TransitionKind,
    pub started_tick: u64,
    pub duration_frames: u32,
    pub preview_only: bool,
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
            transition: "cut".into(),
            transition_ms: 300,
            transition_fade_rgb: default_fade_rgb(),
            transition_softness: default_softness(),
            transition_luma: "linear".into(),
            stinger_path: String::new(),
            stinger_point_ms: default_stinger_point(),
            transition_run: None,
            preview_run: None,
            countdown_label: String::new(),
            countdown_left_ms: 0,
            portrait_guides: false,
            hotkeys: true,
            mixer: vec![
                MixerStrip::new("card", "Capture card"),
                MixerStrip::new("desktop", "Desktop audio"),
                MixerStrip::new("mic", "Microphone"),
                MixerStrip::new("alert", "Alert and TTS"),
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
            left_collapsed: false,
            clip_seconds: 30,
        }
    }
}

impl Studio {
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
        self.scenes.swap(i, j as usize);
        self.preview_scene = j as usize;
    }

    pub fn add_source(&mut self, kind: SourceKind) -> usize {
        let name = kind.label().to_string();
        let source = Source::new(kind, name);
        let scene = self.preview_mut();
        // A display capture is the background. Later sources stay on top of it.
        if kind == SourceKind::Screen {
            scene.sources.insert(0, source);
            0
        } else {
            scene.sources.push(source);
            scene.sources.len() - 1
        }
    }

    /// Positive dir draws the source later, which puts it higher on the canvas.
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

    pub fn take(&mut self) {
        self.begin_program_transition(self.preview_scene);
    }

    pub fn kind(&self) -> TransitionKind {
        TransitionKind::parse(&self.transition)
    }

    pub fn luma_kind(&self) -> LumaKind {
        LumaKind::parse(&self.transition_luma)
    }

    pub fn pick_scene(&mut self, index: usize) {
        if index >= self.scenes.len() {
            return;
        }
        self.preview_scene = index;
        if !self.studio_mode {
            self.begin_program_transition(index);
        }
    }

    pub fn begin_program_transition(&mut self, to_scene: usize) {
        let to_scene = to_scene.min(self.scenes.len().saturating_sub(1));
        let from_scene = if self.studio_mode {
            self.program_scene
        } else {
            self.program_scene
        };
        if from_scene == to_scene && self.transition_run.is_none() {
            self.program_scene = to_scene;
            return;
        }
        let kind = self.kind();
        let fps = if self.output_fps == 60 { 60 } else { 30 };
        if kind == TransitionKind::Cut || self.transition_ms == 0 {
            self.program_scene = to_scene;
            self.preview_scene = to_scene;
            self.transition_run = None;
            return;
        }
        self.transition_run = Some(TransitionRun {
            from_scene,
            to_scene,
            kind,
            started_tick: 0,
            duration_frames: crate::transitions::duration_frames(self.transition_ms, fps),
            preview_only: false,
        });
        if !self.studio_mode {
            self.preview_scene = to_scene;
        }
    }

    pub fn begin_preview_transition(&mut self) {
        let from_scene = self.program_scene;
        let to_scene = if self.preview_scene == from_scene {
            (from_scene + 1) % self.scenes.len().max(1)
        } else {
            self.preview_scene
        };
        let kind = self.kind();
        let fps = if self.output_fps == 60 { 60 } else { 30 };
        self.preview_run = Some(TransitionRun {
            from_scene,
            to_scene,
            kind,
            started_tick: 0,
            duration_frames: crate::transitions::duration_frames(self.transition_ms.max(120), fps),
            preview_only: true,
        });
    }

    pub fn arm_transition_ticks(&mut self, tick: u64) {
        if let Some(run) = self.transition_run.as_mut() {
            if run.started_tick == 0 {
                run.started_tick = tick.max(1);
            }
        }
        if let Some(run) = self.preview_run.as_mut() {
            if run.started_tick == 0 {
                run.started_tick = tick.max(1);
            }
        }
    }

    pub fn finish_finished_transitions(&mut self, tick: u64) {
        if let Some(run) = self.transition_run.clone() {
            if run.started_tick > 0 && tick >= run.started_tick + run.duration_frames as u64 {
                self.program_scene = run.to_scene;
                if !self.studio_mode {
                    self.preview_scene = run.to_scene;
                }
                self.transition_run = None;
            }
        }
        if let Some(run) = self.preview_run.clone() {
            if run.started_tick > 0 && tick >= run.started_tick + run.duration_frames as u64 {
                self.preview_run = None;
            }
        }
    }

    pub fn program_progress(&self, tick: u64) -> Option<(TransitionRun, f32)> {
        let run = self.transition_run.clone()?;
        let start = if run.started_tick == 0 { tick } else { run.started_tick };
        let frame = tick.saturating_sub(start) as u32;
        Some((run.clone(), crate::transitions::progress_at(frame, run.duration_frames)))
    }

    pub fn preview_progress(&self, tick: u64) -> Option<(TransitionRun, f32)> {
        let run = self.preview_run.clone()?;
        let start = if run.started_tick == 0 { tick } else { run.started_tick };
        let frame = tick.saturating_sub(start) as u32;
        Some((run.clone(), crate::transitions::progress_at(frame, run.duration_frames)))
    }

    pub fn start_countdown(&mut self, label: &str, seconds: u32) {
        self.countdown_label = label.into();
        self.countdown_left_ms = seconds.saturating_mul(1000);
    }

    pub fn tick_countdown(&mut self, dt_ms: u32) {
        if self.countdown_left_ms == 0 {
            return;
        }
        self.countdown_left_ms = self.countdown_left_ms.saturating_sub(dt_ms);
        if self.countdown_left_ms == 0 {
            self.countdown_label.clear();
        }
    }

    pub fn enabled_destinations(&self) -> Vec<&Destination> {
        self.destinations.iter().filter(|d| d.enabled).collect()
    }

    pub fn sort_destinations(&mut self) {
        self.destinations
            .sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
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
            ["AntiSlave", "Kick", "Rumble", "Twitch", "X", "YouTube"]
        );
        assert!(s.destinations.iter().all(|d| !d.enabled));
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
    fn fade_does_not_cut_the_program_scene_immediately() {
        let mut studio = Studio::default();
        studio.transition = "fade".into();
        studio.transition_ms = 300;
        studio.pick_scene(1);
        assert_eq!(studio.program_scene, 0);
        assert!(studio.transition_run.is_some());
        studio.transition = "cut".into();
        studio.pick_scene(0);
        assert_eq!(studio.program_scene, 0);
        assert!(studio.transition_run.is_none());
    }
}
