use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use eframe::egui::{self, Color32, Pos2, Rect, Sense, Stroke, Vec2};

use crate::account::{self, AccountStatus};
use crate::audio::{self, Levels};
use crate::bot_audio;
use crate::bot_connect::{self, AgentBook};
use crate::capture;
use crate::chat::ChatHub;
use crate::clips::{self, ReplayTap};
use crate::cloud_tunnel::CloudTunnel;
use crate::custom_docks::{self, CustomDock};
use crate::keybinds;
use crate::mcp_server::{
    self, Access as McpAccess, Command as McpCommand, LiveHost, Server as McpServer,
    Tier as McpTier,
};
use crate::media::MediaHub;
use crate::mixer::MixerHub;
use crate::model::{SourceKind, Studio};
use crate::obst_dash::{self, ObstDash};
use crate::overlay::{self, HostedWidget};
use crate::persist;
use crate::program::ProgramBus;
use crate::theme::{self, AMBER, BONE, MUTED, PANEL, PANEL_RAISED, PREVIEW, PRIMARY, RULE, TALLY};
use crate::tray::{TrayCmd, TrayHandle};
use crate::tts::Speaker;
use crate::updater;
use crate::voice::{self, Gate, Intent};
use crate::voice_listen::{ListenConfig, Listener};
use crate::APP_NAME;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Dialog {
    None,
    Properties,
    Filters,
    Settings,
    Help,
    Wizard,
    Audio,
    Account,
    Chat,
    CustomDock,
}

pub struct StudioApp {
    pub studio: Studio,
    profile: PathBuf,
    preview: Option<egui::TextureHandle>,
    program_view: Option<egui::TextureHandle>,
    program_gen: u64,
    previous_scene: usize,
    scene_rename: Option<SceneRenameEdit>,
    logo: Option<egui::TextureHandle>,
    tick: u64,
    selected_source: Option<usize>,
    dialog: Dialog,
    toast: String,
    levels: Levels,
    account: AccountStatus,
    update_note: String,
    stream_info_note: String,
    stream_info_rx: Option<Receiver<Vec<crate::stream_info::PlatformResult>>>,
    category_live_rx: Option<Receiver<(u64, String, Vec<String>)>>,
    category_live_gen: u64,
    category_live_due: Option<Instant>,
    update_rx: Option<Receiver<UpdateMsg>>,
    update_check: Option<updater::UpdateCheck>,
    update_ready: Option<PathBuf>,
    update_progress: Option<(u64, Option<u64>)>,
    started: Instant,
    click: Option<ClickThrough>,
    last_error: String,
    screen_note: String,
    camera_note: String,
    cameras: Vec<capture::Device>,
    browse_rx: Option<Receiver<(String, String)>>,
    media: MediaHub,
    preview_frames: u32,
    preview_mark: Instant,
    preview_fps: f32,
    encoder_note: String,
    encoder_name: String,
    program: ProgramBus,
    preview_gen: u64,
    dirty: bool,
    last_save: Instant,
    chat: ChatHub,
    speaker: Speaker,
    mixer: MixerHub,
    mic_devices: Vec<audio::AudioDevice>,
    desktop_devices: Vec<audio::AudioDevice>,
    app_names: Vec<String>,
    remove_strip: Option<String>,
    reveal_strip: Option<String>,
    reveal_confirm: bool,
    tray: TrayHandle,
    widgets: Vec<HostedWidget>,
    overlay_token: String,
    spoken: usize,
    spoken_keys: std::collections::HashSet<String>,
    chat_filter_runtime: crate::chat_filter::ChatFilterRuntime,
    sign_in: Option<Receiver<Result<AccountStatus, String>>>,
    key_dest: String,
    key_server: String,
    key_secret: String,
    key_note: String,
    settings_section: String,
    show_stream_key: bool,
    drag: Option<CanvasDrag>,
    dash: ObstDash,
    last_alert_id: String,
    live_started: Option<Instant>,
    docks: egui_dock::DockState<DockTab>,
    dock_cmds: Vec<DockCmd>,
    open_tabs: [bool; 11],
    docks_live: bool,
    left_layout: Option<egui_dock::DockState<DockTab>>,
    replay: Option<ReplayTap>,
    clip_hold: Vec<u8>,
    clip_note: String,
    custom_dock_name: String,
    custom_dock_url: String,
    custom_dock_edit: Option<String>,
    category_pick_hold: bool,
    category_live_query: String,
    category_live: Vec<String>,
    dest_delete_confirm: Option<String>,
    settings_keys: std::collections::HashMap<String, account::StreamTarget>,
    settings_session: account::StoredSession,
    dock_host: crate::dock_webview::DockHost,
    dock_slots: Vec<(String, crate::dock_webview::DockRect)>,
    dock_slots_prev: Vec<(String, crate::dock_webview::DockRect)>,
    dock_focus: crate::dock_webview::DockFocus,
    chatterbox: crate::chatterbox_app::ChatterboxSession,
    mcp_token: String,
    mcp_note: String,
    mcp_server: Option<McpServer>,
    mcp_host: Arc<LiveHost>,
    mcp_inbox: mcp_server::CommandInbox,
    mcp_access: Arc<McpAccess>,
    agents: AgentBook,
    connect_open: bool,
    copy_flash_until: Option<Instant>,
    cloud_enabled: bool,
    cloud_tunnel: Option<CloudTunnel>,
    cloud_url: Option<String>,
    cloud_note: String,
    agents_seen: u64,
    voice: Option<Listener>,
    voice_pending: Option<(Intent, Instant)>,
    keybind_listen: Option<String>,
}

struct SceneRenameEdit {
    id: String,
    draft: String,
    note: String,
    focus: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SceneRenameFinish {
    Enter,
    Blur,
    Cancel,
}

struct CanvasDrag {
    index: usize,
    handle: crate::canvas::Handle,
    start_view: (f32, f32),
    origin: (f32, f32, f32, f32),
    changed: bool,
}

struct ClickThrough {
    dir: PathBuf,
    step: usize,
    wait: u32,
    pending: Arc<Mutex<Option<Arc<egui::ColorImage>>>>,
    saved: Vec<String>,
    failed: Option<String>,
}

impl StudioApp {
    pub fn new(cc: &eframe::CreationContext<'_>, click_dir: Option<PathBuf>) -> Self {
        crate::tls::install();
        theme::install(&cc.egui_ctx);
        let profile = persist::profile_dir();
        let _ = std::fs::create_dir_all(&profile);
        let mut studio = persist::load_studio(&profile);
        crate::encode::prefer_hardware(&mut studio);
        let encoder_note = crate::encode::encoder_report(studio.software_encode);
        let encoder_name = crate::encode::pick_encoder(studio.software_encode);
        let mut docks = load_docks(&profile);
        prune_custom_tabs(&mut docks, &studio.custom_docks);
        if !dock_has(&docks, DockTab::Dashboard) {
            docks
                .main_surface_mut()
                .push_to_focused_leaf(DockTab::Dashboard);
        }
        let mut dash = persist::load_dashboard(&profile);
        if !persist::dashboard_path(&profile).exists() {
            dash.overlay.widgets = studio.widgets.clone();
        }
        dash.alert_style = studio.alert_style.clone();
        dash.hold_ms = studio.alert_style.duration_ms as u64;
        studio.live = false;
        studio.recording = false;
        studio.alert_banner.clear();
        let wizard_done = studio.wizard_done;
        if click_dir.is_some() {
            std::env::set_var("OBST_TEST_CAMERA", "1");
            std::env::set_var("OBST_TEST_AUDIO", "1");
        }
        let restored = account::restore(&profile, account::ACCOUNT_ORIGIN);
        if restored.signed_in {
            studio.account_name = restored.name.clone();
            crate::ingest::reload_destination_servers(&profile, &mut studio);
            let session = account::load_session(&profile);
            if let Ok(style) = crate::alert_style::fetch_website(account::ACCOUNT_ORIGIN, &session.cookie)
            {
                studio.alert_style = style;
                dash.alert_style = studio.alert_style.clone();
                dash.hold_ms = studio.alert_style.duration_ms as u64;
            }
            let _ = persist::save_studio(&profile, &studio);
        }
        let session = account::load_session(&profile);
        let settings_keys = account::load_stream_keys(&profile);
        let chat_destinations = studio.destinations.clone();
        let click = click_dir.map(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            ClickThrough {
                dir,
                step: 0,
                wait: 0,
                pending: Arc::new(Mutex::new(None)),
                saved: Vec::new(),
                failed: None,
            }
        });
        studio.adopt_mcp();
        studio.adopt_voice();
        studio.adopt_cohost();
        let cloud_link = studio.cloud_link;
        let mcp_token = persist::load_or_create_mcp_token(&profile).unwrap_or_default();
        let (mcp_host, mcp_inbox) = mcp_server::live_pair(studio.clone());
        let wake_ctx = cc.egui_ctx.clone();
        mcp_host.set_wake(Arc::new(move || wake_ctx.request_repaint()));
        let mcp_access = Arc::new(McpAccess::new(McpTier::parse(&studio.mcp_tier)));
        let mut agents = persist::load_agents(&profile);
        agents.revoke();
        let mic_rnnoise = studio.mic_filters.rnnoise;
        let media = MediaHub::start();
        let program = ProgramBus::start(
            studio.clone(),
            media.camera.clone(),
            media.screen.clone(),
            media.window.clone(),
            media.game.clone(),
            media.files.clone(),
            media.cutout.clone(),
        );
        let chatterbox = crate::chatterbox_app::ChatterboxSession::load(profile.clone());
        let mut app = Self {
            studio,
            profile,
            preview: None,
            program_view: None,
            program_gen: 0,
            previous_scene: 0,
            scene_rename: None,
            logo: None,
            tick: 0,
            selected_source: Some(0),
            dialog: if wizard_done || click_dir_skip_wizard(&click) {
                Dialog::None
            } else {
                Dialog::Wizard
            },
            toast: String::new(),
            levels: Levels::idle(),
            account: restored,
            update_note: String::new(),
            stream_info_note: String::new(),
            stream_info_rx: None,
            category_live_rx: None,
            category_live_gen: 0,
            category_live_due: None,
            update_rx: None,
            update_check: None,
            update_ready: None,
            update_progress: None,
            started: Instant::now(),
            click,
            last_error: String::new(),
            screen_note: String::new(),
            camera_note: String::new(),
            cameras: capture::list_v4l2(),
            browse_rx: None,
            media,
            preview_frames: 0,
            preview_mark: Instant::now(),
            preview_fps: 0.0,
            encoder_note,
            encoder_name,
            program,
            preview_gen: 0,
            dirty: false,
            last_save: Instant::now(),
            chat: ChatHub::start(
                account::ACCOUNT_ORIGIN.into(),
                session.clone(),
                &chat_destinations,
            ),
            speaker: Speaker::start(),
            mixer: MixerHub::start(mic_rnnoise),
            mic_devices: Vec::new(),
            desktop_devices: Vec::new(),
            app_names: Vec::new(),
            remove_strip: None,
            reveal_strip: None,
            reveal_confirm: false,
            tray: TrayHandle::start(),
            widgets: overlay::fetch_catalog(account::ACCOUNT_ORIGIN, &session.cookie)
                .unwrap_or_default(),
            overlay_token: String::new(),
            spoken: 0,
            spoken_keys: std::collections::HashSet::new(),
            chat_filter_runtime: crate::chat_filter::ChatFilterRuntime::default(),
            sign_in: None,
            key_dest: String::new(),
            key_server: String::new(),
            key_secret: String::new(),
            key_note: String::new(),
            settings_section: "Stream".into(),
            show_stream_key: false,
            drag: None,
            dash,
            last_alert_id: String::new(),
            live_started: None,
            docks,
            dock_cmds: Vec::new(),
            open_tabs: [true; 11],
            docks_live: true,
            left_layout: None,
            replay: None,
            clip_hold: Vec::new(),
            clip_note: String::new(),
            custom_dock_name: String::new(),
            custom_dock_url: String::new(),
            custom_dock_edit: None,
            category_pick_hold: false,
            category_live_query: String::new(),
            category_live: Vec::new(),
            dest_delete_confirm: None,
            settings_keys,
            settings_session: session.clone(),
            dock_host: crate::dock_webview::DockHost::default(),
            dock_slots: Vec::new(),
            dock_slots_prev: Vec::new(),
            dock_focus: crate::dock_webview::DockFocus::default(),
            chatterbox,
            mcp_token,
            mcp_note: String::new(),
            mcp_server: None,
            mcp_host,
            mcp_inbox,
            mcp_access,
            agents,
            connect_open: false,
            copy_flash_until: None,
            cloud_enabled: cloud_link,
            cloud_tunnel: None,
            cloud_url: None,
            cloud_note: String::new(),
            agents_seen: 0,
            voice: None,
            voice_pending: None,
            keybind_listen: None,
        };
        app.sync_mcp_server();
        app.sync_voice_listener();
        app
    }

    fn handle_keybinds(&mut self, ui: &egui::Ui) {
        if let Some(action) = self.keybind_listen.clone() {
            if ui.ctx().egui_wants_keyboard_input() || self.dock_focus.focused().is_some() {
                return;
            }
            if let Some(key) = first_pressed_key(ui) {
                keybinds::set_key(&mut self.studio.keybinds, &action, &key);
                if action == "save_clip" {
                    self.studio.clip_hotkey = keybinds::normalize_key(&key);
                }
                self.keybind_listen = None;
                self.persist_now();
            }
            return;
        }
        if ui.ctx().egui_wants_keyboard_input() || self.dock_focus.focused().is_some() {
            return;
        }
        let pressed = pressed_keys(ui);
        if pressed.is_empty() {
            return;
        }
        let binds = self.studio.keybinds.clone();
        for bind in binds {
            if pressed
                .iter()
                .any(|key| keybinds::keys_match(&bind.key, key))
            {
                self.run_keybind(&bind.action);
            }
        }
    }

    fn run_keybind(&mut self, action: &str) {
        match action {
            "bot_wake" => self.set_bot_awake(!self.studio.bot_awake),
            "bot_mute" => self.toggle_strip_mute("bot"),
            "start_stream" => {
                if !self.studio.live {
                    self.start_stream();
                }
            }
            "stop_stream" => {
                if self.studio.live {
                    self.stop_stream();
                }
            }
            "mute_mic" => self.toggle_strip_mute("mic"),
            "mute_desktop" => self.toggle_strip_mute("desktop"),
            "prev_scene" => self.step_preview_scene(-1),
            "next_scene" => self.step_preview_scene(1),
            "save_clip" => self.save_clip(),
            "toggle_record" => self.toggle_record(),
            _ => {}
        }
    }

    fn switch_scene_index(&mut self, index: usize) {
        if index < self.studio.scenes.len() {
            let before = self.studio.preview_scene;
            self.studio.preview_scene = index;
            if !self.studio.studio_mode {
                self.studio.program_scene = index;
            }
            if self.studio.preview_scene != before {
                self.previous_scene = before;
            }
            self.clamp_selected_source();
            self.dirty = true;
        }
    }

    fn clamp_selected_source(&mut self) {
        self.selected_source =
            clamp_source_index(self.selected_source, self.studio.preview().sources.len());
    }

    fn step_preview_scene(&mut self, dir: isize) {
        let len = self.studio.scenes.len();
        if len == 0 {
            return;
        }
        let current = self.studio.preview_scene.min(len - 1);
        let next = if dir < 0 {
            if current == 0 {
                len - 1
            } else {
                current - 1
            }
        } else {
            (current + 1) % len
        };
        self.switch_scene_index(next);
    }

    fn toggle_strip_mute(&mut self, id: &str) {
        if let Some(strip) = self
            .studio
            .mixer
            .iter_mut()
            .find(|strip| strip.id == id || strip.kind_name() == id)
        {
            strip.muted = !strip.muted;
            self.dirty = true;
        }
    }

    fn set_bot_awake(&mut self, awake: bool) {
        apply_bot_awake(&mut self.studio, awake);
        self.dirty = true;
        self.toast = if awake {
            "Bot awake.".into()
        } else {
            "Bot asleep.".into()
        };
    }

    fn play_bot_audio(
        &mut self,
        path: Option<String>,
        data: Option<String>,
    ) -> Result<serde_json::Value, String> {
        if !self.studio.bot_awake {
            return Err("The bot is asleep. Wake the bot before playback.".into());
        }
        let samples = if let Some(path) = path.filter(|value| !value.trim().is_empty()) {
            bot_audio::decode_file(&path)?
        } else if let Some(data) = data.filter(|value| !value.trim().is_empty()) {
            bot_audio::decode_base64(&data)?
        } else {
            return Err("play_bot_audio needs a local path or base64 data.".into());
        };
        self.queue_bot_samples(&samples);
        Ok(serde_json::json!({ "played": true, "samples": samples.len() }))
    }

    fn speak_bot(&mut self, text: &str) -> Result<serde_json::Value, String> {
        if !self.studio.bot_awake {
            return Err("The bot is asleep. Wake the bot before playback.".into());
        }
        let clean: String = text.chars().filter(|c| !c.is_control()).take(240).collect();
        if clean.trim().is_empty() {
            return Err("speak_bot needs text.".into());
        }
        self.studio.bot_line = clean.clone();
        let _ = mcp_server::apply_command(
            &mut self.studio,
            McpCommand::SetBotLine {
                text: clean.clone(),
            },
        );
        let samples = crate::tts::speak_now(&clean)?;
        self.queue_bot_samples(&samples);
        self.dirty = true;
        Ok(serde_json::json!({ "spoken": clean, "samples": samples.len() }))
    }

    fn queue_bot_samples(&mut self, samples: &[i16]) {
        self.mixer.push_bot(samples);
        let owned = samples.to_vec();
        std::thread::spawn(move || bot_audio::play_local(&owned));
    }

    fn bot_wake_toggle(&mut self, ui: &mut egui::Ui) {
        let awake = self.studio.bot_awake;
        let label = if awake { "Bot Awake" } else { "Bot Wake-Up" };
        let fill = if awake { PREVIEW } else { PANEL };
        if ui
            .add(
                egui::Button::new(egui::RichText::new(label).color(BONE).small())
                    .fill(fill)
                    .stroke(Stroke::new(1.0, if awake { PREVIEW } else { RULE })),
            )
            .clicked()
        {
            self.set_bot_awake(!awake);
        }
    }

    fn persist_now(&mut self) {
        if let Err(err) = persist::save_studio(&self.profile, &self.studio) {
            eprintln!("save failed: {err}");
        }
        if let Err(err) = persist::save_dashboard(&self.profile, &self.dash) {
            eprintln!("dashboard save failed: {err}");
        }
        self.dash.dirty = false;
        if self.docks_live {
            save_docks(&self.profile, &self.docks);
        }
        self.chatterbox.persist();
        self.dirty = false;
        self.last_save = Instant::now();
    }

    fn apply_live_bitrate(&mut self) {
        if self.program.live_active() {
            self.program
                .post_bitrate(self.studio.dynamic_bitrate, self.studio.video_kbps);
            if let Some(snap) = self.program.live_snapshot() {
                self.studio.active_video_kbps = snap.kbps;
                self.studio.dynamic_bitrate_state = snap.dynamic_state;
            }
        } else {
            self.studio.active_video_kbps = self.studio.video_kbps;
        }
        self.dirty = true;
    }

    fn mark_saved_stream_keys(&mut self) {
        let keys = account::load_stream_keys(&self.profile);
        self.settings_keys = keys.clone();
        self.settings_session = account::load_session(&self.profile);
        for dest in &mut self.studio.destinations {
            dest.key_hint = if keys.get(&dest.id).is_some_and(|row| !row.key.is_empty()) {
                "saved".into()
            } else {
                String::new()
            };
        }
    }

    fn drain_mcp(&mut self, ctx: &egui::Context) {
        let pending = self.mcp_inbox.drain();
        if pending.is_empty() {
            return;
        }
        for (command, reply) in pending {
            let result = self.apply_mcp(command);
            let _ = reply.send(result);
        }
        self.mcp_host.publish(&self.studio);
        ctx.request_repaint();
    }

    fn voice_status_line(&self) -> String {
        if !self.studio.voice_enabled {
            return "Off".into();
        }
        if self.studio.voice_status == "hearing" {
            return "Hearing speech".into();
        }
        if !self.studio.voice_last_command.is_empty() {
            return format!(
                "Last recognized command: {}",
                self.studio.voice_last_command
            );
        }
        "Listening".into()
    }

    fn listen_config(&self) -> ListenConfig {
        ListenConfig {
            device: self.studio.voice_device.clone(),
            wake_phrase: self.studio.voice_wake_phrase.clone(),
            wake_enabled: self.studio.voice_wake_enabled,
            hot_phrases: self.studio.voice_hot_phrases,
            scenes: self
                .studio
                .scenes
                .iter()
                .map(|scene| scene.name.clone())
                .collect(),
        }
    }

    fn sync_voice_listener(&mut self) {
        if !self.studio.voice_enabled {
            if let Some(mut listener) = self.voice.take() {
                listener.stop();
            }
            self.studio.voice_status = "off".into();
            self.voice_pending = None;
            return;
        }
        let config = self.listen_config();
        if let Some(listener) = &self.voice {
            listener.set_config(config);
        } else {
            self.voice = Some(Listener::start(config));
        }
        if self
            .voice
            .as_ref()
            .is_some_and(|listener| listener.hearing())
        {
            self.studio.voice_status = "hearing".into();
        } else {
            self.studio.voice_status = "listening".into();
        }
    }

    fn drain_voice(&mut self) {
        if let Some((intent, until)) = &self.voice_pending {
            if Instant::now() >= *until {
                self.voice_pending = None;
                self.toast = "Voice stream command expired. Say it again and confirm.".into();
            } else {
                let _ = intent;
            }
        }
        let heard = self
            .voice
            .as_ref()
            .map(|listener| listener.take_heard())
            .unwrap_or_default();
        if heard.is_empty() {
            return;
        }
        for item in heard {
            self.studio.voice_last_transcript = item.transcript.clone();
            voice::push_event(
                &mut self.studio.voice_events,
                &mut self.studio.voice_event_seq,
                "transcript",
                &item.transcript,
                item.intent.command_name(),
            );
            if item.wake_matched && matches!(item.intent, Intent::None) {
                if let Some(listener) = &self.voice {
                    listener.arm_wake();
                }
                self.toast = "Listening for a command.".into();
                continue;
            }
            self.handle_voice_intent(item.intent, &item.transcript);
        }
        self.mcp_host.publish(&self.studio);
    }

    fn handle_voice_intent(&mut self, intent: Intent, transcript: &str) {
        let pending = self.voice_pending.as_ref().map(|(intent, _)| intent);
        match voice::gate_intent(&intent, self.studio.voice_allow_stream_commands, pending) {
            Gate::NeedConfirm => {
                let label = intent.command_name().replace('_', " ");
                self.voice_pending = Some((
                    intent,
                    Instant::now() + Duration::from_secs(voice::CONFIRM_WINDOW_SECS),
                ));
                self.studio.voice_last_command = format!("confirm {label}");
                voice::push_event(
                    &mut self.studio.voice_events,
                    &mut self.studio.voice_event_seq,
                    "pending",
                    transcript,
                    "confirm",
                );
                self.toast = format!("Say confirm to {label}.");
            }
            Gate::Confirmed => {
                if let Some((pending, _)) = self.voice_pending.take() {
                    self.run_voice_intent(pending, transcript);
                }
            }
            Gate::Run => self.run_voice_intent(intent, transcript),
            Gate::Ignored => {
                if matches!(intent, Intent::Custom(_)) {
                    if let Intent::Custom(text) = intent {
                        self.studio.voice_last_command = "custom".into();
                        voice::push_event(
                            &mut self.studio.voice_events,
                            &mut self.studio.voice_event_seq,
                            "custom",
                            &text,
                            "custom",
                        );
                    }
                }
            }
        }
    }

    fn run_voice_intent(&mut self, intent: Intent, transcript: &str) {
        let name = intent.command_name().to_string();
        match intent {
            Intent::Clip => self.save_clip(),
            Intent::SwitchScene(scene) => {
                if let Ok(index) =
                    mcp_server::apply_command(&mut self.studio, McpCommand::SwitchScene { scene })
                        .map(|_| self.studio.preview_scene)
                {
                    let _ = index;
                    self.dirty = true;
                }
            }
            Intent::MuteMic => {
                let _ = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::SetMixerMute {
                        strip: "mic".into(),
                        muted: true,
                    },
                );
                self.dirty = true;
            }
            Intent::UnmuteMic => {
                let _ = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::SetMixerMute {
                        strip: "mic".into(),
                        muted: false,
                    },
                );
                self.dirty = true;
            }
            Intent::StartRecording => {
                if !self.studio.recording {
                    self.toggle_record();
                }
            }
            Intent::StopRecording => {
                if self.studio.recording {
                    self.toggle_record();
                }
            }
            Intent::StartStreaming => {
                if !self.studio.live {
                    self.start_stream();
                }
            }
            Intent::StopStreaming => {
                if self.studio.live {
                    self.stop_stream();
                }
            }
            Intent::Custom(text) => {
                self.studio.voice_last_command = "custom".into();
                voice::push_event(
                    &mut self.studio.voice_events,
                    &mut self.studio.voice_event_seq,
                    "custom",
                    &text,
                    "custom",
                );
                return;
            }
            Intent::Confirm | Intent::None => return,
        }
        self.studio.voice_last_command = name.clone();
        voice::push_event(
            &mut self.studio.voice_events,
            &mut self.studio.voice_event_seq,
            "command",
            transcript,
            &name,
        );
        self.toast = format!("Voice: {name}");
    }

    fn sync_mcp_server(&mut self) {
        let want = self.studio.mcp_enabled;
        let port = if self.studio.mcp_port == 0 {
            mcp_server::DEFAULT_PORT
        } else {
            self.studio.mcp_port
        };
        self.studio.mcp_port = port;
        let tier = McpTier::parse(&self.studio.mcp_tier);
        self.studio.mcp_tier = tier.as_str().into();
        if !want {
            if let Some(server) = self.mcp_server.take() {
                server.stop();
            }
            persist::remove_mcp_endpoint(&self.profile);
            self.mcp_access.clear_session();
            self.mcp_access.clear_connected();
            self.stop_cloud_tunnel();
            self.mcp_note.clear();
            return;
        }
        if self.mcp_token.is_empty() {
            self.mcp_token = persist::load_or_create_mcp_token(&self.profile).unwrap_or_default();
        }
        self.mcp_access.set_tier(tier);
        let restart = self.mcp_server.is_none();
        if restart {
            match McpServer::start_fallback(
                self.mcp_host.clone(),
                self.mcp_token.clone(),
                port,
                self.mcp_access.clone(),
            ) {
                Ok(server) => {
                    if server.port() != port {
                        self.studio.mcp_port = server.port();
                    }
                    self.mcp_note.clear();
                    self.mcp_server = Some(server);
                    self.write_mcp_endpoint();
                }
                Err(err) => {
                    persist::remove_mcp_endpoint(&self.profile);
                    self.mcp_note = err;
                }
            }
        } else if let Some(server) = &self.mcp_server {
            if server.port() != port {
                if let Some(server) = self.mcp_server.take() {
                    server.stop();
                }
                self.stop_cloud_tunnel();
                self.sync_mcp_server();
                return;
            }
            server.set_tier(tier);
            server.set_token(self.mcp_token.clone());
            self.write_mcp_endpoint();
        }
    }

    fn write_mcp_endpoint(&self) {
        let Some(server) = &self.mcp_server else {
            persist::remove_mcp_endpoint(&self.profile);
            return;
        };
        let _ = persist::write_mcp_endpoint(
            &self.profile,
            server.port(),
            self.studio.mcp_tier.as_str(),
            self.cloud_url.as_deref(),
        );
    }

    fn sync_connected_client(&mut self) {
        let generation = self.mcp_access.seen_generation();
        if generation == self.agents_seen {
            return;
        }
        self.agents_seen = generation;
        let name = self.mcp_access.connected_name();
        if name.is_empty() {
            self.agents.revoke();
        } else {
            self.agents
                .remember_seen(&name, &self.mcp_access.last_seen());
        }
        let _ = persist::save_agents(&self.profile, &self.agents);
    }

    fn poll_cloud_tunnel(&mut self) {
        if !self.cloud_enabled {
            return;
        }
        if self.cloud_tunnel.is_none() {
            self.start_cloud_tunnel();
        }
        if self
            .cloud_tunnel
            .as_mut()
            .is_some_and(|tunnel| tunnel.finished())
        {
            self.stop_cloud_tunnel();
            self.cloud_enabled = false;
            self.cloud_note = "The cloud link stopped. The local bot link still works.".into();
            self.write_mcp_endpoint();
            return;
        }
        let Some(base) = self
            .cloud_tunnel
            .as_ref()
            .and_then(|tunnel| tunnel.https_base())
        else {
            return;
        };
        let url = bot_connect::cloud_endpoint_url(&base);
        if self.cloud_url.as_deref() != Some(url.as_str()) {
            self.cloud_url = Some(url);
            self.cloud_note.clear();
            self.write_mcp_endpoint();
        }
    }

    fn start_cloud_tunnel(&mut self) {
        let Some(port) = self.mcp_server.as_ref().map(|server| server.port()) else {
            self.cloud_note = "The local bot bridge is not listening.".into();
            return;
        };
        match CloudTunnel::start(port) {
            Ok(tunnel) => {
                self.cloud_tunnel = Some(tunnel);
                self.cloud_note = "Starting cloud link…".into();
            }
            Err(err) => {
                self.cloud_enabled = false;
                self.cloud_note = err;
            }
        }
    }

    fn stop_cloud_tunnel(&mut self) {
        if let Some(mut tunnel) = self.cloud_tunnel.take() {
            tunnel.stop();
        }
        self.cloud_url = None;
        if self.cloud_note == "Starting cloud link…" {
            self.cloud_note.clear();
        }
    }

    fn set_cloud_enabled(&mut self, enabled: bool) {
        self.cloud_enabled = enabled;
        self.studio.cloud_link = enabled;
        if enabled {
            self.start_cloud_tunnel();
        } else {
            self.stop_cloud_tunnel();
            self.cloud_note.clear();
            self.write_mcp_endpoint();
        }
        self.persist_now();
    }

    fn rotate_bot_token(&mut self) {
        match persist::rotate_mcp_token(&self.profile) {
            Ok(token) => {
                self.mcp_token = token;
                if let Some(server) = &self.mcp_server {
                    server.set_token(self.mcp_token.clone());
                }
                self.mcp_access.clear_connected();
                self.mcp_access.clear_session();
                self.agents.revoke();
                self.agents_seen = self.mcp_access.seen_generation();
                let _ = persist::save_agents(&self.profile, &self.agents);
                self.write_mcp_endpoint();
                self.toast = "Bot token rotated.".into();
            }
            Err(err) => self.mcp_note = err.to_string(),
        }
    }

    fn apply_mcp(&mut self, command: McpCommand) -> Result<serde_json::Value, String> {
        match command {
            McpCommand::SaveClip => {
                self.save_clip();
                if self.clip_note.starts_with("Saved ") {
                    Ok(serde_json::json!({ "saved": self.clip_note }))
                } else {
                    Err(self.clip_note.clone())
                }
            }
            McpCommand::StartStreaming => {
                self.start_stream();
                if self.studio.live {
                    Ok(serde_json::json!({ "live": true, "recording": self.studio.recording }))
                } else {
                    Err(self.toast.clone())
                }
            }
            McpCommand::StopStreaming => {
                self.stop_stream();
                Ok(
                    serde_json::json!({ "live": self.studio.live, "recording": self.studio.recording }),
                )
            }
            McpCommand::StartRecording => {
                if !self.studio.recording {
                    self.toggle_record();
                }
                if self.studio.recording {
                    Ok(serde_json::json!({ "live": self.studio.live, "recording": true }))
                } else {
                    Err(self.toast.clone())
                }
            }
            McpCommand::StopRecording => {
                if self.studio.recording {
                    self.toggle_record();
                }
                Ok(
                    serde_json::json!({ "live": self.studio.live, "recording": self.studio.recording }),
                )
            }
            McpCommand::SetStreamInfo {
                title,
                category,
                apply,
            } => {
                let value = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::SetStreamInfo {
                        title,
                        category,
                        apply,
                    },
                )?;
                if apply {
                    self.start_stream_info();
                }
                self.dirty = true;
                Ok(value)
            }
            McpCommand::AddCustomDock { name, url } => {
                let value = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::AddCustomDock {
                        name: name.clone(),
                        url: url.clone(),
                    },
                )?;
                if let Some(id) = value.get("id").and_then(|id| id.as_str()) {
                    self.show_dock(DockTab::Custom(id.to_string()));
                }
                self.persist_now();
                Ok(value)
            }
            McpCommand::RemoveCustomDock { dock } => {
                let id = self
                    .studio
                    .custom_docks
                    .iter()
                    .find(|row| row.id == dock || row.name.eq_ignore_ascii_case(&dock))
                    .map(|row| row.id.clone())
                    .ok_or_else(|| format!("No custom dock named {dock}."))?;
                self.remove_custom_dock(&id);
                Ok(serde_json::json!({ "id": id, "removed": true }))
            }
            McpCommand::SwitchScene { scene } => {
                let before = self.studio.preview_scene;
                let value =
                    mcp_server::apply_command(&mut self.studio, McpCommand::SwitchScene { scene })?;
                if self.studio.preview_scene != before {
                    self.previous_scene = before;
                }
                self.dirty = true;
                Ok(value)
            }
            McpCommand::RenameScene { scene, name } => {
                let value = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::RenameScene { scene, name },
                )?;
                if let Some(edit) = &self.scene_rename {
                    if self
                        .studio
                        .scenes
                        .iter()
                        .any(|row| row.id == edit.id && row.name != edit.draft)
                    {
                        self.scene_rename = None;
                    }
                }
                self.persist_now();
                self.mcp_host.publish(&self.studio);
                Ok(value)
            }
            McpCommand::UpdateSettings { patch } => {
                let value = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::UpdateSettings { patch },
                )?;
                self.apply_live_bitrate();
                self.persist_now();
                Ok(value)
            }
            McpCommand::SetBitrate { kbps } => {
                let value =
                    mcp_server::apply_command(&mut self.studio, McpCommand::SetBitrate { kbps })?;
                self.apply_live_bitrate();
                self.persist_now();
                Ok(value)
            }
            McpCommand::SetDynamicBitrate { enabled } => {
                let value = mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::SetDynamicBitrate { enabled },
                )?;
                self.apply_live_bitrate();
                self.persist_now();
                Ok(value)
            }
            McpCommand::SetBotAwake { awake } => {
                self.set_bot_awake(awake);
                Ok(mcp_server::apply_command(
                    &mut self.studio,
                    McpCommand::SetBotAwake { awake },
                )?)
            }
            McpCommand::SetBotLine { text } => {
                let value =
                    mcp_server::apply_command(&mut self.studio, McpCommand::SetBotLine { text })?;
                self.dirty = true;
                Ok(value)
            }
            McpCommand::PlayBotAudio { path, data } => self.play_bot_audio(path, data),
            McpCommand::SpeakBot { text } => self.speak_bot(&text),
            other => {
                let value = mcp_server::apply_command(&mut self.studio, other)?;
                self.dirty = true;
                Ok(value)
            }
        }
    }

    fn refresh_preview(&mut self, ctx: &egui::Context) {
        self.tick = self.tick.wrapping_add(1);
        self.finish_browse();
        self.media.sync(&self.studio);
        self.dash.alert_style = self.studio.alert_style.clone();
        self.dash.tick(ObstDash::now_ms());
        self.play_alert_sound();
        self.dash.apply_to_studio(&mut self.studio);
        self.program.publish_studio(&self.studio);
        let show_preview = self.studio.studio_mode || self.program.preview_playing();
        let (generation, rgba) = if show_preview {
            self.program.latest_preview()
        } else {
            self.program.latest()
        };
        let (program_generation, program_rgba) = self.program.latest();
        let (out_w, out_h) = crate::encode::output_pixels(&self.studio.output_size);
        if program_generation != self.program_gen
            && program_rgba.len() == (out_w * out_h * 4) as usize
        {
            let image = egui::ColorImage::from_rgba_unmultiplied(
                [out_w as usize, out_h as usize],
                &program_rgba,
            );
            match &mut self.program_view {
                Some(tex) => tex.set(image, egui::TextureOptions::NEAREST),
                None => {
                    self.program_view =
                        Some(ctx.load_texture("program-out", image, egui::TextureOptions::NEAREST));
                }
            }
            self.program_gen = program_generation;
        }
        if generation != self.preview_gen
            && rgba.len() == (out_w * out_h * 4) as usize
        {
            let image = egui::ColorImage::from_rgba_unmultiplied(
                [out_w as usize, out_h as usize],
                &rgba,
            );
            match &mut self.preview {
                Some(tex) => tex.set(image, egui::TextureOptions::NEAREST),
                None => {
                    self.preview =
                        Some(ctx.load_texture("program", image, egui::TextureOptions::NEAREST));
                }
            }
            self.preview_gen = generation;
            self.preview_frames += 1;
        }
        if self.preview_mark.elapsed().as_secs_f32() >= 1.0 {
            self.preview_fps =
                self.preview_frames as f32 / self.preview_mark.elapsed().as_secs_f32();
            self.preview_frames = 0;
            self.preview_mark = Instant::now();
        }
        self.drain_chat();
        self.drain_mcp(ctx);
        self.sync_mcp_server();
        self.sync_voice_listener();
        self.drain_voice();
        self.sync_connected_client();
        self.poll_cloud_tunnel();
        self.mcp_host.publish(&self.studio);
        self.drain_tray(ctx);
        if let Some(rx) = &self.sign_in {
            if let Ok(result) = rx.try_recv() {
                match result {
                    Ok(status) => {
                        self.studio.account_name = status.name.clone();
                        self.account = status;
                        self.key_note = self.account.note.clone();
                        crate::ingest::reload_destination_servers(&self.profile, &mut self.studio);
                        self.mark_saved_stream_keys();
                        self.sync_alert_style();
                        self.dirty = true;
                    }
                    Err(err) => self.account.note = err,
                }
                self.sign_in = None;
            }
        }
        self.mixer.sync(
            &self.studio.mixer,
            self.studio.master_mute,
            self.studio.window_audio,
            self.studio.mic_filters.rnnoise,
            self.studio.mic_filters.gate,
            self.studio.mic_filters.compressor,
        );
        for samples in self.speaker.take_pcm() {
            self.mixer.push_alert(&samples);
        }
        self.levels.mic = self.mixer.level("mic");
        self.levels.desktop = self.mixer.level("desktop");
        self.levels.card = self.mixer.level("card");
        self.levels.alert = self.mixer.level("alert");
        let _ = self.mixer.level("bot");
        if let Some(snap) = self.program.live_snapshot() {
            self.program
                .attach_mic(self.mixer.pcm.clone(), 1.0, false, self.studio.master_mute);
            self.studio.active_video_kbps = snap.kbps;
            self.studio.dynamic_bitrate_state = snap.dynamic_state.clone();
            if let Some(err) = snap.error {
                self.last_error = err;
            }
        } else {
            self.studio.active_video_kbps = self.studio.video_kbps;
            self.studio.dynamic_bitrate_state = if self.studio.dynamic_bitrate {
                "holding".into()
            } else {
                "off".into()
            };
        }
        self.mark_saved_stream_keys();
        if !self.media.note.is_empty() {
            self.camera_note = self.media.note.clone();
        }
        let delay = if self.drag.is_some() { 16 } else { 33 };
        ctx.request_repaint_after(Duration::from_millis(delay));
    }

    fn drain_chat(&mut self) {
        let session = account::load_session(&self.profile);
        self.chat
            .apply(account::ACCOUNT_ORIGIN, &session, &self.studio.destinations);
        let api = self.chat.snapshot();
        let lines = crate::chatterbox::merge_into_chat(&api, &self.chatterbox.feed);
        if lines != self.studio.chat {
            for line in &lines {
                let key = chat_line_key(line);
                let fresh = self.spoken_keys.insert(key.clone());
                if fresh {
                    let filter_key =
                        crate::chat_filter::filter_key(&line.platform, &line.platform);
                    self.chat_filter_runtime
                        .note(&self.studio.chat_filter, &filter_key, &key);
                    if self.studio.chat_tts {
                        self.speaker
                            .say(&format!("{} says {}", line.user, line.text));
                    }
                }
            }
            self.spoken = lines.len();
            self.studio.chat = lines;
        }
    }

    fn drain_tray(&mut self, ctx: &egui::Context) {
        while let Ok(cmd) = self.tray.rx.try_recv() {
            match cmd {
                TrayCmd::Show => ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true)),
                TrayCmd::Copy(kind) => {
                    let url = overlay::overlay_url(kind, &self.overlay_token);
                    if url.is_empty() {
                        self.toast = "Sign in to copy a hosted overlay URL.".into();
                    } else {
                        ctx.copy_text(url);
                        self.toast = "Overlay URL copied.".into();
                    }
                }
                TrayCmd::Updates => {
                    self.start_update_check();
                }
                TrayCmd::Quit => ctx.send_viewport_cmd(egui::ViewportCommand::Close),
            }
        }
    }

    fn start_stream(&mut self) {
        if self.studio.enabled_destinations().is_empty() {
            self.toast = "Turn on at least one destination before Start Streaming.".into();
            return;
        }
        self.program.post_start(
            self.studio.clone(),
            self.profile.clone(),
            self.studio.recording,
        );
        self.studio.live = true;
        self.live_started = Some(Instant::now());
        self.toast = "Streaming. One encode is shared by every destination that is on.".into();
    }

    fn stop_stream(&mut self) {
        if self.studio.recording {
            self.program.post_stop_stream(true);
            self.studio.live = false;
            self.live_started = None;
            self.last_error.clear();
            self.toast = "Streaming stopped. The recording is still running.".into();
            return;
        }
        self.program.post_stop_stream(false);
        self.studio.live = false;
        self.live_started = None;
        self.toast = "Idle.".into();
    }

    fn toggle_record(&mut self) {
        if self.studio.recording {
            self.program.post_stop_record(self.studio.live);
            self.studio.recording = false;
            self.toast = "Recording stopped.".into();
            return;
        }
        if !self.program.live_active() {
            self.program
                .post_start(self.studio.clone(), self.profile.clone(), true);
        } else {
            self.program.post_start_record(self.profile.clone());
        }
        self.studio.recording = true;
        self.toast = "Recording the same encode to an MKV.".into();
    }
}

fn click_dir_skip_wizard(click: &Option<ClickThrough>) -> bool {
    click.is_some()
}

impl eframe::App for StudioApp {
    fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.refresh_preview(&ctx);
        self.drive_click_through(&ctx);
        self.poll_updates(&ctx);
        self.dock_host.pump();
        self.chatterbox.host.pump();
        self.chatterbox.ingest_ipc();
        crate::chatterbox::reap_standalone();
        self.dock_slots_prev = self.dock_slots.clone();
        self.dock_slots.clear();
        self.chatterbox.slots.clear();
        self.sync_dock_focus_from_pointer(ui);

        let rail = egui::Panel::top("rail")
            .exact_size(56.0)
            .frame(
                egui::Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(12.0)
                    .corner_radius(0.0),
            )
            .show(ui, |ui| self.top_rail(ui));
        crate::window_chrome::drag_top_bar(ui, rail.response.rect);

        self.approval_banner(ui);
        self.connect_popover(ui);

        egui::Panel::bottom("status")
            .exact_size(30.0)
            .frame(
                egui::Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(8.0),
            )
            .show(ui, |ui| self.status_bar(ui));

        self.ensure_replay();
        self.handle_keybinds(ui);

        if self.studio.left_collapsed {
            egui::Panel::left("left-collapsed")
                .exact_size(44.0)
                .frame(
                    egui::Frame::new()
                        .fill(PANEL)
                        .stroke(Stroke::new(1.0, RULE))
                        .inner_margin(6.0),
                )
                .show(ui, |ui| {
                    ui.vertical_centered(|ui| {
                        if ui
                            .button("›")
                            .on_hover_text("Show scenes and sources")
                            .clicked()
                        {
                            self.dock_cmds.push(DockCmd::ExpandLeft);
                        }
                        ui.add_space(8.0);
                        ui.label(
                            egui::RichText::new("SC")
                                .font(theme::mono(10.0))
                                .color(AMBER),
                        );
                    });
                });
        }

        self.open_tabs = DockTab::ALL.map(|tab| self.dock_open(tab));
        self.docks_live = false;
        let mut docks = std::mem::replace(&mut self.docks, default_docks());
        let mut viewer = DockViewer { app: self };
        egui_dock::DockArea::new(&mut docks)
            .style(dock_style(ui.style().as_ref()))
            .show_inside(ui, &mut viewer);
        self.docks = docks;
        self.docks_live = true;
        if prune_custom_tabs(&mut self.docks, &self.studio.custom_docks) {
            self.persist_now();
        }
        self.apply_dock_cmds();
        if ui.input(|input| input.pointer.any_released()) || ui.ctx().dragged_id().is_some() {
            ui.ctx().request_repaint();
        }

        self.dialogs(ui);
        let hide_docks = self.dialog != Dialog::None;
        self.dock_host.sync(
            frame,
            &self.studio.custom_docks,
            &self.dock_slots,
            hide_docks,
            ui.ctx().pixels_per_point(),
        );
        let chatter_open = self.dock_open(DockTab::Chatterbox);
        let keep_popouts = !self.chatterbox.hosted_docks().is_empty();
        self.chatterbox.host.sync_hosted(
            frame,
            &self.chatterbox.hosted_docks(),
            &self.chatterbox.slots,
            hide_docks || (!chatter_open && !keep_popouts),
            ui.ctx().pixels_per_point(),
        );
        self.forward_focused_dock_keys(ui);
        crate::chatterbox_app::forward_session_keys(ui, &mut self.chatterbox);
        if !self.dock_host.error().is_empty() {
            self.toast = self.dock_host.error().to_string();
        }
        if !self.chatterbox.host.error().is_empty() {
            self.toast = self.chatterbox.host.error().to_string();
        }
        self.dirty = true;
        if self.last_save.elapsed() >= Duration::from_secs(2) {
            self.persist_now();
        }
        crate::window_chrome::resize_handles(ui);
    }

    fn on_exit(&mut self) {
        self.stop_cloud_tunnel();
        if let Some(server) = self.mcp_server.take() {
            server.stop();
        }
        persist::remove_mcp_endpoint(&self.profile);
        self.mcp_access.clear_session();
        self.mcp_access.clear_connected();
        self.program.shutdown_live();
        self.mixer.stop();
        self.chat.stop();
        self.program.stop();
        if let Some(mut replay) = self.replay.take() {
            replay.stop();
        }
        self.media.shutdown();
        if let Some(mut voice) = self.voice.take() {
            voice.stop();
        }
        self.dock_host.hide_all();
        self.chatterbox.host.hide_all();
        self.chatterbox.persist();
        self.persist_now();
    }
}

impl StudioApp {
    fn top_rail(&mut self, ui: &mut egui::Ui) {
        crate::window_chrome::prepare_top_bar(ui);
        ui.horizontal(|ui| {
            if self.logo.is_none() {
                let image = egui::ColorImage::from_rgba_unmultiplied(
                    [crate::brand::icon_px(), crate::brand::icon_px()],
                    crate::brand::icon_rgba(),
                );
                self.logo = Some(ui.ctx().load_texture(
                    "off-brand-logo",
                    image,
                    egui::TextureOptions::LINEAR,
                ));
            }
            if let Some(logo) = &self.logo {
                ui.add(egui::Image::from_texture(logo).fit_to_exact_size(Vec2::splat(28.0)));
            }
            ui.label(
                egui::RichText::new("OFF-BRAND")
                    .font(theme::semibold(18.0))
                    .color(BONE),
            );
            ui.label(
                egui::RichText::new("STUDIO")
                    .font(theme::medium(12.0))
                    .color(PRIMARY),
            );
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                crate::window_chrome::window_controls(ui);
                if tally_button(ui, self.studio.live) {
                    if self.studio.live {
                        self.stop_stream();
                    } else {
                        self.start_stream();
                    }
                }
                if icon_button(ui, Icon::Help, "Help") {
                    self.dialog = Dialog::Help;
                }
                if icon_button(ui, Icon::Settings, "Settings") {
                    self.open_settings();
                }
                if icon_button(ui, Icon::Account, "Account") {
                    self.account = account::open_account(&self.profile, account::ACCOUNT_ORIGIN);
                    self.settings_session = account::load_session(&self.profile);
                    if self.account.signed_in {
                        self.studio.account_name = self.account.name.clone();
                        self.sync_alert_style();
                    }
                    self.dirty = true;
                    self.dialog = Dialog::Account;
                }
                if icon_button(ui, Icon::Clip, "Save clip") {
                    self.save_clip();
                }
                ui.menu_button("Docks", |ui| self.docks_menu(ui));
                if icon_button(ui, Icon::Chat, "Chat") {
                    self.dock_cmds.push(DockCmd::Show(DockTab::Chat));
                }
                if ui.button("Chatterbox").clicked() {
                    self.dock_cmds.push(DockCmd::Show(DockTab::Chatterbox));
                }
                if ui.button("Dashboard").clicked() {
                    self.dock_cmds.push(DockCmd::Show(DockTab::Dashboard));
                }
                self.connect_bot_pill(ui);
                self.bot_wake_toggle(ui);
            });
        });
    }

    fn connect_bot_pill(&mut self, ui: &mut egui::Ui) {
        let connected = self.mcp_access.connected_name();
        if !connected.is_empty() {
            ui.horizontal(|ui| {
                let (rect, _) = ui.allocate_exact_size(Vec2::splat(8.0), Sense::hover());
                ui.painter()
                    .circle_filled(rect.center(), 3.5, crate::theme::PREVIEW);
                if ui
                    .add(
                        egui::Button::new(
                            egui::RichText::new(clip_label(&connected, 16))
                                .color(MUTED)
                                .small(),
                        )
                        .fill(PANEL)
                        .stroke(Stroke::new(1.0, RULE)),
                    )
                    .clicked()
                {
                    self.connect_open = !self.connect_open;
                }
            });
            return;
        }
        if ui
            .add(
                egui::Button::new(egui::RichText::new("Connect Bot").color(MUTED).small())
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE)),
            )
            .clicked()
        {
            self.connect_open = !self.connect_open;
        }
    }

    fn approval_banner(&mut self, ui: &mut egui::Ui) {
        let Some(pending) = self.mcp_access.pending() else {
            return;
        };
        ui.ctx().request_repaint();
        egui::Panel::top("mcp-approval")
            .exact_size(40.0)
            .frame(
                egui::Frame::new()
                    .fill(PANEL_RAISED)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(8.0),
            )
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(
                        egui::RichText::new(format!(
                            "{} requested {}",
                            pending.agent, pending.action
                        ))
                        .color(BONE),
                    );
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui.button("Deny").clicked() {
                            self.mcp_access.deny();
                        }
                        if ui.button("Allow for Session").clicked() {
                            self.mcp_access.allow_session();
                        }
                        if ui.button("Allow Once").clicked() {
                            self.mcp_access.allow_once();
                        }
                    });
                });
            });
    }

    fn connect_popover(&mut self, ui: &mut egui::Ui) {
        if !self.connect_open {
            return;
        }
        ui.ctx().request_repaint();
        let screen = ui.ctx().content_rect();
        let mut close = false;
        let mut copy_local_invite = false;
        let mut copy_local_url = false;
        let mut copy_local_json = false;
        let mut copy_cloud_invite = false;
        let mut copy_cloud_url = false;
        let mut copy_cloud_json = false;
        let mut rotate = false;
        let mut cloud_toggle = self.cloud_enabled;
        let listening = self.mcp_server.is_some();
        let connected = self.mcp_access.connected_name();
        let status = bot_connect::bridge_status(
            listening,
            if connected.is_empty() {
                None
            } else {
                Some(connected.as_str())
            },
        );
        let cloud_ready = self.cloud_url.is_some();
        let cloud_note = self.cloud_note.clone();
        let copied = self
            .copy_flash_until
            .is_some_and(|until| Instant::now() < until);
        if copied {
            ui.ctx().request_repaint();
        }
        egui::Area::new(egui::Id::unique("connect-bot"))
            .order(egui::Order::Foreground)
            .fixed_pos(Pos2::new(screen.right() - 432.0, screen.top() + 60.0))
            .show(ui.ctx(), |ui| {
                egui::Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(12.0)
                    .corner_radius(10.0)
                    .show(ui, |ui| {
                        ui.set_width(400.0);
                        ui.label(egui::RichText::new("Connect Bot").font(theme::semibold(14.0)));
                        ui.add_space(6.0);
                        ui.label(egui::RichText::new(&status).color(BONE));
                        ui.add_space(8.0);
                        ui.label(
                            egui::RichText::new(format!(
                                "Local MCP: http://127.0.0.1:{}/mcp",
                                self.mcp_listen_port()
                            ))
                            .font(theme::mono(12.0))
                            .color(MUTED),
                        );
                        ui.add_space(6.0);
                        ui.horizontal(|ui| {
                            if ui.button("Copy MCP JSON").clicked() {
                                copy_local_json = true;
                            }
                            if ui.button("Copy Bot Invite").clicked() {
                                copy_local_invite = true;
                            }
                            if muted_copy_url(ui).clicked() {
                                copy_local_url = true;
                            }
                        });
                        ui.add_space(6.0);
                        ui.horizontal(|ui| {
                            ui.label("Cloud Link (HTTPS)");
                            switch(ui, &mut cloud_toggle);
                        });
                        if cloud_ready {
                            ui.horizontal(|ui| {
                                if ui.button("Copy Cloud MCP JSON").clicked() {
                                    copy_cloud_json = true;
                                }
                                if ui.button("Copy Cloud Invite").clicked() {
                                    copy_cloud_invite = true;
                                }
                                if muted_copy_url(ui).clicked() {
                                    copy_cloud_url = true;
                                }
                            });
                        } else if self.cloud_enabled {
                            ui.label(
                                egui::RichText::new("Starting cloud connector…")
                                    .color(MUTED)
                                    .small(),
                            );
                        }
                        if copied {
                            ui.label(egui::RichText::new("Copied!").color(MUTED).small());
                        }
                        if !cloud_note.is_empty() {
                            ui.label(egui::RichText::new(&cloud_note).color(AMBER).small());
                        }
                        ui.add_space(8.0);
                        ui.horizontal(|ui| {
                            if ui.button("Disconnect / Rotate Token").clicked() {
                                rotate = true;
                            }
                            if ui.button("Close").clicked() {
                                close = true;
                            }
                        });
                    });
            });
        if cloud_toggle != self.cloud_enabled {
            self.set_cloud_enabled(cloud_toggle);
        }
        if copy_local_json {
            self.copy_local_mcp_json(ui);
        }
        if copy_local_invite {
            self.copy_local_bot_invite(ui);
        }
        if copy_local_url {
            self.copy_local_bot_link(ui);
        }
        if copy_cloud_json {
            self.copy_cloud_mcp_json(ui);
        }
        if copy_cloud_invite {
            self.copy_cloud_bot_invite(ui);
        }
        if copy_cloud_url {
            self.copy_cloud_bot_link(ui);
        }
        if rotate {
            self.rotate_bot_token();
        }
        if close {
            self.connect_open = false;
        }
    }

    fn mcp_listen_port(&self) -> u16 {
        self.mcp_server
            .as_ref()
            .map(|server| server.port())
            .unwrap_or(self.studio.mcp_port)
    }

    fn mark_copied(&mut self) {
        self.copy_flash_until = Some(Instant::now() + Duration::from_millis(1600));
        self.toast = "Copied!".into();
    }

    fn copy_local_mcp_json(&mut self, ui: &egui::Ui) {
        if self.mcp_token.is_empty() {
            self.toast = "The bot token is not ready.".into();
            return;
        }
        ui.ctx().copy_text(bot_connect::local_mcp_json(
            self.mcp_listen_port(),
            &self.mcp_token,
        ));
        self.mark_copied();
    }

    fn copy_cloud_mcp_json(&mut self, ui: &egui::Ui) {
        let Some(base) = self.cloud_url.clone() else {
            self.toast = "The cloud link is not ready.".into();
            return;
        };
        if self.mcp_token.is_empty() {
            self.toast = "The bot token is not ready.".into();
            return;
        }
        ui.ctx()
            .copy_text(bot_connect::cloud_mcp_json(&base, &self.mcp_token));
        self.mark_copied();
    }

    fn copy_local_bot_invite(&mut self, ui: &egui::Ui) {
        if self.mcp_token.is_empty() {
            self.toast = "The bot token is not ready.".into();
            return;
        }
        ui.ctx().copy_text(bot_connect::local_bot_invite(
            self.mcp_listen_port(),
            &self.mcp_token,
        ));
        self.mark_copied();
    }

    fn copy_local_bot_link(&mut self, ui: &egui::Ui) {
        if self.mcp_token.is_empty() {
            self.toast = "The bot token is not ready.".into();
            return;
        }
        ui.ctx().copy_text(bot_connect::local_bot_link(
            self.mcp_listen_port(),
            &self.mcp_token,
        ));
        self.mark_copied();
    }

    fn copy_cloud_bot_invite(&mut self, ui: &egui::Ui) {
        let Some(base) = self.cloud_url.clone() else {
            self.toast = "The cloud link is not ready.".into();
            return;
        };
        if self.mcp_token.is_empty() {
            self.toast = "The bot token is not ready.".into();
            return;
        }
        ui.ctx()
            .copy_text(bot_connect::cloud_bot_invite(&base, &self.mcp_token));
        self.mark_copied();
    }

    fn copy_cloud_bot_link(&mut self, ui: &egui::Ui) {
        let Some(base) = self.cloud_url.clone() else {
            self.toast = "The cloud link is not ready.".into();
            return;
        };
        if self.mcp_token.is_empty() {
            self.toast = "The bot token is not ready.".into();
            return;
        }
        ui.ctx()
            .copy_text(bot_connect::cloud_bot_link(&base, &self.mcp_token));
        self.mark_copied();
    }

    fn scenes_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "SCENES");
        if self
            .scene_rename
            .as_ref()
            .is_some_and(|edit| !self.studio.scenes.iter().any(|scene| scene.id == edit.id))
        {
            self.scene_rename = None;
        }
        if self.scene_rename.is_none()
            && ui.input(|input| input.key_pressed(egui::Key::F2))
            && !ui.ctx().egui_wants_keyboard_input()
            && self.dock_focus.focused().is_none()
        {
            self.begin_scene_rename(self.studio.preview_scene);
        }
        let mut pick = None;
        let mut reorder = None;
        let mut start_rename = None;
        let mut rename = self.scene_rename.take();
        let scene_count = self.studio.scenes.len();
        for i in 0..scene_count {
            let (scene_id, name, selected, program) = {
                let scene = &self.studio.scenes[i];
                (
                    scene.id.clone(),
                    scene.name.clone(),
                    i == self.studio.preview_scene,
                    self.studio.studio_mode && i == self.studio.program_scene,
                )
            };
            let fill = if selected { PANEL_RAISED } else { PANEL };
            let stroke = if program {
                Stroke::new(2.0, PRIMARY)
            } else if selected {
                Stroke::new(1.0, PRIMARY)
            } else {
                Stroke::new(1.0, RULE)
            };
            if rename.as_ref().is_some_and(|edit| edit.id == scene_id) {
                let edit = rename.as_mut().expect("rename row");
                let (rect, _) =
                    ui.allocate_exact_size(Vec2::new(ui.available_width(), 36.0), Sense::hover());
                ui.painter()
                    .rect(rect, 8.0, fill, stroke, egui::StrokeKind::Inside);
                let field = rect.shrink2(Vec2::new(6.0, 4.0));
                let mut finish = None;
                ui.scope_builder(egui::UiBuilder::new().max_rect(field), |ui| {
                    ui.set_clip_rect(field);
                    let response = ui.add(
                        egui::TextEdit::singleline(&mut edit.draft)
                            .id_salt(("scene-rename", i))
                            .desired_width(field.width())
                            .frame(egui::Frame::NONE)
                            .text_color(BONE)
                            .font(theme::sans(14.0)),
                    );
                    if edit.focus {
                        response.request_focus();
                        let mut state =
                            egui::TextEdit::load_state(ui.ctx(), response.id).unwrap_or_default();
                        state.cursor.set_char_range(Some(
                            egui::text::CCursorRange::select_all_str(&edit.draft),
                        ));
                        state.store(ui.ctx(), response.id);
                        edit.focus = false;
                    }
                    if response.lost_focus() {
                        finish = Some(if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
                            SceneRenameFinish::Cancel
                        } else if ui.input(|input| input.key_pressed(egui::Key::Enter)) {
                            SceneRenameFinish::Enter
                        } else {
                            SceneRenameFinish::Blur
                        });
                    }
                });
                if !edit.note.is_empty() {
                    ui.label(egui::RichText::new(&edit.note).color(MUTED).small());
                }
                if let Some(finish) = finish {
                    let draft = edit.draft.clone();
                    let blank = draft.trim().is_empty();
                    if finish == SceneRenameFinish::Cancel
                        || (finish == SceneRenameFinish::Blur && blank)
                    {
                        rename = None;
                    } else {
                        match self.studio.rename_scene(i, &draft) {
                            Ok(()) => {
                                rename = None;
                                self.persist_now();
                                self.mcp_host.publish(&self.studio);
                            }
                            Err(err) => {
                                edit.note = err.message().into();
                                edit.focus = true;
                            }
                        }
                    }
                }
                continue;
            }
            let (rect, resp) = ui.allocate_exact_size(
                Vec2::new(ui.available_width(), 36.0),
                Sense::click_and_drag(),
            );
            ui.painter()
                .rect(rect, 8.0, fill, stroke, egui::StrokeKind::Inside);
            ui.painter().text(
                rect.left_center() + Vec2::new(10.0, 0.0),
                egui::Align2::LEFT_CENTER,
                clip_label(&name, 22),
                theme::sans(14.0),
                BONE,
            );
            if row_pressed_or_clicked(&resp) {
                pick = Some(i);
            }
            if resp.double_clicked() {
                start_rename = Some(i);
            }
            resp.context_menu(|ui| {
                if ui.button("Rename").clicked() {
                    start_rename = Some(i);
                    ui.close();
                }
            });
            begin_row_drag(&resp, i);
            if let Some(from) = resp.dnd_release_payload::<usize>() {
                reorder = Some((*from, i));
            }
        }
        self.scene_rename = rename;
        if let Some((from, to)) = reorder {
            self.studio.reorder_scene(from, to);
            self.persist_now();
        }
        if let Some(i) = pick {
            if i != self.studio.preview_scene {
                self.previous_scene = self.studio.preview_scene;
            }
            self.studio.preview_scene = i;
            if !self.studio.studio_mode {
                self.studio.program_scene = i;
            }
            self.clamp_selected_source();
        }
        if let Some(i) = start_rename {
            self.begin_scene_rename(i);
        }
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            if ui.button("+").clicked() {
                let n = self.studio.scenes.len() + 1;
                self.studio.add_scene(&format!("Scene {n}"));
            }
            if ui.button("-").clicked() {
                self.studio.remove_scene();
                self.clamp_selected_source();
            }
            if ui.button("Up").clicked() {
                self.studio.move_scene(-1);
            }
            if ui.button("Down").clicked() {
                self.studio.move_scene(1);
            }
        });
        ui.add_space(8.0);
        if ui.button("Hide left docks").clicked() {
            self.dock_cmds.push(DockCmd::CollapseLeft);
        }
    }

    fn begin_scene_rename(&mut self, index: usize) {
        if index >= self.studio.scenes.len() {
            return;
        }
        if index != self.studio.preview_scene {
            self.previous_scene = self.studio.preview_scene;
            self.studio.preview_scene = index;
            if !self.studio.studio_mode {
                self.studio.program_scene = index;
            }
        }
        self.scene_rename = Some(SceneRenameEdit {
            id: self.studio.scenes[index].id.clone(),
            draft: self.studio.scenes[index].name.clone(),
            note: String::new(),
            focus: true,
        });
    }

    fn transitions_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "TRANSITIONS");
        let current = crate::transitions::label(&self.studio.transition).to_string();
        egui::ComboBox::from_id_salt("transition-kind")
            .selected_text(current)
            .width(ui.available_width())
            .show_ui(ui, |ui| {
                ui.set_min_width(220.0);
                for (id, name) in crate::transitions::KINDS {
                    ui.selectable_value(&mut self.studio.transition, (*id).to_string(), *name);
                }
            });
        ui.add(egui::Slider::new(&mut self.studio.transition_ms, 0..=2000).text("ms"));
        if self.studio.transition == "fade-color" {
            ui.horizontal(|ui| {
                ui.label("Color");
                let mut color = [
                    self.studio.transition_color[0],
                    self.studio.transition_color[1],
                    self.studio.transition_color[2],
                ];
                if ui.color_edit_button_srgb(&mut color).changed() {
                    self.studio.transition_color = color;
                }
            });
        }
        if self.studio.transition == "stinger" {
            ui.label(egui::RichText::new("WebM with alpha").color(MUTED).small());
            ui.add(
                egui::TextEdit::singleline(&mut self.studio.stinger_path)
                    .desired_width(ui.available_width())
                    .hint_text("Stinger file"),
            );
            ui.add(egui::Slider::new(&mut self.studio.stinger_point, 0.05..=0.95).text("point"));
        }
        let scene_i = self
            .studio
            .preview_scene
            .min(self.studio.scenes.len().saturating_sub(1));
        let mut override_kind = self.studio.scenes[scene_i].transition.clone();
        egui::ComboBox::from_id_salt("scene-transition")
            .selected_text(if override_kind.is_empty() {
                "Scene override: studio".to_string()
            } else {
                format!("Scene: {}", crate::transitions::label(&override_kind))
            })
            .width(ui.available_width())
            .show_ui(ui, |ui| {
                ui.selectable_value(&mut override_kind, String::new(), "Use studio transition");
                for (id, name) in crate::transitions::KINDS {
                    ui.selectable_value(&mut override_kind, (*id).to_string(), *name);
                }
            });
        self.studio.scenes[scene_i].transition = override_kind;
        if ui.button("Preview").clicked() {
            let to = self.studio.preview_scene;
            let from = if self.previous_scene != to {
                self.previous_scene
            } else {
                self.studio.program_scene
            };
            self.program.play_preview(from, to);
        }
        if self.studio.studio_mode && ui.button("Transition").clicked() {
            self.previous_scene = self.studio.program_scene;
            self.studio.take();
        }
    }

    fn sources_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "SOURCES");
        egui::ScrollArea::vertical()
            .id_salt("sources-list")
            .max_height(180.0)
            .show(ui, |ui| {
                let count = self.studio.preview().sources.len();
                let mut reorder = None;
                let mut pending_remove = None;
                for visual in 0..count {
                    let i = count - 1 - visual;
                    let (name, visible) = {
                        let src = &self.studio.preview().sources[i];
                        (src.name.clone(), src.visible)
                    };
                    let selected = self.selected_source == Some(i);
                    let mut row_resp = None;
                    ui.horizontal(|ui| {
                        let eye = if visible { "On" } else { "Off" };
                        if ui
                            .button(eye)
                            .on_hover_text("Show or hide this source")
                            .clicked()
                        {
                            if let Some(src) = self.studio.preview_mut().sources.get_mut(i) {
                                src.visible = !src.visible;
                            }
                            self.persist_now();
                        }
                        let row = ui
                            .selectable_label(selected, clip_label(&name, 22))
                            .interact(Sense::click_and_drag());
                        if row_pressed_or_clicked(&row) {
                            self.selected_source = Some(i);
                        }
                        if crate::source_props::opens_properties(row.double_clicked()) {
                            self.selected_source = Some(i);
                            self.dialog = Dialog::Properties;
                        }
                        row.context_menu(|ui| {
                            if ui.button("Properties").clicked() {
                                self.selected_source = Some(i);
                                self.dialog = Dialog::Properties;
                                ui.close();
                            }
                            if ui.button("Filters").clicked() {
                                self.selected_source = Some(i);
                                self.dialog = Dialog::Filters;
                                ui.close();
                            }
                            if ui.button("Up").clicked() {
                                if let Some(next) = self.studio.move_source(i, 1) {
                                    self.selected_source = Some(next);
                                    self.persist_now();
                                }
                                ui.close();
                            }
                            if ui.button("Down").clicked() {
                                if let Some(next) = self.studio.move_source(i, -1) {
                                    self.selected_source = Some(next);
                                    self.persist_now();
                                }
                                ui.close();
                            }
                            if ui.button("Remove").clicked() {
                                pending_remove = Some(i);
                                ui.close();
                            }
                        });
                        row_resp = Some(row);
                    });
                    if let Some(row) = row_resp {
                        begin_row_drag(&row, i);
                        if let Some(from) = row.dnd_release_payload::<usize>() {
                            reorder = Some((*from, i));
                        }
                    }
                }
                if let Some((from, to)) = reorder {
                    if let Some(next) = self.studio.reorder_source(from, to) {
                        self.selected_source = Some(next);
                        self.persist_now();
                    }
                }
                if let Some(i) = pending_remove {
                    let scene = self.studio.preview_mut();
                    if i < scene.sources.len() {
                        scene.sources.remove(i);
                        self.selected_source = None;
                        self.persist_now();
                    }
                }
            });
        ui.add_space(6.0);
        ui.menu_button("Add source", |ui| {
            for kind in SourceKind::add_menu() {
                if ui.button(kind.label()).clicked() {
                    let index = self.studio.add_source(*kind);
                    self.selected_source = Some(index);
                    if matches!(kind, SourceKind::Screen | SourceKind::Window | SourceKind::Game) {
                        self.screen_note = "Opening the desktop picker. The source stays in the scene if the picker is cancelled.".into();
                        self.media.sync(&self.studio);
                    } else if crate::source_props::opens_properties_on_add(*kind) {
                        self.dialog = Dialog::Properties;
                    }
                    if matches!(kind, SourceKind::Camera | SourceKind::Capture) {
                        self.cameras = capture::list_v4l2();
                        self.camera_note = if self.cameras.is_empty() {
                            "No V4L2 camera or capture card is present on this machine.".into()
                        } else {
                            format!("{} device(s) listed.", self.cameras.len())
                        };
                    }
                    self.persist_now();
                    ui.close();
                }
            }
        });
        ui.horizontal_wrapped(|ui| {
            if ui
                .button("Up")
                .on_hover_text("Draw this source in front")
                .clicked()
            {
                if let Some(i) = self.selected_source {
                    if let Some(next) = self.studio.move_source(i, 1) {
                        self.selected_source = Some(next);
                        self.persist_now();
                    }
                }
            }
            if ui
                .button("Down")
                .on_hover_text("Draw this source behind")
                .clicked()
            {
                if let Some(i) = self.selected_source {
                    if let Some(next) = self.studio.move_source(i, -1) {
                        self.selected_source = Some(next);
                        self.persist_now();
                    }
                }
            }
            if ui.button("Remove").clicked() {
                if let Some(i) = self.selected_source {
                    let scene = self.studio.preview_mut();
                    if i < scene.sources.len() {
                        scene.sources.remove(i);
                        self.selected_source = None;
                    }
                }
            }
            if ui.button("Properties").clicked() {
                self.dialog = Dialog::Properties;
            }
            if ui.button("Filters").clicked() {
                self.dialog = Dialog::Filters;
            }
        });
        if !self.media.note.is_empty()
            && self.studio.preview().sources.iter().any(|s| {
                matches!(
                    s.kind,
                    SourceKind::Screen | SourceKind::Window | SourceKind::Game
                )
            })
        {
            ui.label(egui::RichText::new(&self.media.note).color(MUTED).small());
        } else if !self.screen_note.is_empty() {
            ui.label(egui::RichText::new(&self.screen_note).color(MUTED).small());
        }
        if !self.camera_note.is_empty() && self.studio.preview().sources.is_empty() {
            ui.label(egui::RichText::new(&self.camera_note).color(MUTED).small());
        }
    }

    fn stream_panel(&mut self, ui: &mut egui::Ui) {
        ui.set_clip_rect(ui.max_rect().intersect(ui.clip_rect()));
        egui::ScrollArea::vertical()
            .id_salt("stream-details")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.set_max_width(ui.available_width());
                ui.style_mut().wrap_mode = Some(egui::TextWrapMode::Wrap);
                section_label(ui, "STREAM");
                ui.label(egui::RichText::new("Title").color(MUTED).small());
                let field_width = ui.available_width();
                let title_edit = ui.add(
                    egui::TextEdit::singleline(&mut self.studio.title)
                        .desired_width(field_width)
                        .hint_text("Stream title"),
                );
                if title_edit.changed() {
                    self.dirty = true;
                }
                ui.add_space(4.0);
                ui.label(egui::RichText::new("Category").color(MUTED).small());
                let category_edit = ui.add(
                    egui::TextEdit::singleline(&mut self.studio.category)
                        .desired_width(field_width)
                        .hint_text("Category"),
                );
                if category_edit.changed() {
                    self.dirty = true;
                }
                if self.category_live_query != self.studio.category {
                    self.category_live_query = self.studio.category.clone();
                    self.category_live_gen = self.category_live_gen.wrapping_add(1);
                    self.category_live_due =
                        Some(Instant::now() + crate::stream_info::category_live_debounce());
                }
                if let Some(due) = self.category_live_due {
                    let now = Instant::now();
                    if now >= due {
                        self.category_live_due = None;
                        let (tx, rx) = mpsc::channel();
                        let profile = self.profile.clone();
                        let query = self.studio.category.clone();
                        let gen = self.category_live_gen;
                        std::thread::spawn(move || {
                            let matches =
                                crate::stream_info::live_category_matches(&profile, &query);
                            let _ = tx.send((gen, query, matches));
                        });
                        self.category_live_rx = Some(rx);
                    } else {
                        ui.ctx().request_repaint_after(due.saturating_duration_since(now));
                    }
                }
                if let Some(rx) = &self.category_live_rx {
                    if let Ok((gen, query, matches)) = rx.try_recv() {
                        self.category_live_rx = None;
                        if crate::stream_info::category_live_result_is_current(
                            &query,
                            &self.studio.category,
                            gen,
                            self.category_live_gen,
                        ) {
                            self.category_live = matches;
                        }
                    } else {
                        ui.ctx().request_repaint();
                    }
                }
                let suggestions = crate::stream_info::category_suggestions(
                    &self.studio.category,
                    &self.category_live,
                );
                let mut picked = None;
                let mut over_list = false;
                let show_list = crate::stream_info::category_popup_visible(
                    suggestions.len(),
                    category_edit.has_focus(),
                    self.category_pick_hold,
                );
                if show_list {
                    let popup_width = category_edit.rect.width();
                    egui::Area::new(egui::Id::unique("stream-category-suggestions"))
                        .order(egui::Order::Foreground)
                        .fixed_pos(category_edit.rect.left_bottom())
                        .show(ui.ctx(), |ui| {
                            egui::Frame::new()
                                .fill(PANEL)
                                .stroke(Stroke::new(1.0, RULE))
                                .inner_margin(6.0)
                                .corner_radius(6.0)
                                .show(ui, |ui| {
                                    ui.set_min_width(popup_width);
                                    ui.set_max_width(popup_width);
                                    for name in &suggestions {
                                        let response = ui.selectable_label(false, name);
                                        if response.hovered()
                                            || response.is_pointer_button_down_on()
                                        {
                                            over_list = true;
                                        }
                                        if response.clicked() {
                                            picked = Some(name.clone());
                                        }
                                    }
                                });
                        });
                }
                self.category_pick_hold = over_list || picked.is_some();
                if let Some(name) = picked {
                    self.studio.category = name;
                    self.category_pick_hold = false;
                    self.dirty = true;
                    self.category_live_query = self.studio.category.clone();
                    self.category_live_gen = self.category_live_gen.wrapping_add(1);
                    self.category_live_due =
                        Some(Instant::now() + crate::stream_info::category_live_debounce());
                }
                let enter = ui.input(|input| input.key_pressed(egui::Key::Enter))
                    && (title_edit.has_focus()
                        || title_edit.lost_focus()
                        || category_edit.has_focus()
                        || category_edit.lost_focus());
                if ui.button("Update").clicked() || enter {
                    self.start_stream_info();
                }
                if let Some(rx) = &self.stream_info_rx {
                    if let Ok(results) = rx.try_recv() {
                        self.stream_info_rx = None;
                        let mut lines = Vec::new();
                        for result in results {
                            let mark = if result.ok { "updated" } else { "failed" };
                            lines.push(format!("{}: {} ({mark})", result.platform, result.note));
                            if !result.open_url.is_empty() {
                                let _ = std::process::Command::new("xdg-open")
                                    .arg(&result.open_url)
                                    .spawn();
                            }
                        }
                        if !self.studio.title.trim().is_empty() {
                            ui.ctx().copy_text(self.studio.title.clone());
                        }
                        self.stream_info_note = lines.join("\n");
                    }
                }
                if !self.stream_info_note.is_empty() {
                    ui.label(
                        egui::RichText::new(&self.stream_info_note)
                            .color(MUTED)
                            .small(),
                    );
                }
                ui.add_space(8.0);
                section_label(ui, "DESTINATIONS");
                ui.label(
                    egui::RichText::new("On or off. One Start Streaming control.")
                        .color(MUTED)
                        .small(),
                );
                let keys = self.settings_keys.clone();
                let session = self.settings_session.clone();
                let mut open_key: Option<String> = None;
                let mut move_dest: Option<(usize, isize)> = None;
                let mut rename_dest: Option<(String, String)> = None;
                let mut delete_dest: Option<String> = None;
                let mut ask_delete: Option<String> = None;
                for (index, dest) in self.studio.destinations.iter_mut().enumerate() {
                    ui.horizontal_wrapped(|ui| {
                        switch(ui, &mut dest.enabled);
                        if dest.id.starts_with("custom") {
                            let edit = ui.add(
                                egui::TextEdit::singleline(&mut dest.label)
                                    .desired_width(140.0)
                                    .hint_text("Custom name"),
                            );
                            if edit.lost_focus() {
                                rename_dest = Some((dest.id.clone(), dest.label.clone()));
                            }
                            let confirming = self.dest_delete_confirm.as_deref() == Some(dest.id.as_str());
                            let delete_label = if confirming { "Confirm delete" } else { "Delete" };
                            if ui
                                .add_sized(
                                    [112.0, 20.0],
                                    egui::Button::new(egui::RichText::new(delete_label).small()),
                                )
                                .clicked()
                            {
                                if confirming {
                                    delete_dest = Some(dest.id.clone());
                                } else {
                                    ask_delete = Some(dest.id.clone());
                                }
                            }
                        } else {
                            ui.add(
                                egui::Label::new(egui::RichText::new(&dest.label).color(BONE)).wrap(),
                            );
                        }
                        if ui.small_button("Up").clicked() {
                            move_dest = Some((index, -1));
                        }
                        if ui.small_button("Down").clicked() {
                            move_dest = Some((index, 1));
                        }
                    });
                    let has_key = keys.get(&dest.id).is_some_and(|row| !row.key.is_empty());
                    ui.label(
                        egui::RichText::new(crate::ingest::destination_status_line(
                            &session, &dest.id, has_key,
                        ))
                        .color(MUTED)
                        .small(),
                    );
                    if has_key || account::destination_login(&session, &dest.id) != "not linked" {
                        ui.horizontal_wrapped(|ui| {
                            let dash = crate::ingest::dashboard_url(&dest.id);
                            if !dash.is_empty()
                                && ui
                                    .small_button(if dest.id == "x" {
                                        "Open Media Studio Producer"
                                    } else {
                                        "Open Dashboard"
                                    })
                                    .clicked()
                            {
                                let _ = crate::open_url::open_http_url(dash);
                            }
                        });
                    }
                    if let Some(snap) = self.program.live_snapshot() {
                        if let Some((_, state)) =
                            snap.destinations.iter().find(|(id, _)| id == &dest.id)
                        {
                            if state.contains("Reconnecting") {
                                ui.label(
                                    egui::RichText::new("Reconnecting...").color(AMBER).small(),
                                );
                            } else if state.contains("Invalid stream key") {
                                ui.label(
                                    egui::RichText::new("Invalid stream key or auth error")
                                        .color(AMBER)
                                        .small(),
                                );
                            }
                        }
                    }
                    let saved = keys.get(&dest.id).is_some_and(|row| !row.key.is_empty());
                    if dest.enabled && !saved {
                        ui.add(
                            egui::Label::new(
                                egui::RichText::new(format!(
                                    "{} has no stream key, so that copy will not be sent.",
                                    dest.label
                                ))
                                .color(AMBER)
                                .small(),
                            )
                            .wrap(),
                        );
                        if ui
                            .button(format!("Add {} stream key", dest.label))
                            .clicked()
                        {
                            open_key = Some(dest.id.clone());
                        }
                    }
                }
                if let Some((index, dir)) = move_dest {
                    if self.studio.move_destination(index, dir).is_some() {
                        self.persist_now();
                    }
                }
                if let Some((id, label)) = rename_dest {
                    if self.studio.rename_custom_destination(&id, &label) {
                        self.persist_now();
                    }
                }
                if let Some(id) = ask_delete {
                    self.dest_delete_confirm = Some(id);
                }
                if let Some(id) = delete_dest {
                    self.drop_custom_destination(&id);
                }
                if let Some(id) = open_key {
                    self.key_dest = id;
                    self.settings_section = "Stream".into();
                    self.open_settings();
                }
                if ui.button("Add custom RTMP").clicked() {
                    let n = self.studio.destinations.iter().filter(|d| d.custom).count() + 1;
                    self.studio.destinations.push(crate::model::Destination {
                        id: format!("custom-{n}"),
                        label: format!("Custom {n}"),
                        enabled: false,
                        custom: true,
                        server: String::new(),
                        key_hint: String::new(),
                    });
                    self.dirty = true;
                }
                ui.add_space(8.0);
                section_label(ui, "SESSION");
                let state = if self.studio.live {
                    "Live"
                } else if self.studio.recording {
                    "Recording"
                } else {
                    "Idle"
                };
                ui.label(format!("Status  {state}"));
                ui.label(format!("Encoder  {}", self.encoder_name));
                let fps = self.studio.output_fps;
                ui.label(format!(
                    "Output  {}   {} fps   {} kbps",
                    self.studio.output_size, fps, self.studio.video_kbps
                ));
                if self.studio.live {
                    ui.label(format!(
                        "Active  {} kbps   {}",
                        self.studio.active_video_kbps, self.studio.dynamic_bitrate_state
                    ));
                }
                ui.label(format!("Version  {}", env!("CARGO_PKG_VERSION")));
                ui.add(
                    egui::Label::new(
                        egui::RichText::new(
                            "One encode. Destinations only turn that copy on or off.",
                        )
                        .color(MUTED)
                        .small(),
                    )
                    .wrap(),
                );
                if !self.update_note.is_empty() {
                    ui.label(egui::RichText::new(&self.update_note).color(MUTED).small());
                }
            });
    }

    fn chat_panel(&mut self, ui: &mut egui::Ui) {
        ui.set_clip_rect(ui.max_rect().intersect(ui.clip_rect()));
        ui.set_max_width(ui.available_width());
        let rtmp = self
            .program
            .live_snapshot()
            .map(|snap| snap.destinations)
            .unwrap_or_default();
        let status = self.chat.status();
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            check(ui, &mut self.studio.chat_tts, "TTS");
            let mut show_time = self.studio.chat_filter.ts;
            check(ui, &mut show_time, "Time");
            if show_time != self.studio.chat_filter.ts {
                self.studio.chat_filter.ts = show_time;
                self.dirty = true;
            }
            let mut any_live = false;
            for (id, row) in self.chat.platform_pills() {
                if id == "antislave" {
                    continue;
                }
                let rtmp_live = rtmp.iter().any(|(dest, state)| {
                    dest == &id && crate::chat::destination_push_live(state)
                });
                if crate::chat::platform_shows_live(row.live, rtmp_live) {
                    any_live = true;
                    ui.label(
                        egui::RichText::new(format!("● {} {}", crate::chat::platform_label(&id), row.count))
                            .color(Color32::from_rgb(0x6e, 0xb8, 0x8a))
                            .small(),
                    );
                }
            }
            if !any_live && !status.is_empty() {
                ui.label(egui::RichText::new(status).color(MUTED).small())
                    .on_hover_text(self.chat.note());
            }
        });
        if let Some((id, gate)) = self.chatterbox.gates.iter().next() {
            let enabled = self
                .chatterbox
                .config
                .sources
                .iter()
                .any(|source| source.id == *id && source.enabled);
            if enabled {
                ui.label(
                    egui::RichText::new("AntiSlave chat is behind a sign-in gate.")
                        .color(MUTED)
                        .small(),
                )
                .on_hover_text(gate);
            }
        }
        let known = chat_known_keys(
            &self.studio.chat,
            &self.chatterbox.config.sources,
            &self.chat,
        );
        self.studio.chat_filter.normalize(&known);
        if crate::chat_filter::draw_bar(
            ui,
            &mut self.studio.chat_filter,
            &mut self.chat_filter_runtime,
            &known,
        ) {
            self.dirty = true;
        }
        let show_ts = self.studio.chat_filter.ts;
        egui::ScrollArea::vertical()
            .id_salt("docked-chat")
            .auto_shrink([false, false])
            .stick_to_bottom(true)
            .show(ui, |ui| {
                ui.set_max_width(ui.available_width());
                if self.studio.chat.is_empty() {
                    ui.add(
                        egui::Label::new(
                            egui::RichText::new("No chat yet. Linked platforms feed this list.")
                                .color(MUTED)
                                .small(),
                        )
                        .wrap(),
                    );
                }
                let mut row = 0usize;
                for line in &self.studio.chat {
                    let key = crate::chat_filter::filter_key(&line.platform, &line.platform);
                    if self.studio.chat_filter.shown(&key) {
                        paint_chat_line(ui, line, show_ts, row);
                        row += 1;
                    }
                }
            });
    }

    fn fire_test_alert(&mut self) {
        self.dash.set_widget("alerts", true);
        self.dash.alert_style = self.studio.alert_style.clone();
        self.dash.test_alert(obst_dash::AlertKind::Tip, ObstDash::now_ms());
        self.play_alert_sound();
        self.dash.apply_to_studio(&mut self.studio);
    }

    fn play_alert_sound(&mut self) {
        let id = self
            .dash
            .current
            .as_ref()
            .map(|event| event.id.clone())
            .unwrap_or_default();
        if id.is_empty() || id == self.last_alert_id {
            if id.is_empty() {
                self.last_alert_id.clear();
            }
            return;
        }
        self.last_alert_id = id;
        if let Some((sound, volume)) = self.dash.current_sound() {
            let pcm = crate::alert_sounds::pcm(&sound, volume);
            if !pcm.is_empty() {
                self.mixer.push_alert(&pcm);
            }
        }
    }

    fn sync_alert_style(&mut self) {
        if !self.account.signed_in {
            return;
        }
        let session = account::load_session(&self.profile);
        if let Ok(style) = crate::alert_style::fetch_website(account::ACCOUNT_ORIGIN, &session.cookie)
        {
            self.studio.alert_style = style;
            self.dash.alert_style = self.studio.alert_style.clone();
            self.dash.hold_ms = self.studio.alert_style.duration_ms as u64;
            self.dirty = true;
        }
    }

    fn dashboard_panel(&mut self, ui: &mut egui::Ui) {
        ui.set_clip_rect(ui.max_rect().intersect(ui.clip_rect()));
        ui.set_max_width(ui.available_width());
        let scene = self
            .studio
            .scenes
            .get(self.studio.program_scene)
            .map(|scene| scene.name.as_str())
            .unwrap_or("Scene");
        let live_states = self
            .program
            .live_snapshot()
            .map(|snap| snap.destinations)
            .unwrap_or_default();
        let destinations: Vec<(String, bool)> = self
            .studio
            .destinations
            .iter()
            .map(|dest| {
                let live = live_states.iter().any(|(id, state)| {
                    id == &dest.id && crate::chat::destination_push_live(state)
                });
                (dest.label.clone(), live)
            })
            .collect();
        let platforms: Vec<(String, bool, u64)> = self
            .chat
            .platform_pills()
            .into_iter()
            .map(|(id, row)| {
                let rtmp_live = live_states.iter().any(|(dest, state)| {
                    dest == &id && crate::chat::destination_push_live(state)
                });
                (
                    crate::chat::platform_label(&id).to_string(),
                    crate::chat::platform_shows_live(row.live, rtmp_live),
                    row.count,
                )
            })
            .collect();
        let uptime = self
            .live_started
            .map(|started| {
                let secs = started.elapsed().as_secs();
                format!("{:02}:{:02}:{:02}", secs / 3600, (secs / 60) % 60, secs % 60)
            })
            .unwrap_or_else(|| "00:00:00".into());
        let before = self.dash.history.len();
        let live = self.studio.live;
        let recording = self.studio.recording;
        let title = self.studio.title.clone();
        let chat_len = self.studio.chat.len();
        let recent_rows = self.studio.dash_paint.recent.len();
        obst_dash::draw_panel(
            ui,
            &mut self.dash,
            live,
            recording,
            scene,
            &title,
            &destinations,
            &platforms,
            chat_len,
            &uptime,
            &mut self.studio.overlay_pos,
            recent_rows,
            &mut self.studio.alert_style,
        );
        self.dash.alert_style = self.studio.alert_style.clone();
        if self.dash.history.len() > before {
            self.play_alert_sound();
        }
        self.studio.alert_style = self.dash.alert_style.clone();
        self.dash.apply_to_studio(&mut self.studio);
        if self.dash.overlay_layout_save {
            self.dash.overlay_layout_save = false;
            self.persist_now();
        }
    }

    fn clips_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "CLIPS");
        ui.label(
            egui::RichText::new("Keeps the last seconds of the encode. Saving does not stop the stream or the recording.")
                .color(MUTED)
                .small(),
        );
        ui.horizontal(|ui| {
            ui.label("Replay");
            for seconds in [15_u32, 30, 60] {
                if ui
                    .selectable_label(self.studio.clip_seconds == seconds, format!("{seconds}s"))
                    .clicked()
                {
                    self.studio.clip_seconds = seconds;
                    if let Some(replay) = &self.replay {
                        replay.set_seconds(seconds);
                    }
                }
            }
        });
        if ui.button("Save clip  F8").clicked() {
            self.save_clip();
        }
        if ui.button("Open clips folder").clicked() {
            match clips::open_clips_folder(&self.profile) {
                Ok(dir) => self.clip_note = format!("Clips are in {}", dir.display()),
                Err(err) => self.clip_note = err.to_string(),
            }
        }
        if !self.clip_note.is_empty() {
            ui.label(egui::RichText::new(&self.clip_note).color(MUTED).small());
        }
    }

    fn stage(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            let preview_tag = if self.studio.studio_mode {
                "PREVIEW"
            } else {
                "PROGRAM"
            };
            ui.label(
                egui::RichText::new(preview_tag)
                    .font(theme::mono(11.0))
                    .color(PREVIEW),
            );
            ui.label(
                egui::RichText::new(&self.studio.preview().name)
                    .font(theme::semibold(16.0))
                    .color(BONE),
            );
            if self.studio.studio_mode {
                ui.add_space(16.0);
                ui.label(
                    egui::RichText::new("PROGRAM")
                        .font(theme::mono(11.0))
                        .color(PRIMARY),
                );
                ui.label(
                    egui::RichText::new(&self.studio.program().name)
                        .font(theme::semibold(16.0))
                        .color(BONE),
                );
                if ui.button("Transition").clicked() {
                    self.previous_scene = self.studio.program_scene;
                    self.studio.take();
                }
            }
            if self.studio.live {
                ui.label(
                    egui::RichText::new("LIVE")
                        .font(theme::mono(12.0))
                        .color(PRIMARY),
                );
            }
        });
        ui.set_clip_rect(ui.max_rect());
        let avail = ui.available_size();
        let split = self.studio.studio_mode;
        let slot_w = if split {
            ((avail.x - 12.0) * 0.5).max(1.0)
        } else {
            avail.x
        };
        let (w, h) = crate::canvas::fit_preview(slot_w, avail.y);
        if split {
            ui.horizontal(|ui| {
                let (preview_slot, _) =
                    ui.allocate_exact_size(Vec2::new(slot_w, avail.y), Sense::hover());
                let (px, py) = crate::canvas::center_preview(
                    preview_slot.left(),
                    preview_slot.top(),
                    preview_slot.width(),
                    preview_slot.height(),
                    w,
                    h,
                );
                let preview_rect = Rect::from_min_size(Pos2::new(px, py), Vec2::new(w, h));
                let response = ui.interact(
                    preview_rect,
                    ui.scope_id().with("preview-canvas"),
                    Sense::click_and_drag(),
                );
                self.paint_canvas(ui, preview_rect, true);
                self.edit_canvas(ui, preview_rect, &response);
                ui.add_space(8.0);
                let (program_rect, _) = ui.allocate_exact_size(Vec2::new(w, h), Sense::hover());
                self.paint_canvas(ui, program_rect, false);
            });
            if !self.toast.is_empty() {
                ui.label(egui::RichText::new(&self.toast).color(AMBER));
            }
            if !self.last_error.is_empty() {
                ui.label(egui::RichText::new(&self.last_error).color(TALLY));
            }
            return;
        }
        let dock = ui.available_rect_before_wrap();
        let (cx, cy) = crate::canvas::center_preview(
            dock.left(),
            dock.top(),
            dock.width(),
            dock.height(),
            w,
            h,
        );
        let rect = Rect::from_min_size(Pos2::new(cx, cy), Vec2::new(w, h));
        ui.allocate_rect(dock, Sense::hover());
        let response = ui.interact(
            rect,
            ui.scope_id().with("preview-canvas"),
            Sense::click_and_drag(),
        );
        let painter = ui.painter().with_clip_rect(ui.max_rect());
        painter.rect_filled(rect, 10.0, Color32::from_rgb(0x0a, 0x0b, 0x0d));
        let gate = Stroke::new(1.0, RULE);
        painter.rect_stroke(rect, 10.0, gate, egui::StrokeKind::Inside);
        if let Some(tex) = &self.preview {
            painter.image(
                tex.id(),
                rect,
                Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)),
                Color32::WHITE,
            );
        }
        self.edit_canvas(ui, rect, &response);
        if self.studio.preview().sources.iter().all(|s| !s.visible) {
            ui.painter().text(
                rect.center(),
                egui::Align2::CENTER_CENTER,
                "No source in this scene",
                theme::semibold(22.0),
                MUTED,
            );
        } else if self
            .studio
            .preview()
            .sources
            .iter()
            .any(|s| matches!(s.kind, SourceKind::Camera | SourceKind::Capture))
            && self.media.camera.latest().is_none()
        {
            ui.painter().text(
                rect.center(),
                egui::Align2::CENTER_CENTER,
                "No camera frame",
                theme::semibold(22.0),
                MUTED,
            );
        }
        if !self.toast.is_empty() {
            ui.label(egui::RichText::new(&self.toast).color(AMBER));
        }
        if !self.last_error.is_empty() {
            ui.label(egui::RichText::new(&self.last_error).color(TALLY));
        }
    }

    fn paint_canvas(&self, ui: &mut egui::Ui, rect: Rect, preview: bool) {
        let painter = ui.painter().with_clip_rect(ui.max_rect());
        painter.rect_filled(rect, 10.0, Color32::from_rgb(0x0a, 0x0b, 0x0d));
        let gate = Stroke::new(1.0, PRIMARY);
        painter.rect_stroke(rect, 10.0, gate, egui::StrokeKind::Inside);
        let tex = if preview {
            self.preview.as_ref()
        } else {
            self.program_view.as_ref()
        };
        if let Some(tex) = tex {
            ui.painter().image(
                tex.id(),
                rect,
                Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)),
                Color32::WHITE,
            );
        }
    }

    fn edit_canvas(&mut self, ui: &mut egui::Ui, rect: Rect, response: &egui::Response) {
        let handle_canvas = 10.0 * crate::CANVAS_W as f32 / rect.width().max(1.0);
        if self.dialog == Dialog::None {
            let nudge = ui.input(|input| {
                let step = if input.modifiers.shift { 10.0 } else { 1.0 };
                let mut dx = 0.0;
                let mut dy = 0.0;
                if input.key_pressed(egui::Key::ArrowLeft) {
                    dx -= step;
                }
                if input.key_pressed(egui::Key::ArrowRight) {
                    dx += step;
                }
                if input.key_pressed(egui::Key::ArrowUp) {
                    dy -= step;
                }
                if input.key_pressed(egui::Key::ArrowDown) {
                    dy += step;
                }
                (dx, dy)
            });
            if nudge != (0.0, 0.0) {
                if let Some(index) = self.selected_source {
                    if let Some(src) = self.studio.preview_mut().sources.get_mut(index) {
                        crate::canvas::nudge(src, nudge.0, nudge.1);
                    }
                }
            }
        }
        if response.drag_started() {
            if let Some(pos) = response.interact_pointer_pos() {
                let (cx, cy) = crate::canvas::view_to_canvas(
                    rect.left(),
                    rect.top(),
                    rect.width(),
                    rect.height(),
                    pos.x,
                    pos.y,
                );
                let picked = crate::canvas::pick_source(
                    &self.studio.preview().sources,
                    cx,
                    cy,
                    handle_canvas,
                );
                if let Some((index, handle)) = picked {
                    self.selected_source = Some(index);
                    if let Some(src) = self.studio.preview().sources.get(index) {
                        if !src.locked {
                            self.drag = Some(CanvasDrag {
                                index,
                                handle,
                                start_view: (pos.x, pos.y),
                                origin: (src.x, src.y, src.w, src.h),
                                changed: false,
                            });
                        }
                    }
                }
            }
        } else if response.clicked() {
            if let Some(pos) = response.interact_pointer_pos() {
                let (cx, cy) = crate::canvas::view_to_canvas(
                    rect.left(),
                    rect.top(),
                    rect.width(),
                    rect.height(),
                    pos.x,
                    pos.y,
                );
                self.selected_source = crate::canvas::pick_source(
                    &self.studio.preview().sources,
                    cx,
                    cy,
                    handle_canvas,
                )
                .map(|(index, _)| index);
            }
        }
        let mut applied = false;
        if let Some(drag) = &self.drag {
            if let Some(pos) = response.interact_pointer_pos() {
                let view_dx = pos.x - drag.start_view.0;
                let view_dy = pos.y - drag.start_view.1;
                if crate::canvas::drag_should_apply(view_dx, view_dy) {
                    let sx = crate::CANVAS_W as f32 / rect.width().max(1.0);
                    let sy = crate::CANVAS_H as f32 / rect.height().max(1.0);
                    let free = ui.input(|input| input.modifiers.shift);
                    let index = drag.index;
                    let handle = drag.handle;
                    let origin = drag.origin;
                    if let Some(src) = self.studio.preview_mut().sources.get_mut(index) {
                        crate::canvas::apply_drag(
                            src,
                            handle,
                            origin,
                            view_dx * sx,
                            view_dy * sy,
                            free,
                        );
                        applied = true;
                    }
                }
            }
        }
        if applied {
            if let Some(drag) = &mut self.drag {
                drag.changed = true;
            }
        }
        if response.drag_stopped() {
            let changed = self.drag.as_ref().map(|drag| drag.changed).unwrap_or(false);
            self.drag = None;
            if changed {
                self.persist_now();
            }
        }
        if let Some(index) = self.selected_source {
            if let Some(src) = self.studio.preview().sources.get(index) {
                let (x0, y0) = crate::canvas::canvas_to_view(
                    rect.left(),
                    rect.top(),
                    rect.width(),
                    rect.height(),
                    src.x,
                    src.y,
                );
                let (x1, y1) = crate::canvas::canvas_to_view(
                    rect.left(),
                    rect.top(),
                    rect.width(),
                    rect.height(),
                    src.x + src.w,
                    src.y + src.h,
                );
                let outline = Rect::from_min_max(Pos2::new(x0, y0), Pos2::new(x1, y1));
                ui.painter().rect_stroke(
                    outline,
                    0.0,
                    Stroke::new(1.5, PRIMARY),
                    egui::StrokeKind::Outside,
                );
                if !src.locked {
                    let handles = [
                        (src.x, src.y),
                        (src.x + src.w * 0.5, src.y),
                        (src.x + src.w, src.y),
                        (src.x + src.w, src.y + src.h * 0.5),
                        (src.x + src.w, src.y + src.h),
                        (src.x + src.w * 0.5, src.y + src.h),
                        (src.x, src.y + src.h),
                        (src.x, src.y + src.h * 0.5),
                    ];
                    for (hx, hy) in handles {
                        let (vx, vy) = crate::canvas::canvas_to_view(
                            rect.left(),
                            rect.top(),
                            rect.width(),
                            rect.height(),
                            hx,
                            hy,
                        );
                        let handle = Rect::from_center_size(Pos2::new(vx, vy), Vec2::splat(8.0));
                        ui.painter().rect_filled(handle, 0.0, BONE);
                        ui.painter().rect_stroke(
                            handle,
                            0.0,
                            Stroke::new(1.0, PRIMARY),
                            egui::StrokeKind::Outside,
                        );
                    }
                }
            }
        }
    }

    fn dock(&mut self, ui: &mut egui::Ui) {
        let visible = (ui.clip_rect().bottom() - ui.cursor().min.y).max(48.0);
        egui::ScrollArea::vertical()
            .id_salt("mixer-scroll")
            .max_height(visible)
            .auto_shrink([false, false])
            .show(ui, |ui| self.mixer_body(ui));
    }

    fn mixer_body(&mut self, ui: &mut egui::Ui) {
        let master = self.studio.master_mute;
        ui.vertical(|ui| {
            ui.horizontal(|ui| {
                section_label(ui, "MIXER");
                ui.menu_button("+", |ui| self.add_menu(ui));
            });
            let ids: Vec<String> = self
                .studio
                .mixer
                .iter()
                .map(|strip| strip.id.clone())
                .collect();
            let mut pending_remove = None;
            for id in ids {
                let Some(index) = self.studio.mixer.iter().position(|strip| strip.id == id) else {
                    continue;
                };
                let kind = self.studio.mixer[index].kind_name().to_string();
                let db = if kind == "alert" {
                    self.levels.alert
                } else {
                    self.mixer.level(&id)
                };
                ui.horizontal(|ui| {
                    ui.label(
                        egui::RichText::new(clip_label(&self.studio.mixer[index].label, 24))
                            .color(BONE)
                            .small(),
                    );
                    if ui.button("Remove").clicked() {
                        self.remove_strip = Some(id.clone());
                        self.reveal_confirm = true;
                    }
                });
                if self.remove_strip.as_deref() == Some(id.as_str()) {
                    let confirm = ui.horizontal_wrapped(|ui| {
                        ui.label(
                            egui::RichText::new("Remove this strip?")
                                .color(MUTED)
                                .small(),
                        );
                        if ui.button("Remove").clicked() {
                            pending_remove = Some(id.clone());
                            self.remove_strip = None;
                            self.dirty = true;
                        }
                        if ui.button("Cancel").clicked() {
                            self.remove_strip = None;
                        }
                    });
                    if self.reveal_confirm {
                        ui.scroll_to_rect_animation(
                            confirm.response.rect,
                            Some(egui::Align::Center),
                            egui::style::ScrollAnimation::none(),
                        );
                        self.reveal_confirm = false;
                    }
                }
                if matches!(kind.as_str(), "mic" | "desktop" | "card") {
                    let devices = if kind == "desktop" {
                        self.desktop_devices.clone()
                    } else {
                        self.mic_devices.clone()
                    };
                    let mut device = self.studio.mixer[index].device.clone();
                    if device_dropdown(ui, &format!("dev-{id}"), &mut device, &devices, || {
                        self.refresh_devices()
                    }) {
                        self.studio.mixer[index].device = device;
                        self.dirty = true;
                    }
                } else if kind == "app" {
                    ui.label(
                        egui::RichText::new(&self.studio.mixer[index].app_name)
                            .color(MUTED)
                            .small(),
                    );
                }
                let note = self.mixer.note(&id);
                if !note.is_empty() {
                    ui.label(egui::RichText::new(note).color(MUTED).small());
                }
                ui.horizontal(|ui| {
                    check(ui, &mut self.studio.mixer[index].muted, "Mute");
                    ui.spacing_mut().slider_width = (ui.available_width() - 8.0).max(80.0);
                    ui.add(
                        egui::Slider::new(&mut self.studio.mixer[index].volume, 0.0..=2.0)
                            .show_value(false),
                    );
                    ui.label(
                        egui::RichText::new(format!(
                            "{}%",
                            (self.studio.mixer[index].volume * 100.0).round() as i32
                        ))
                        .color(MUTED)
                        .small(),
                    );
                });
                meter_bar(
                    ui,
                    audio::meter_fill(db),
                    self.studio.mixer[index].muted || master,
                );
                if self.reveal_strip.as_deref() == Some(id.as_str()) {
                    ui.scroll_to_cursor(Some(egui::Align::Center));
                    self.reveal_strip = None;
                }
                ui.add_space(6.0);
            }
            if let Some(id) = pending_remove {
                self.studio.remove_audio_strip(&id);
            }
            ui.horizontal(|ui| {
                check(ui, &mut self.studio.master_mute, "Master mute");
                if ui.button("Mic filters").clicked() {
                    self.dialog = Dialog::Audio;
                }
            });
        });
    }

    fn refresh_devices(&mut self) {
        let sources = audio::list_sources();
        self.mic_devices = audio::mic_devices(&sources);
        self.desktop_devices = audio::desktop_devices(&sources);
        self.app_names = audio::app_choices(&audio::list_apps());
    }

    fn add_menu(&mut self, ui: &mut egui::Ui) {
        self.refresh_devices();
        if ui.button("Microphone").clicked() {
            self.reveal_strip = Some(self.studio.add_audio_strip("mic", "Microphone", "", ""));
            self.dirty = true;
            ui.close();
        }
        if ui.button("Desktop audio").clicked() {
            self.reveal_strip =
                Some(
                    self.studio
                        .add_audio_strip("desktop", "Desktop audio", "", ""),
                );
            self.dirty = true;
            ui.close();
        }
        if ui.button("Capture card audio").clicked() {
            self.reveal_strip = Some(self.studio.add_audio_strip("card", "Capture card", "", ""));
            self.dirty = true;
            ui.close();
        }
        ui.separator();
        ui.label(
            egui::RichText::new("Application audio")
                .color(MUTED)
                .small(),
        );
        if self.app_names.is_empty() {
            ui.label(
                egui::RichText::new("No apps are playing audio")
                    .color(MUTED)
                    .small(),
            );
        }
        let apps = self.app_names.clone();
        for name in apps {
            if ui.button(&name).clicked() {
                self.reveal_strip = Some(self.studio.add_audio_strip("app", &name, "", &name));
                self.dirty = true;
                ui.close();
            }
        }
    }

    fn controls_panel(&mut self, ui: &mut egui::Ui) {
        egui::ScrollArea::vertical()
            .id_salt("controls-scroll")
            .max_height(ui.available_height())
            .auto_shrink([false, false])
            .show(ui, |ui| self.controls_body(ui));
    }

    fn controls_body(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "CONTROLS");
        if ui
            .button(if self.studio.recording {
                "Stop Recording"
            } else {
                "Start Recording"
            })
            .clicked()
        {
            self.toggle_record();
        }
        check(ui, &mut self.studio.studio_mode, "Studio Mode");
        if ui.button("Pre-flight check").clicked() {
            self.toast = preflight(&self.studio);
        }
        if ui.button("Test alert").clicked() {
            self.fire_test_alert();
        }
        self.update_controls(ui);
        if ui.button("OBSTcut").clicked() {
            match crate::obstcut::open_editor() {
                Ok(url) => self.toast = format!("OBSTcut opened at {url}"),
                Err(err) => self.toast = err,
            }
        }
        if ui.button("Save clip").clicked() {
            self.save_clip();
        }
    }

    fn ensure_replay(&mut self) {
        let want = self.program.live_active();
        if want && self.replay.is_none() {
            if let Some(tap) = self.program.add_tap() {
                self.replay = Some(ReplayTap::start(tap, self.studio.clip_seconds));
                self.clip_hold.clear();
            }
        }
        if !want {
            if let Some(mut replay) = self.replay.take() {
                self.clip_hold = replay.buffer.lock().snapshot();
                replay.stop();
            }
        }
    }

    fn start_stream_info(&mut self) {
        if self.stream_info_rx.is_some() {
            return;
        }
        if self.studio.title.trim().is_empty() && self.studio.category.trim().is_empty() {
            self.stream_info_note = "Enter a title or category first.".into();
            return;
        }
        let (tx, rx) = mpsc::channel();
        let profile = self.profile.clone();
        let title = self.studio.title.clone();
        let category = self.studio.category.clone();
        std::thread::spawn(move || {
            let _ = tx.send(crate::stream_info::apply(&profile, &title, &category));
        });
        self.stream_info_rx = Some(rx);
        self.stream_info_note = "Updating title and category…".into();
        self.dirty = true;
    }

    fn start_update_check(&mut self) {
        if self.update_rx.is_some() {
            return;
        }
        if self.studio.live {
            self.update_note = "Stop the send before checking for updates. This app will not replace or restart itself during a send.".into();
            self.toast = self.update_note.clone();
            return;
        }
        self.update_note = "Checking for updates…".into();
        self.toast = self.update_note.clone();
        self.update_check = None;
        let (tx, rx) = mpsc::channel();
        self.update_rx = Some(rx);
        std::thread::spawn(move || {
            let check = updater::check_for_update(false);
            let _ = tx.send(UpdateMsg::Checked(check));
        });
    }

    fn start_update_install(&mut self) {
        let Some(check) = self.update_check.clone() else {
            return;
        };
        if check.action != "available" || self.update_rx.is_some() {
            return;
        }
        self.update_note = format!("Downloading {}…", check.next);
        self.toast = self.update_note.clone();
        self.update_progress = Some((0, None));
        let dest = updater::update_download_path(&self.profile, &check.next);
        let (tx, rx) = mpsc::channel();
        self.update_rx = Some(rx);
        std::thread::spawn(move || {
            let progress_tx = tx.clone();
            match updater::download_update_with_progress(&check, &dest, move |got, total| {
                let _ = progress_tx.send(UpdateMsg::Progress(got, total));
            }) {
                Ok(path) => {
                    let _ = tx.send(UpdateMsg::Downloaded(path));
                }
                Err(err) => {
                    let _ = tx.send(UpdateMsg::Failed(err));
                }
            }
        });
    }

    fn poll_updates(&mut self, ctx: &egui::Context) {
        let mut msgs = Vec::new();
        let mut finished = false;
        {
            let Some(rx) = self.update_rx.as_ref() else {
                return;
            };
            while let Ok(msg) = rx.try_recv() {
                let done = !matches!(msg, UpdateMsg::Progress(_, _));
                msgs.push(msg);
                if done {
                    finished = true;
                }
            }
        }
        for msg in msgs {
            match msg {
                UpdateMsg::Checked(check) => {
                    self.update_note = check.message.clone();
                    self.toast = self.update_note.clone();
                    self.update_check = if check.action == "available" {
                        Some(check)
                    } else {
                        None
                    };
                }
                UpdateMsg::Progress(got, total) => {
                    self.update_progress = Some((got, total));
                    self.update_note = match total {
                        Some(total) if total > 0 => {
                            format!(
                                "Downloading… {}%",
                                (got.saturating_mul(100) / total).min(100)
                            )
                        }
                        _ => format!("Downloading… {} KB", got / 1024),
                    };
                }
                UpdateMsg::Downloaded(path) => {
                    self.update_ready = Some(path);
                    self.update_progress = None;
                    self.install_ready_update(ctx);
                }
                UpdateMsg::Failed(err) => {
                    self.update_note = err;
                    self.toast = self.update_note.clone();
                    self.update_progress = None;
                }
            }
        }
        if finished {
            self.update_rx = None;
        } else if self.update_rx.is_some() {
            ctx.request_repaint();
        }
    }

    fn install_ready_update(&mut self, ctx: &egui::Context) {
        let Some(path) = self.update_ready.clone() else {
            return;
        };
        if let Err(err) = updater::may_apply(
            self.studio.live,
            self.studio.recording,
            path.is_file(),
            true,
        ) {
            self.update_note = err;
            self.toast = self.update_note.clone();
            return;
        }
        match updater::apply_downloaded(self.studio.live, self.studio.recording, &path) {
            Ok(backup) => {
                let current = std::env::var("APPIMAGE").unwrap_or_default();
                self.update_note = format!(
                    "Update installed. The previous AppImage is at {}.",
                    backup.display()
                );
                self.persist_now();
                if let Err(err) = updater::restart_appimage(Path::new(&current)) {
                    self.update_note = err;
                    self.toast = self.update_note.clone();
                    return;
                }
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            }
            Err(err) => {
                self.update_note = err;
                self.toast = self.update_note.clone();
            }
        }
    }

    fn update_controls(&mut self, ui: &mut egui::Ui) {
        ui.add_space(4.0);
        section_label(ui, "UPDATES");
        if ui
            .add_enabled(
                self.update_rx.is_none(),
                egui::Button::new("Check for updates"),
            )
            .clicked()
        {
            self.start_update_check();
        }
        if !self.update_note.is_empty() {
            ui.label(egui::RichText::new(&self.update_note).color(MUTED).small());
        }
        if let Some((got, total)) = self.update_progress {
            let frac = total
                .filter(|total| *total > 0)
                .map(|total| (got as f32 / total as f32).clamp(0.0, 1.0))
                .unwrap_or(0.0);
            ui.add(egui::ProgressBar::new(frac).desired_width(ui.available_width()));
        }
        if let Some(check) = &self.update_check {
            let version = check.next.clone();
            if self.update_ready.is_none()
                && ui
                    .add_enabled(
                        self.update_rx.is_none(),
                        egui::Button::new(format!("Download and install {version}")),
                    )
                    .clicked()
            {
                self.start_update_install();
            }
        }
        if self.update_ready.is_some() && ui.button("Restart to update").clicked() {
            self.install_ready_update(ui.ctx());
        }
    }

    fn save_clip(&mut self) {
        let bytes = if let Some(replay) = &self.replay {
            replay.buffer.lock().snapshot()
        } else {
            self.clip_hold.clone()
        };
        match clips::save_clip(&self.profile, &bytes) {
            Ok(path) => {
                self.clip_note = format!("Saved {}", path.display());
                self.toast = self.clip_note.clone();
            }
            Err(err) => {
                self.clip_note = err.to_string();
                self.toast = self.clip_note.clone();
            }
        }
    }

    fn dock_open(&self, tab: DockTab) -> bool {
        if !self.docks_live {
            return tab
                .builtin_index()
                .map(|index| self.open_tabs[index])
                .unwrap_or(false);
        }
        self.docks.main_surface().find_tab(&tab).is_some()
    }

    fn apply_dock_cmds(&mut self) {
        let cmds = std::mem::take(&mut self.dock_cmds);
        if cmds.is_empty() {
            return;
        }
        for cmd in cmds {
            match cmd {
                DockCmd::Show(tab) => self.show_dock(tab),
                DockCmd::Hide(tab) => self.hide_dock(tab),
                DockCmd::Focus(tab) => self.focus_dock(tab),
                DockCmd::Reset => {
                    let open_custom: Vec<String> = self
                        .studio
                        .custom_docks
                        .iter()
                        .filter(|dock| {
                            self.docks
                                .main_surface()
                                .find_tab(&DockTab::Custom(dock.id.clone()))
                                .is_some()
                        })
                        .map(|dock| dock.id.clone())
                        .collect();
                    self.docks = default_docks();
                    for id in open_custom {
                        self.show_dock(DockTab::Custom(id));
                    }
                    self.studio.left_collapsed = false;
                    self.left_layout = None;
                }
                DockCmd::CollapseLeft => {
                    if !self.studio.left_collapsed {
                        self.left_layout = Some(self.docks.clone());
                    }
                    self.studio.left_collapsed = true;
                    self.hide_left_docks();
                }
                DockCmd::ExpandLeft => {
                    self.studio.left_collapsed = false;
                    if let Some(saved) = self.left_layout.take() {
                        self.docks = saved;
                    } else {
                        self.restore_left_docks();
                    }
                }
            }
        }
        self.persist_now();
    }

    fn show_dock(&mut self, tab: DockTab) {
        if !self.dock_open(tab.clone()) {
            self.docks.main_surface_mut().push_to_focused_leaf(tab);
        }
    }

    fn focus_dock(&mut self, tab: DockTab) {
        if let Some((node, tab_index)) = self.docks.main_surface().find_tab(&tab) {
            let _ = self
                .docks
                .main_surface_mut()
                .set_active_tab(node, tab_index);
        }
    }

    fn hide_dock(&mut self, tab: DockTab) {
        if tab == DockTab::Preview {
            return;
        }
        if let Some(path) = self.docks.main_surface().find_tab(&tab) {
            self.docks.main_surface_mut().remove_tab(path);
        }
    }

    fn hide_left_docks(&mut self) {
        hide_left_from(&mut self.docks);
    }

    fn restore_left_docks(&mut self) {
        restore_left_into(&mut self.docks);
    }

    fn docks_menu(&mut self, ui: &mut egui::Ui) {
        for tab in DockTab::ALL {
            let mut open = self.dock_open(tab.clone());
            let label = tab.title();
            if tab == DockTab::Preview {
                ui.label("Preview stays open");
                continue;
            }
            if ui.checkbox(&mut open, label).changed() {
                if open {
                    self.dock_cmds.push(DockCmd::Show(tab));
                } else {
                    self.dock_cmds.push(DockCmd::Hide(tab));
                }
            }
        }
        if !self.studio.custom_docks.is_empty() {
            ui.separator();
            ui.label(egui::RichText::new("Custom docks").color(MUTED).small());
            let docks = self.studio.custom_docks.clone();
            for dock in docks {
                let tab = DockTab::Custom(dock.id.clone());
                let mut open = self.dock_open(tab.clone());
                ui.horizontal(|ui| {
                    if ui.checkbox(&mut open, clip_label(&dock.name, 22)).changed() {
                        if open {
                            self.dock_cmds.push(DockCmd::Show(tab.clone()));
                        } else {
                            self.dock_cmds.push(DockCmd::Hide(tab.clone()));
                        }
                    }
                    if ui.small_button("Edit").clicked() {
                        self.begin_edit_custom_dock(&dock);
                        ui.close();
                    }
                    if ui.small_button("Remove").clicked() {
                        self.remove_custom_dock(&dock.id);
                    }
                });
            }
        }
        ui.separator();
        if ui.button("Add Custom Dock…").clicked() {
            self.custom_dock_edit = None;
            self.custom_dock_name.clear();
            self.custom_dock_url.clear();
            self.dialog = Dialog::CustomDock;
            ui.close();
        }
        if ui.button("Reset layout").clicked() {
            self.dock_cmds.push(DockCmd::Reset);
            ui.close();
        }
        ui.separator();
        if ui.button("Open Chatterbox window").clicked() {
            if let Err(err) = crate::chatterbox::launch_standalone() {
                self.toast = err;
            }
            ui.close();
        }
    }

    fn begin_edit_custom_dock(&mut self, dock: &CustomDock) {
        self.custom_dock_edit = Some(dock.id.clone());
        self.custom_dock_name = dock.name.clone();
        self.custom_dock_url = dock.url.clone();
        self.dialog = Dialog::CustomDock;
    }

    fn remove_custom_dock(&mut self, id: &str) {
        custom_docks::remove_custom_dock(&mut self.studio.custom_docks, id);
        if self.docks_live {
            self.hide_dock(DockTab::Custom(id.to_string()));
            prune_custom_tabs(&mut self.docks, &self.studio.custom_docks);
        }
        self.dock_host.unload(&id);
        self.persist_now();
    }

    fn custom_dock_dialog(&mut self, ui: &mut egui::Ui) {
        settings_kv_edit(ui, "Name", &mut self.custom_dock_name, "Dock name");
        ui.add_space(4.0);
        settings_kv_edit(ui, "URL", &mut self.custom_dock_url, "https://");
        ui.add_space(8.0);
        if ui.button("Save").clicked() {
            self.save_custom_dock();
        }
    }

    fn save_custom_dock(&mut self) {
        if let Some(id) = self.custom_dock_edit.clone() {
            if custom_docks::rename_custom_dock(
                &mut self.studio.custom_docks,
                &id,
                &self.custom_dock_name,
                &self.custom_dock_url,
            ) {
                self.dialog = Dialog::None;
                self.persist_now();
            }
            return;
        }
        if let Some(id) = custom_docks::add_custom_dock(
            &mut self.studio.custom_docks,
            &self.custom_dock_name,
            &self.custom_dock_url,
        ) {
            self.show_dock(DockTab::Custom(id));
            self.dialog = Dialog::None;
            self.persist_now();
        }
    }

    fn chatterbox_panel(&mut self, ui: &mut egui::Ui) {
        crate::chatterbox_app::draw_session(ui, &mut self.chatterbox, true);
    }

    fn custom_dock_panel(&mut self, ui: &mut egui::Ui, id: &str) {
        let Some(dock) = self
            .studio
            .custom_docks
            .iter()
            .find(|dock| dock.id == id)
            .cloned()
        else {
            ui.label("This custom dock was removed.");
            return;
        };
        ui.label(
            egui::RichText::new(clip_label(&dock.name, 36))
                .font(theme::semibold(16.0))
                .color(BONE),
        );
        ui.label(egui::RichText::new(&dock.url).color(MUTED).small());
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            if ui.button("Reload").clicked() {
                self.dock_host.request_reload(&dock.id);
            }
            if ui.button("Edit").clicked() {
                self.begin_edit_custom_dock(&dock);
            }
            if ui.button("Remove").clicked() {
                self.remove_custom_dock(&dock.id);
            }
            if ui
                .link(egui::RichText::new("Open outside").color(AMBER))
                .clicked()
            {
                if crate::dock_webview::launches_host_browser(
                    crate::dock_webview::open_kind_for_outside(),
                ) {
                    if let Err(err) = crate::open_url::open_http_url(&dock.url) {
                        self.toast = err;
                    }
                }
            }
        });
        ui.add_space(4.0);
        let rect = ui.available_rect_before_wrap();
        let size = egui::vec2(rect.width().max(8.0), rect.height().max(8.0));
        let (response, painter) = ui.allocate_painter(size, egui::Sense::click_and_drag());
        painter.rect_filled(response.rect, 0.0, PANEL);
        if let Some(image) = self.dock_host.snapshot(&dock.id) {
            let texture = ui.ctx().load_texture(
                format!("custom-dock-{}", dock.id),
                image,
                egui::TextureOptions::LINEAR,
            );
            painter.image(
                texture.id(),
                response.rect,
                egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
                Color32::WHITE,
            );
        } else if self.dock_host.uses_snapshot() {
            painter.text(
                response.rect.center(),
                egui::Align2::CENTER_CENTER,
                "Loading page...",
                egui::FontId::proportional(13.0),
                MUTED,
            );
        }
        if self.dock_host.uses_snapshot() {
            self.forward_custom_dock_pointer(ui, &dock.id, &response);
        } else if response.clicked() {
            self.dock_focus.click_inside(&dock.id);
        }
        self.dock_slots.push((
            dock.id.clone(),
            crate::dock_webview::DockRect {
                x: response.rect.min.x,
                y: response.rect.min.y,
                w: response.rect.width(),
                h: response.rect.height(),
            },
        ));
    }

    fn sync_dock_focus_from_pointer(&mut self, ui: &egui::Ui) {
        let pressed = ui.input(|input| input.pointer.any_pressed());
        if !pressed {
            return;
        }
        let Some(pos) = ui.input(|input| input.pointer.interact_pos()) else {
            self.dock_focus.click_outside();
            return;
        };
        let hit = self.dock_slots_prev.iter().any(|(_, rect)| {
            pos.x >= rect.x && pos.y >= rect.y && pos.x <= rect.x + rect.w && pos.y <= rect.y + rect.h
        });
        if !hit {
            self.dock_focus.click_outside();
        }
    }

    fn forward_custom_dock_pointer(
        &mut self,
        ui: &egui::Ui,
        id: &str,
        response: &egui::Response,
    ) {
        let hovered = response.hovered();
        let local = response.hover_pos().or(response.interact_pointer_pos()).map(|pos| {
            (pos.x - response.rect.min.x, pos.y - response.rect.min.y)
        });
        if response.clicked() || response.drag_started() || response.secondary_clicked() {
            self.dock_focus.click_inside(id);
            self.dock_host.focus_view(id);
        }
        let (moved, presses, scroll) = ui.input(|input| {
            let mut presses = Vec::new();
            for event in &input.events {
                if let egui::Event::PointerButton {
                    button, pressed, ..
                } = event
                {
                    let mapped = match button {
                        egui::PointerButton::Primary => crate::dock_webview::DockPointerButton::Left,
                        egui::PointerButton::Middle => crate::dock_webview::DockPointerButton::Middle,
                        egui::PointerButton::Secondary => {
                            crate::dock_webview::DockPointerButton::Right
                        }
                        _ => continue,
                    };
                    presses.push((mapped, *pressed));
                }
            }
            (
                input.pointer.delta() != egui::Vec2::ZERO,
                presses,
                (input.smooth_scroll_delta.x, input.smooth_scroll_delta.y),
            )
        });
        let plan = crate::dock_webview::dock_input_plan(
            hovered,
            false,
            local,
            moved,
            &presses,
            if hovered { scroll } else { (0.0, 0.0) },
            &[],
            &[],
        );
        for input in plan {
            match input {
                crate::dock_webview::DockInput::PointerMove { x, y } => {
                    self.dock_host.pointer_move(id, x, y);
                }
                crate::dock_webview::DockInput::PointerPress { x, y, button } => {
                    self.dock_focus.click_inside(id);
                    self.dock_host.pointer_press(id, x, y, button);
                }
                crate::dock_webview::DockInput::PointerRelease { x, y, button } => {
                    self.dock_host.pointer_release(id, x, y, button);
                }
                crate::dock_webview::DockInput::Scroll { x, y, dx, dy } => {
                    self.dock_host.scroll(id, x, y, dx, dy);
                }
                _ => {}
            }
        }
    }

    fn forward_focused_dock_keys(&mut self, ui: &egui::Ui) {
        let Some(id) = self.dock_focus.focused().map(str::to_string) else {
            return;
        };
        if !self.dock_host.uses_snapshot() {
            return;
        }
        let (text, keys) = ui.input(|input| {
            let mut text = Vec::new();
            let mut keys = Vec::new();
            for event in &input.events {
                match event {
                    egui::Event::Text(chunk) => text.push(chunk.clone()),
                    egui::Event::Key {
                        key,
                        pressed,
                        modifiers,
                        ..
                    } => {
                        if let Some(named) = crate::dock_webview::dock_named_key(*key) {
                            keys.push((named, *pressed, modifiers.ctrl || modifiers.command));
                        }
                    }
                    _ => {}
                }
            }
            (text, keys)
        });
        let plan = crate::dock_webview::dock_input_plan(
            false,
            true,
            None,
            false,
            &[],
            (0.0, 0.0),
            &text,
            &keys,
        );
        for input in plan {
            match input {
                crate::dock_webview::DockInput::Text(chunk) => {
                    self.dock_host.send_text(&id, &chunk);
                }
                crate::dock_webview::DockInput::Key { key, pressed, ctrl } => {
                    self.dock_host.send_key(&id, key, pressed, ctrl);
                }
                _ => {}
            }
        }
    }

    fn status_bar(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            let clock = chrono::Local::now().format("%H:%M:%S");
            ui.label(
                egui::RichText::new(clock.to_string())
                    .font(theme::mono(12.0))
                    .color(MUTED),
            );
            ui.separator();
            let state = if self.studio.live {
                "LIVE"
            } else if self.studio.recording {
                "REC"
            } else {
                "IDLE"
            };
            ui.label(
                egui::RichText::new(state)
                    .font(theme::mono(12.0))
                    .color(if self.studio.live { PRIMARY } else { BONE }),
            );
            let preview_label = if self.preview_fps < 1.0 {
                "preview —".to_string()
            } else {
                format!("preview {:.0} fps", self.preview_fps)
            };
            ui.label(
                egui::RichText::new(preview_label)
                    .font(theme::mono(12.0))
                    .color(MUTED),
            );
            ui.label(
                egui::RichText::new(format!("program {:.0} fps", self.program.fps()))
                    .font(theme::mono(12.0))
                    .color(MUTED),
            );
            if let Some(snap) = self.program.live_snapshot() {
                let frames = snap.frames;
                let fps = snap.fps;
                if frames == 0 || fps < 1.0 {
                    ui.label(
                        egui::RichText::new("encode starting")
                            .font(theme::mono(12.0))
                            .color(MUTED),
                    );
                } else {
                    ui.label(
                        egui::RichText::new(format!("encode {:.1} fps", fps))
                            .font(theme::mono(12.0))
                            .color(MUTED),
                    );
                    ui.label(
                        egui::RichText::new(format!("{frames} frames"))
                            .font(theme::mono(12.0))
                            .color(MUTED),
                    );
                }
                ui.label(
                    egui::RichText::new(format!("{} kbps", snap.kbps))
                        .font(theme::mono(12.0))
                        .color(MUTED),
                );
                if self.studio.dynamic_bitrate {
                    ui.label(
                        egui::RichText::new(snap.dynamic_state.clone())
                            .font(theme::mono(12.0))
                            .color(MUTED),
                    );
                }
            }
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.label(
                    egui::RichText::new(APP_NAME)
                        .font(theme::mono(11.0))
                        .color(MUTED),
                );
            });
        });
    }

    fn dialogs(&mut self, ui: &mut egui::Ui) {
        if self.dialog == Dialog::None {
            return;
        }
        let title = match self.dialog {
            Dialog::Properties => "Properties",
            Dialog::Filters => "Filters",
            Dialog::Settings => "Settings",
            Dialog::Help => "Help",
            Dialog::Wizard => "Setup",
            Dialog::Audio => "Microphone filters",
            Dialog::Account => "Account",
            Dialog::Chat => "Chat and TTS",
            Dialog::CustomDock => {
                if self.custom_dock_edit.is_some() {
                    "Edit Custom Dock"
                } else {
                    "Add Custom Dock"
                }
            }
            Dialog::None => "",
        };
        let screen = ui.ctx().content_rect();
        let stage_top = screen.top() + 60.0;
        let stage_bottom = screen.bottom() - 228.0 - 36.0;
        let settings = self.dialog == Dialog::Settings;
        let properties = self.dialog == Dialog::Properties;
        let account = self.dialog == Dialog::Account;
        let panel_h = if settings || properties {
            (screen.height() - 24.0).clamp(420.0, 900.0)
        } else if account {
            (screen.height() - 48.0).clamp(480.0, 640.0)
        } else {
            (stage_bottom - stage_top - 8.0).clamp(200.0, 320.0)
        };
        let panel_w = if settings {
            760.0
        } else if properties {
            520.0
        } else if account {
            460.0
        } else {
            420.0
        };
        let panel_pos = if properties {
            Pos2::new(
                (screen.right() - panel_w - 16.0).max(16.0),
                (screen.center().y - panel_h * 0.5).max(16.0),
            )
        } else {
            Pos2::new(
                screen.center().x - panel_w * 0.5,
                if settings || account {
                    (screen.center().y - panel_h * 0.5).max(16.0)
                } else {
                    ((stage_top + stage_bottom) * 0.5 - panel_h * 0.5).max(stage_top)
                },
            )
        };
        let mut close = false;
        ui.ctx().all_styles_mut(|style| style.animation_time = 0.0);
        if dialog_dims_studio(self.dialog) {
            let backdrop = ui.ctx().layer_painter(egui::LayerId::new(
                dialog_backdrop_order(),
                egui::Id::unique("studio-dialog-backdrop"),
            ));
            backdrop.rect_filled(screen, 0.0, Color32::from_black_alpha(150));
        }
        egui::Area::new(egui::Id::unique("studio-dialog"))
            .order(dialog_panel_order())
            .fixed_pos(panel_pos)
            .show(ui.ctx(), |ui| {
                egui::Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(18.0)
                    .corner_radius(12.0)
                    .show(ui, |ui| {
                        ui.set_width(panel_w - 32.0);
                        ui.set_max_height(panel_h - 32.0);
                        ui.label(
                            egui::RichText::new(title)
                                .font(theme::semibold(18.0))
                                .color(BONE),
                        );
                        ui.add_space(8.0);
                        egui::ScrollArea::vertical()
                            .max_height((panel_h - 78.0).max(80.0))
                            .auto_shrink([false, true])
                            .show(ui, |ui| {
                                self.dialog_body(ui);
                            });
                        ui.add_space(8.0);
                        if ui.button("Close").clicked() {
                            close = true;
                        }
                    });
            });
        if close {
            if self.dialog == Dialog::Wizard {
                self.studio.wizard_done = true;
            }
            self.dialog = Dialog::None;
        }
    }

    fn drop_custom_destination(&mut self, id: &str) {
        let ids: Vec<String> = self
            .studio
            .destinations
            .iter()
            .map(|dest| dest.id.clone())
            .collect();
        if !self.studio.remove_custom_destination(id) {
            return;
        }
        let _ = account::remove_stream_key(&self.profile, id);
        self.dest_delete_confirm = None;
        self.key_dest = destination_after_delete(&ids, id, &self.key_dest);
        self.settings_keys = account::load_stream_keys(&self.profile);
        self.load_stream_draft();
        self.persist_now();
    }

    fn refresh_chat_readers(&mut self) {
        let previous = self.chat.snapshot();
        let spoken = self.spoken;
        self.chat.stop();
        let session = account::load_session(&self.profile);
        self.chat = ChatHub::start(
            account::ACCOUNT_ORIGIN.into(),
            session,
            &self.studio.destinations,
        );
        for line in previous {
            self.chat.push(line);
        }
        self.spoken = spoken.min(self.chat.snapshot().len());
        self.studio.chat = self.chat.snapshot();
    }

    fn resync_linked_platforms(&mut self) {
        let order: Vec<String> = self
            .studio
            .destinations
            .iter()
            .map(|dest| dest.id.clone())
            .collect();
        let custom: Vec<(String, String, bool, String)> = self
            .studio
            .destinations
            .iter()
            .filter(|dest| dest.custom)
            .map(|dest| {
                (
                    dest.id.clone(),
                    dest.label.clone(),
                    dest.enabled,
                    dest.server.clone(),
                )
            })
            .collect();
        let saved_keys = account::load_stream_key_records(&self.profile);
        if self.account.signed_in {
            let _ = account::refresh_platform_tokens(&self.profile, account::ACCOUNT_ORIGIN);
        }
        self.account = account::restore(&self.profile, account::ACCOUNT_ORIGIN);
        let report = crate::ingest::sync_signed_in(&self.profile, account::ACCOUNT_ORIGIN, false);
        crate::ingest::reload_destination_servers(&self.profile, &mut self.studio);
        self.restore_custom_destinations(&custom);
        self.restore_destination_order(&order);
        self.restore_saved_stream_keys(&saved_keys);
        self.mark_saved_stream_keys();
        self.refresh_chat_readers();
        self.settings_keys = account::load_stream_keys(&self.profile);
        self.settings_session = account::load_session(&self.profile);
        self.load_stream_draft();
        if self.account.signed_in {
            self.studio.account_name = self.account.name.clone();
            self.sync_alert_style();
        }
        self.account.note = crate::ingest::updated_keys_notice(&report.filled);
        if !report.needs_reauth.is_empty() {
            self.account.note = format!(
                "{} Reconnect {} to grant stream-key access.",
                self.account.note,
                report.needs_reauth.join(", ")
            );
        }
        self.key_note = self.account.note.clone();
        self.dirty = true;
        self.persist_now();
    }

    fn restore_destination_order(&mut self, order: &[String]) {
        if order.is_empty() {
            return;
        }
        let mut remaining = std::mem::take(&mut self.studio.destinations);
        let mut restored = Vec::with_capacity(remaining.len());
        for id in order {
            if let Some(index) = remaining.iter().position(|dest| dest.id == *id) {
                restored.push(remaining.remove(index));
            }
        }
        restored.append(&mut remaining);
        self.studio.destinations = restored;
    }

    fn restore_custom_destinations(&mut self, custom: &[(String, String, bool, String)]) {
        for (id, label, enabled, server) in custom {
            if let Some(dest) = self
                .studio
                .destinations
                .iter_mut()
                .find(|dest| dest.id == *id)
            {
                dest.label = label.clone();
                dest.enabled = *enabled;
                dest.custom = true;
                if dest.server.trim().is_empty() && !server.trim().is_empty() {
                    dest.server = server.clone();
                }
            } else {
                self.studio.destinations.push(crate::model::Destination {
                    id: id.clone(),
                    label: label.clone(),
                    enabled: *enabled,
                    custom: true,
                    server: server.clone(),
                    key_hint: String::new(),
                });
            }
        }
    }

    fn restore_saved_stream_keys(
        &self,
        saved: &std::collections::HashMap<String, account::StreamKeyRecord>,
    ) {
        let current = account::load_stream_key_records(&self.profile);
        for (dest, row) in saved {
            if row.key.trim().is_empty() {
                continue;
            }
            let missing = current
                .get(dest)
                .map(|now| now.key.trim().is_empty())
                .unwrap_or(true);
            if missing {
                let _ = account::save_stream_key_with_source(
                    &self.profile,
                    dest,
                    &row.server,
                    &row.key,
                    if row.source.trim().is_empty() {
                        "manual"
                    } else {
                        &row.source
                    },
                );
            }
        }
    }

    fn open_settings(&mut self) {
        self.dialog = Dialog::Settings;
        self.cache_settings_state();
        if !self.studio.destinations.iter().any(|dest| dest.id == self.key_dest) {
            self.key_dest = self
                .studio
                .destinations
                .iter()
                .find(|dest| dest.enabled)
                .or_else(|| self.studio.destinations.first())
                .map(|dest| dest.id.clone())
                .unwrap_or_default();
        }
        self.load_stream_draft();
    }

    fn cache_settings_state(&mut self) {
        self.settings_keys = account::load_stream_keys(&self.profile);
        self.settings_session = account::load_session(&self.profile);
        self.refresh_devices();
        self.cameras = capture::list_v4l2();
    }

    fn load_stream_draft(&mut self) {
        let stored = self.settings_keys.get(&self.key_dest);
        let dest_server = self
            .studio
            .destinations
            .iter()
            .find(|dest| dest.id == self.key_dest)
            .map(|dest| dest.server.clone())
            .unwrap_or_default();
        self.key_server = if !dest_server.is_empty() {
            dest_server
        } else if let Some(row) = stored.filter(|row| !row.server.is_empty()) {
            row.server.clone()
        } else {
            crate::sinks::default_server(&self.key_dest).to_string()
        };
        self.key_secret.clear();
        self.show_stream_key = false;
        if stored.is_some_and(|row| !row.key.is_empty()) {
            let label = crate::sinks::sink_by_id(&self.key_dest)
                .map(|sink| sink.label.to_string())
                .unwrap_or_else(|| self.key_dest.clone());
            self.key_note = format!("Key saved for {label}.");
        }
    }

    fn busy_output(&self) -> bool {
        self.studio.live || self.studio.recording
    }

    fn apply_output_bitrate_default(&mut self, prev_size: &str, prev_fps: u32) {
        self.studio.output_size =
            crate::encode::normalize_output_size(&self.studio.output_size).into();
        self.studio.output_fps = crate::encode::normalize_output_fps(self.studio.output_fps);
        if self.studio.output_size != prev_size || self.studio.output_fps != prev_fps {
            self.studio.video_kbps = crate::dynamic_bitrate::clamp_target(
                crate::encode::default_video_kbps(&self.studio.output_size, self.studio.output_fps),
            );
            if !self.studio.live {
                self.studio.active_video_kbps = self.studio.video_kbps;
            }
        }
    }

    fn settings_body(&mut self, ui: &mut egui::Ui) {
        if self.busy_output() {
            ui.label(
                egui::RichText::new(
                    "Streaming or recording is running. Output, video, sample rate, and recording folder changes apply the next time you start.",
                )
                .color(AMBER),
            );
        }
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.set_width(156.0);
                for section in [
                    "Stream",
                    "Output",
                    "Audio",
                    "Video",
                    "Recording",
                    "Keybinds",
                    "Docks",
                    "Voice Commands",
                    "Advanced / Bot Control",
                    "Updates",
                ] {
                    let selected = self.settings_section == section
                        || (section == "Advanced / Bot Control"
                            && matches!(
                                self.settings_section.as_str(),
                                "Bot Control" | "Bot Control / MCP" | "Advanced / Bot Control"
                            ));
                    if ui.selectable_label(selected, section).clicked() {
                        self.settings_section = section.into();
                        if section == "Stream" {
                            self.load_stream_draft();
                        }
                        if section == "Audio" || section == "Voice Commands" {
                            self.refresh_devices();
                        }
                        if section == "Video" {
                            self.cameras = capture::list_v4l2();
                        }
                    }
                }
                ui.add_space(10.0);
                settings_kv(ui, "Version", env!("CARGO_PKG_VERSION"));
            });
            ui.separator();
            ui.vertical(|ui| {
                ui.set_min_width(500.0);
                match self.settings_section.as_str() {
                    "Output" => self.settings_output(ui),
                    "Audio" => self.settings_audio(ui),
                    "Video" => self.settings_video(ui),
                    "Recording" => self.settings_recording(ui),
                    "Hotkeys" | "Keybinds" => self.settings_keybinds(ui),
                    "Updates" => self.settings_updates(ui),
                    "Docks" => self.settings_docks(ui),
                    "Voice Commands" => self.settings_voice(ui),
                    "Bot Control" | "Bot Control / MCP" | "Advanced / Bot Control" => {
                        self.settings_mcp(ui)
                    }
                    _ => self.settings_stream(ui),
                }
            });
        });
    }

    fn settings_stream(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "STREAM");
        ui.label(
            egui::RichText::new("Server URL and stream key stay on this computer. The studio file never stores the key.")
                .color(MUTED)
                .small(),
        );
        let keys = self.settings_keys.clone();
        let rows: Vec<(usize, String, String, bool)> = self
            .studio
            .destinations
            .iter()
            .enumerate()
            .map(|(index, dest)| {
                (
                    index,
                    dest.id.clone(),
                    dest.label.clone(),
                    dest.id.starts_with("custom"),
                )
            })
            .collect();
        let mut move_dest: Option<(usize, isize)> = None;
        let mut ask_delete: Option<String> = None;
        let mut delete_dest: Option<String> = None;
        for (index, id, label, custom) in rows {
            ui.push_id(&id, |ui| {
                ui.horizontal(|ui| {
                    if ui.selectable_label(self.key_dest == id, &label).clicked() {
                        self.key_dest = id.clone();
                        self.load_stream_draft();
                    }
                    let saved = keys.get(&id).is_some_and(|row| !row.key.is_empty());
                    ui.label(
                        egui::RichText::new(if saved { "Saved" } else { "Not saved" })
                            .color(if saved { BONE } else { AMBER })
                            .small(),
                    );
                    if ui.small_button("Up").clicked() {
                        move_dest = Some((index, -1));
                    }
                    if ui.small_button("Down").clicked() {
                        move_dest = Some((index, 1));
                    }
                    if custom {
                        let confirming = self.dest_delete_confirm.as_deref() == Some(id.as_str());
                        let delete_label = if confirming { "Confirm delete" } else { "Delete" };
                        if ui
                            .add_sized(
                                [112.0, 20.0],
                                egui::Button::new(egui::RichText::new(delete_label).small()),
                            )
                            .clicked()
                        {
                            if confirming {
                                delete_dest = Some(id.clone());
                            } else {
                                ask_delete = Some(id.clone());
                            }
                        }
                    }
                });
            });
        }
        if let Some((index, dir)) = move_dest {
            if self.studio.move_destination(index, dir).is_some() {
                self.persist_now();
            }
        }
        if let Some(id) = ask_delete {
            self.dest_delete_confirm = Some(id);
        }
        if let Some(id) = delete_dest {
            self.drop_custom_destination(&id);
        }
        if ui.button("Re-sync").clicked() {
            self.resync_linked_platforms();
        }
        ui.label("On sign-in and Re-sync, a key the website provides replaces a different local key for that destination. Rumble and Rumble Studio stay separate. The previous stream-keys.json is saved to stream-keys.backup.json first. If the website provides no key for a destination, the local key stays.");
        ui.add_space(8.0);
        ui.label("Server");
        ui.add(
            egui::TextEdit::singleline(&mut self.key_server)
                .desired_width(ui.available_width())
                .hint_text("rtmp:// or rtmps://"),
        );
        if self.key_dest == "rumble" || self.key_dest == "rumble-studio" {
            ui.label(
                egui::RichText::new(
                    "If you only have a Rumble stream key, the server starts as rtmp://rtmp.rumble.com/live. Paste the URL from Rumble Studio or your static key if that address does not connect.",
                )
                .color(MUTED)
                .small(),
            );
        }
        ui.label("Stream key");
        ui.horizontal(|ui| {
            let edit = egui::TextEdit::singleline(&mut self.key_secret)
                .desired_width((ui.available_width() - 70.0).max(120.0))
                .password(!self.show_stream_key)
                .hint_text("Stream key");
            ui.add(edit);
            if ui
                .button(if self.show_stream_key { "Hide" } else { "Show" })
                .clicked()
            {
                self.show_stream_key = !self.show_stream_key;
            }
        });
        if ui.button("Save").clicked() {
            let mut server = self.key_server.trim().to_string();
            if server.is_empty() {
                server = crate::sinks::default_server(&self.key_dest).to_string();
                self.key_server = server.clone();
            }
            let key = self.key_secret.trim().to_string();
            if key.is_empty() {
                self.key_note = "Enter a stream key before saving.".into();
            } else if server.is_empty() {
                self.key_note = "Enter a server URL before saving.".into();
            } else {
                match account::save_stream_key(&self.profile, &self.key_dest, &server, &key) {
                    Ok(()) => {
                        if let Some(dest) = self
                            .studio
                            .destinations
                            .iter_mut()
                            .find(|dest| dest.id == self.key_dest)
                        {
                            dest.server = server;
                        }
                        self.key_secret.clear();
                        let label = self
                            .studio
                            .destinations
                            .iter()
                            .find(|dest| dest.id == self.key_dest)
                            .map(|dest| dest.label.clone())
                            .unwrap_or_else(|| self.key_dest.clone());
                        self.key_note = format!("Key saved for {label}.");
                        self.settings_keys = account::load_stream_keys(&self.profile);
                        self.dirty = true;
                        self.persist_now();
                    }
                    Err(err) => self.key_note = crate::redact::redact(&err.to_string()),
                }
            }
        }
        if !self.key_note.is_empty() {
            ui.label(&self.key_note);
        }
    }

    fn settings_output(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "OUTPUT");
        let busy = self.busy_output();
        if busy {
            ui.label(
                egui::RichText::new("Stop streaming or recording to change output settings.")
                    .color(AMBER),
            );
        }
        ui.add_enabled_ui(!busy, |ui| {
            let prev_size = self.studio.output_size.clone();
            let prev_fps = self.studio.output_fps;
            ui.horizontal(|ui| {
                ui.label("Resolution");
                ui.selectable_value(&mut self.studio.output_size, "720p".into(), "1280×720");
                ui.selectable_value(&mut self.studio.output_size, "1080p".into(), "1920×1080");
                ui.selectable_value(&mut self.studio.output_size, "1440p".into(), "2560×1440");
            });
            ui.horizontal(|ui| {
                ui.label("FPS");
                ui.selectable_value(&mut self.studio.output_fps, 30, "30");
                ui.selectable_value(&mut self.studio.output_fps, 60, "60");
            });
            self.apply_output_bitrate_default(&prev_size, prev_fps);
            ui.horizontal(|ui| {
                ui.label("Bitrate");
                ui.add(
                    egui::DragValue::new(&mut self.studio.video_kbps)
                        .range(1000..=crate::dynamic_bitrate::MAX_TARGET_KBPS)
                        .suffix(" kbps"),
                );
            });
        });
        ui.checkbox(&mut self.studio.dynamic_bitrate, "Auto / Dynamic Bitrate");
        ui.label(
            egui::RichText::new(
                "Dynamically change bitrate to manage congestion. While streaming, the encode steps down toward 900 kbps when upload dips, then ramps back to the target.",
            )
            .color(MUTED)
            .small(),
        );
        ui.add_enabled_ui(!busy, |ui| {
            ui.horizontal(|ui| {
                ui.label("Keyframe interval");
                ui.add(
                    egui::DragValue::new(&mut self.studio.keyframe_sec)
                        .range(1..=10)
                        .suffix(" s"),
                );
            });
            ui.label("Encoder");
            ui.horizontal(|ui| {
                ui.selectable_value(&mut self.studio.encoder, "auto".into(), "Hardware auto");
                ui.selectable_value(&mut self.studio.encoder, "h264_nvenc".into(), "NVENC");
                ui.selectable_value(&mut self.studio.encoder, "h264_vaapi".into(), "VAAPI");
                ui.selectable_value(&mut self.studio.encoder, "libx264".into(), "Software x264");
            });
            let software = self.studio.encoder == "libx264";
            if software != self.studio.software_encode {
                self.studio.software_encode = software;
                self.studio.software_encode_explicit = true;
            }
        });
        self.encoder_name =
            crate::encode::pick_encoder_choice(self.studio.software_encode, &self.studio.encoder);
        ui.label(format!("Encoder in use: {}", self.encoder_name));
        if !self.encoder_note.is_empty() {
            ui.label(egui::RichText::new(&self.encoder_note).color(MUTED).small());
        }
        ui.label(
            egui::RichText::new("Hardware is the default. A chosen encoder that does not open falls back to the next one that does.")
                .color(MUTED)
                .small(),
        );
    }

    fn settings_audio(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "AUDIO");
        let before = self.studio.window_audio;
        check(ui, &mut self.studio.window_audio, "Isolate window audio");
        if self.studio.window_audio != before {
            self.dirty = true;
        }
        ui.label(
            egui::RichText::new(
                "When a window is captured, Window audio takes only that app. Desktop audio stays silent so background apps never leak.",
            )
            .color(MUTED)
            .small(),
        );
        let ids: Vec<(String, String, String)> = self
            .studio
            .mixer
            .iter()
            .filter(|strip| strip.captures_audio())
            .map(|strip| {
                (
                    strip.id.clone(),
                    strip.label.clone(),
                    strip.kind_name().to_string(),
                )
            })
            .collect();
        for (id, label, kind) in ids {
            ui.label(egui::RichText::new(label).color(BONE).small());
            if kind == "app" || kind == "window" {
                continue;
            }
            let devices = if kind == "desktop" {
                self.desktop_devices.clone()
            } else {
                self.mic_devices.clone()
            };
            if let Some(strip) = self.studio.mixer.iter_mut().find(|strip| strip.id == id) {
                let mut device = strip.device.clone();
                if device_dropdown(ui, &format!("settings-{id}"), &mut device, &devices, || {}) {
                    strip.device = device;
                }
            }
        }
        let busy = self.busy_output();
        if busy {
            ui.label(
                egui::RichText::new(
                    "Stop streaming or recording to change sample rate or channels.",
                )
                .color(AMBER),
            );
        }
        ui.add_enabled_ui(!busy, |ui| {
            ui.horizontal(|ui| {
                ui.label("Sample rate");
                ui.selectable_value(&mut self.studio.sample_rate, 48000, "48 kHz");
                ui.selectable_value(&mut self.studio.sample_rate, 44100, "44.1 kHz");
            });
            ui.label(
                egui::RichText::new(
                    "Capture stays at 48 kHz. The encode writes the sample rate selected here.",
                )
                .color(MUTED)
                .small(),
            );
            ui.horizontal(|ui| {
                ui.label("Channels");
                ui.selectable_value(&mut self.studio.audio_channels, 2, "Stereo");
                ui.selectable_value(&mut self.studio.audio_channels, 1, "Mono");
            });
        });
        ui.label("Track 1 carries the mixed program audio.");
    }

    fn settings_video(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "VIDEO");
        ui.label("Canvas  1280×720");
        ui.label(
            egui::RichText::new(
                "Sources are placed on the 1280×720 canvas. The stream composites at the output size.",
            )
            .color(MUTED)
            .small(),
        );
        let busy = self.busy_output();
        if busy {
            ui.label(
                egui::RichText::new(
                    "Stop streaming or recording to change the output resolution or downscale.",
                )
                .color(AMBER),
            );
        }
        ui.add_enabled_ui(!busy, |ui| {
            let prev_size = self.studio.output_size.clone();
            let prev_fps = self.studio.output_fps;
            ui.horizontal(|ui| {
                ui.label("Output");
                ui.selectable_value(&mut self.studio.output_size, "720p".into(), "1280×720");
                ui.selectable_value(&mut self.studio.output_size, "1080p".into(), "1920×1080");
                ui.selectable_value(&mut self.studio.output_size, "1440p".into(), "2560×1440");
            });
            self.apply_output_bitrate_default(&prev_size, prev_fps);
            ui.horizontal(|ui| {
                ui.label("Downscale");
                ui.selectable_value(&mut self.studio.downscale, "bilinear".into(), "Bilinear");
                ui.selectable_value(&mut self.studio.downscale, "lanczos".into(), "Lanczos");
            });
        });
        ui.label("1080p and 1440p composite the scene at the output size.");
    }

    fn settings_recording(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "RECORDING");
        let busy = self.studio.recording;
        if busy {
            ui.label(
                egui::RichText::new("Stop recording to change the folder or format.").color(AMBER),
            );
        }
        ui.label("Folder");
        ui.add_enabled_ui(!busy, |ui| {
            ui.horizontal(|ui| {
                ui.add(
                    egui::TextEdit::singleline(&mut self.studio.recording_dir)
                        .desired_width((ui.available_width() - 80.0).max(160.0))
                        .hint_text("Profile recordings folder"),
                );
                if ui.button("Browse").clicked() {
                    if let Some(path) = browse_folder() {
                        self.studio.recording_dir = path;
                    }
                }
            });
            ui.horizontal(|ui| {
                ui.label("Format");
                ui.selectable_value(&mut self.studio.recording_format, "mkv".into(), "MKV");
                ui.selectable_value(&mut self.studio.recording_format, "mp4".into(), "MP4");
            });
        });
        ui.label("Replay clip length");
        ui.horizontal(|ui| {
            for seconds in [15_u32, 30, 60] {
                if ui
                    .selectable_label(self.studio.clip_seconds == seconds, format!("{seconds}s"))
                    .clicked()
                {
                    self.studio.clip_seconds = seconds;
                    if let Some(replay) = &self.replay {
                        replay.set_seconds(seconds);
                    }
                }
            }
        });
    }

    fn settings_keybinds(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "KEYBINDS");
        ui.label(
            egui::RichText::new(
                "Numpad 1-8 are mapped by default. Click a key, then press a new key to rebind.",
            )
            .color(MUTED)
            .small(),
        );
        keybinds::ensure_defaults(&mut self.studio.keybinds);
        let rows = self.studio.keybinds.clone();
        for bind in rows {
            ui.horizontal(|ui| {
                ui.label(egui::RichText::new(keybinds::action_label(&bind.action)).color(BONE));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    let listening = self.keybind_listen.as_deref() == Some(bind.action.as_str());
                    let label = if listening {
                        "Press a key".to_string()
                    } else {
                        keybinds::key_label(&bind.key)
                    };
                    if ui.button(label).clicked() {
                        self.keybind_listen = Some(bind.action.clone());
                    }
                });
            });
        }
        ui.add_space(8.0);
        if ui.button("Reset Numpad defaults").clicked() {
            self.studio.keybinds = keybinds::default_keybinds();
            self.studio.clip_hotkey = "F8".into();
            self.keybind_listen = None;
            self.persist_now();
        }
        ui.label("Arrow keys nudge the selected source. Shift moves by 10 pixels.");
    }

    fn settings_docks(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "CUSTOM DOCKS");
        ui.label(
            egui::RichText::new("Add a named dock with a URL. The page loads inside this studio.")
                .color(MUTED)
                .small(),
        );
        if ui.button("Add Custom Dock…").clicked() {
            self.custom_dock_edit = None;
            self.custom_dock_name.clear();
            self.custom_dock_url.clear();
            self.dialog = Dialog::CustomDock;
        }
        let docks = self.studio.custom_docks.clone();
        for dock in docks {
            ui.horizontal(|ui| {
                ui.label(clip_label(&dock.name, 18));
                ui.add(
                    egui::Label::new(
                        egui::RichText::new(clip_label(&dock.url, 36))
                            .color(MUTED)
                            .small(),
                    )
                    .truncate(),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.button("Remove").clicked() {
                        self.remove_custom_dock(&dock.id);
                    }
                    if ui.button("Edit").clicked() {
                        self.begin_edit_custom_dock(&dock);
                    }
                });
            });
        }
    }

    fn settings_mcp(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "ADVANCED / BOT CONTROL");
        ui.label(
            egui::RichText::new("A local bot can talk to this studio on 127.0.0.1. The token stays in this profile and is never packed into the app.")
                .color(MUTED)
                .small(),
        );
        ui.horizontal(|ui| {
            ui.label("Enable");
            let mut enabled = self.studio.mcp_enabled;
            switch(ui, &mut enabled);
            if enabled != self.studio.mcp_enabled {
                self.studio.mcp_enabled = enabled;
                self.sync_mcp_server();
                self.persist_now();
            }
        });
        ui.horizontal(|ui| {
            ui.label("Port");
            let mut port = self.studio.mcp_port as i32;
            if ui
                .add(egui::DragValue::new(&mut port).range(1..=65535).speed(1.0))
                .changed()
            {
                self.studio.mcp_port = port as u16;
                if self.studio.mcp_enabled {
                    self.sync_mcp_server();
                }
                self.dirty = true;
            }
        });
        let listening = self.mcp_server.as_ref().map(|server| server.port());
        ui.horizontal(|ui| {
            ui.label("Status");
            ui.label(
                egui::RichText::new(mcp_server::status_line(listening))
                    .font(theme::mono(12.0))
                    .color(if listening.is_some() { BONE } else { MUTED }),
            );
        });
        if !self.mcp_note.is_empty() {
            ui.label(egui::RichText::new(&self.mcp_note).color(AMBER).small());
        }
        ui.horizontal(|ui| {
            ui.label("Token");
            ui.label(
                egui::RichText::new(mask_token(&self.mcp_token))
                    .font(theme::mono(12.0))
                    .color(MUTED),
            );
        });
        ui.horizontal(|ui| {
            if ui.button("Copy Token").clicked() {
                ui.ctx().copy_text(self.mcp_token.clone());
                self.toast = "MCP token copied.".into();
            }
            if ui.button("Copy MCP JSON").clicked() {
                let port = self
                    .mcp_server
                    .as_ref()
                    .map(|server| server.port())
                    .unwrap_or(self.studio.mcp_port);
                ui.ctx()
                    .copy_text(mcp_server::mcp_json(port, &self.mcp_token));
                self.toast = "MCP JSON copied.".into();
            }
            if ui.button("Regenerate").clicked() {
                self.rotate_bot_token();
            }
        });
        ui.horizontal(|ui| {
            ui.label("Permission");
            let current = McpTier::parse(&self.studio.mcp_tier);
            for tier in [McpTier::ReadOnly, McpTier::Live, McpTier::Full] {
                if ui.selectable_label(current == tier, tier.label()).clicked() {
                    self.studio.mcp_tier = tier.as_str().into();
                    if let Some(server) = &self.mcp_server {
                        server.set_tier(tier);
                    }
                    self.persist_now();
                }
            }
        });
        ui.label(
            egui::RichText::new("Read-only lists studio state. Live control can change scenes, sources, mixer, title, clips, and docks. Full control can also start or stop streaming and recording.")
                .color(MUTED)
                .small(),
        );
        ui.add_space(8.0);
        ui.label(
            egui::RichText::new("Voice Commands lives in its own Settings section. A connected bot can poll spoken requests with get_voice_commands.")
                .color(MUTED)
                .small(),
        );
    }

    fn settings_voice(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "VOICE COMMANDS");
        ui.label(
            egui::RichText::new("A local mic listener. Speech stays on this computer. The offline Whisper tiny model runs on CPU only after you speak.")
                .color(MUTED)
                .small(),
        );
        ui.horizontal(|ui| {
            ui.label("Enable");
            let mut enabled = self.studio.voice_enabled;
            switch(ui, &mut enabled);
            if enabled != self.studio.voice_enabled {
                self.studio.voice_enabled = enabled;
                self.sync_voice_listener();
                self.persist_now();
            }
        });
        ui.label(egui::RichText::new("Microphone").color(BONE).small());
        let devices = self.mic_devices.clone();
        let mut device = self.studio.voice_device.clone();
        if device_dropdown(ui, "settings-voice-mic", &mut device, &devices, || {}) {
            self.studio.voice_device = device;
            self.sync_voice_listener();
            self.persist_now();
        }
        ui.horizontal(|ui| {
            ui.label("Wake phrase");
            let mut wake_on = self.studio.voice_wake_enabled;
            switch(ui, &mut wake_on);
            if wake_on != self.studio.voice_wake_enabled {
                self.studio.voice_wake_enabled = wake_on;
                self.sync_voice_listener();
                self.persist_now();
            }
        });
        let mut phrase = self.studio.voice_wake_phrase.clone();
        settings_kv_edit(ui, "Phrase", &mut phrase, "hey studio");
        if phrase != self.studio.voice_wake_phrase {
            self.studio.voice_wake_phrase = phrase;
            self.studio.adopt_voice();
            self.sync_voice_listener();
            self.dirty = true;
        }
        let hot_before = self.studio.voice_hot_phrases;
        ui.checkbox(
            &mut self.studio.voice_hot_phrases,
            "Allow hot-phrases such as clip it without the wake word",
        );
        let stream_before = self.studio.voice_allow_stream_commands;
        ui.checkbox(
            &mut self.studio.voice_allow_stream_commands,
            "Allow start/stop streaming by voice without confirmation",
        );
        if hot_before != self.studio.voice_hot_phrases
            || stream_before != self.studio.voice_allow_stream_commands
        {
            self.sync_voice_listener();
            self.dirty = true;
        }
        ui.label(
            egui::RichText::new("Start and stop streaming wait for a spoken confirm unless that box is on. An accidental phrase should not kill a live stream.")
                .color(MUTED)
                .small(),
        );
        ui.horizontal(|ui| {
            ui.label("Status");
            ui.label(
                egui::RichText::new(self.voice_status_line())
                    .font(theme::mono(12.0))
                    .color(if self.studio.voice_enabled {
                        BONE
                    } else {
                        MUTED
                    }),
            );
        });
        if !self.studio.voice_last_command.is_empty() {
            settings_kv(ui, "Last command", &self.studio.voice_last_command);
        }
        if !self.studio.voice_last_transcript.is_empty() {
            settings_kv(ui, "Last transcript", &self.studio.voice_last_transcript);
        }
        if let Some(listener) = &self.voice {
            let note = listener.note();
            if !note.is_empty() {
                ui.label(egui::RichText::new(note).color(MUTED).small());
            }
        }
        ui.add_space(6.0);
        ui.label(egui::RichText::new("Built-in commands").color(BONE).small());
        for command in voice::BUILTIN_COMMANDS {
            ui.label(egui::RichText::new(*command).color(MUTED).small());
        }
        ui.label(
            egui::RichText::new(format!(
                "Offline backend: {}. Bundled in the AppImage. CPU only.",
                crate::whisper::BACKEND_NAME
            ))
            .color(MUTED)
            .small(),
        );
    }

    fn settings_updates(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "UPDATES");
        settings_kv(ui, "Version", env!("CARGO_PKG_VERSION"));
        ui.label(
            egui::RichText::new("A studio update is offered only after a studio release is published. This page does not publish one.")
                .color(MUTED)
                .small(),
        );
        self.update_controls(ui);
    }

    fn properties_body(&mut self, ui: &mut egui::Ui) {
        let Some(index) = self.selected_source else {
            ui.label("Select a source.");
            return;
        };
        let Some(kind) = self.studio.preview().sources.get(index).map(|src| src.kind) else {
            ui.label("Select a source.");
            return;
        };
        let status = match kind {
            SourceKind::Camera | SourceKind::Capture => self.media.camera_status(),
            SourceKind::Screen | SourceKind::Window | SourceKind::Game => {
                self.media.capture_status(kind)
            }
            _ => String::new(),
        };
        let widgets: Vec<(String, String)> = self
            .widgets
            .iter()
            .map(|widget| (widget.name.clone(), widget.url.clone()))
            .collect();
        let source_id = self.studio.preview().sources[index].id.clone();
        let playing = self.media.media_playing(&source_id);
        let cameras = self.cameras.clone();
        let window_audio = self.studio.window_audio;
        let actions = {
            let src = &mut self.studio.preview_mut().sources[index];
            crate::source_props::show(
                ui,
                src,
                &crate::source_props::PropsView {
                    status: &status,
                    cameras: &cameras,
                    widgets: &widgets,
                    media_playing: playing,
                    window_audio,
                },
            )
        };
        self.apply_source_actions(index, actions);
    }

    fn apply_source_actions(
        &mut self,
        index: usize,
        actions: Vec<crate::source_props::SourceAction>,
    ) {
        use crate::source_props::SourceAction;
        let mut dirty = false;
        for action in actions {
            match action {
                SourceAction::Changed => dirty = true,
                SourceAction::ReselectCapture(side) => {
                    self.media.reselect(side);
                    self.media.sync(&self.studio);
                }
                SourceAction::StopCapture(side) => self.media.stop_capture(side),
                SourceAction::RefreshCameras => {
                    self.cameras = capture::list_v4l2();
                }
                SourceAction::BrowseFile { source_id, filter } => {
                    self.start_browse(source_id, filter)
                }
                SourceAction::ClearFile(id) => {
                    if let Some(src) = self
                        .studio
                        .preview_mut()
                        .sources
                        .iter_mut()
                        .find(|src| src.id == id)
                    {
                        src.url.clear();
                    }
                    self.media.clear_file(&id);
                    dirty = true;
                }
                SourceAction::ReloadBrowser(id) => self.media.reload_browser(&id),
                SourceAction::MediaPlay(id) => self.media.media_play(&id),
                SourceAction::MediaPause(id) => self.media.media_pause(&id),
                SourceAction::MediaRestart(id) => self.media.media_restart(&id),
                SourceAction::FitToCanvas => {
                    if let Some(src) = self.studio.preview_mut().sources.get_mut(index) {
                        crate::source_props::fit_to_canvas(src);
                    }
                    dirty = true;
                }
                SourceAction::ResetTransform => {
                    if let Some(src) = self.studio.preview_mut().sources.get_mut(index) {
                        crate::source_props::reset_transform(src);
                    }
                    dirty = true;
                }
                SourceAction::SetWindowAudio(on) => {
                    self.studio.window_audio = on;
                    dirty = true;
                }
            }
        }
        if dirty {
            self.persist_now();
            self.media.sync(&self.studio);
        }
    }

    fn start_browse(&mut self, source_id: String, filter: crate::source_props::FileFilter) {
        let (tx, rx) = mpsc::channel();
        self.browse_rx = Some(rx);
        thread_browse(source_id, filter, tx);
    }

    fn finish_browse(&mut self) {
        let Some(rx) = &self.browse_rx else { return };
        let Ok((id, path)) = rx.try_recv() else {
            return;
        };
        self.browse_rx = None;
        if path.is_empty() {
            return;
        }
        if let Some(src) = self
            .studio
            .scenes
            .iter_mut()
            .flat_map(|scene| scene.sources.iter_mut())
            .find(|src| src.id == id)
        {
            src.url = path;
            self.persist_now();
        }
    }

    fn dialog_body(&mut self, ui: &mut egui::Ui) {
        match self.dialog {
            Dialog::None => {}
            Dialog::Properties => {
                self.properties_body(ui);
            }
            Dialog::Filters => {
                if let Some(i) = self.selected_source {
                    if let Some(src) = self.studio.preview_mut().sources.get_mut(i) {
                        check(ui, &mut src.cutout, "Background removal");
                        ui.label(egui::RichText::new(&self.media.cutout_note).color(
                            if self.media.cutout.is_some() {
                                MUTED
                            } else {
                                AMBER
                            },
                        ));
                        egui::Grid::new("cutout-grid")
                            .num_columns(2)
                            .spacing([16.0, 8.0])
                            .show(ui, |ui| {
                                form_row(ui, "Edge tightness", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.edge_tightness)
                                            .range(0.0..=1.0)
                                            .speed(0.01),
                                    );
                                });
                                form_row(ui, "Smoothing", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.smoothing)
                                            .range(0.0..=1.0)
                                            .speed(0.01),
                                    );
                                });
                            });
                        check(ui, &mut src.chroma, "Chroma key");
                        egui::Grid::new("filter-grid")
                            .num_columns(2)
                            .spacing([16.0, 8.0])
                            .show(ui, |ui| {
                                form_row(ui, "Brightness", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.color.brightness)
                                            .range(-0.5..=0.5)
                                            .speed(0.01),
                                    );
                                });
                                form_row(ui, "Contrast", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.color.contrast)
                                            .range(0.5..=1.8)
                                            .speed(0.01),
                                    );
                                });
                                form_row(ui, "Saturation", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.color.saturation)
                                            .range(0.0..=2.0)
                                            .speed(0.01),
                                    );
                                });
                            });
                    }
                }
            }
            Dialog::Settings => {
                self.settings_body(ui);
            }
            Dialog::Help => {
                ui.label("Scenes, sources, mixer, and a preview. Destinations are on/off toggles. Start Streaming sends one encode to every destination that is on.");
                ui.label("Screen and window capture each ask the desktop portal and keep their own picture. Cancelling a picker does not ask again until that source is removed.");
            }
            Dialog::Wizard => {
                ui.label(egui::RichText::new("First run").font(theme::semibold(18.0)));
                ui.label("Choose a camera, a microphone, and a destination when you are ready. The studio can open on the test pattern.");
            }
            Dialog::Audio => {
                check(ui, &mut self.studio.mic_filters.rnnoise, "RNNoise");
                check(ui, &mut self.studio.mic_filters.gate, "Noise gate");
                check(ui, &mut self.studio.mic_filters.compressor, "Compressor");
                ui.label(self.mixer.note("mic"));
            }
            Dialog::Account => {
                ui.label(&self.account.note);
                if self.account.signed_in {
                    ui.label(
                        egui::RichText::new(format!("Signed in as {}", self.account.name))
                            .color(BONE),
                    );
                    if self.account.platforms.is_empty() {
                        ui.label("No platforms are linked yet.");
                    } else {
                        ui.label(format!("Linked: {}", self.account.platforms.join(", ")));
                    }
                }
                ui.label("Sign-in opens the website and returns to this app. The desktop session is stored in the profile and restored on the next launch.");
                if self.account.signed_in {
                    if ui.button("Sign out").clicked() {
                        self.account = account::sign_out(&self.profile);
                        self.settings_session = account::load_session(&self.profile);
                        self.studio.account_name.clear();
                        self.dirty = true;
                    }
                } else if ui.button("Sign in with Off-Brand").clicked() && self.sign_in.is_none() {
                    let (tx, rx) = mpsc::channel();
                    let profile = self.profile.clone();
                    std::thread::spawn(move || {
                        let _ = tx.send(account::sign_in(
                            &profile,
                            account::ACCOUNT_ORIGIN,
                            "account",
                        ));
                    });
                    self.sign_in = Some(rx);
                    self.account.note = "Waiting for the website sign-in to return.".into();
                }
                ui.horizontal(|ui| {
                    for platform in ["kick", "twitch", "youtube", "x"] {
                        if ui.button(format!("Connect {platform}")).clicked()
                            && self.sign_in.is_none()
                        {
                            let (tx, rx) = mpsc::channel();
                            let profile = self.profile.clone();
                            let platform = platform.to_string();
                            std::thread::spawn(move || {
                                let _ = tx.send(account::sign_in(
                                    &profile,
                                    account::ACCOUNT_ORIGIN,
                                    &platform,
                                ));
                            });
                            self.sign_in = Some(rx);
                        }
                    }
                });
                ui.label("On sign-in and Re-sync, a key the website provides replaces a different local key for that destination. Rumble and Rumble Studio stay separate. The previous stream-keys.json is saved to stream-keys.backup.json first. If the website provides no key for a destination, the local key stays.");
                if ui.button("Open stream keys in Settings").clicked() {
                    self.settings_section = "Stream".into();
                    self.open_settings();
                }
                if !self.widgets.is_empty() {
                    ui.label("Hosted widgets");
                    for widget in &self.widgets {
                        ui.label(format!("{}  {}", widget.name, widget.url));
                    }
                }
            }
            Dialog::CustomDock => {
                self.custom_dock_dialog(ui);
            }
            Dialog::Chat => {
                check(ui, &mut self.studio.chat_tts, "Read chat aloud");
                ui.label(format!("Speech engine: {}", crate::tts::engine_name()));
                let status = self.chat.status();
                if !status.is_empty() {
                    ui.label(status);
                }
                let note = self.chat.note();
                if !note.is_empty() && note != self.chat.status() {
                    ui.label(note);
                }
                if self.studio.chat.is_empty() {
                    ui.label("No chat yet. Linked platforms feed this list.");
                }
                for line in &self.studio.chat {
                    paint_chat_line(ui, line, self.studio.chat_filter.ts, 0);
                }
            }
        }
    }

    fn drive_click_through(&mut self, ctx: &egui::Context) {
        let Some(click) = self.click.as_ref() else {
            return;
        };
        if click.failed.is_some() {
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            return;
        }
        let shot = click.pending.lock().unwrap().take();
        if let Some(image) = shot {
            let step = click.step;
            let dir = click.dir.clone();
            let name = format!("{:02}-{}.png", step, step_name(step));
            let path = dir.join(&name);
            let saved = save_png(&path, &image);
            let click = self.click.as_mut().unwrap();
            match saved {
                Ok(()) => click.saved.push(name),
                Err(err) => click.failed = Some(err),
            }
            click.step += 1;
            click.wait = 0;
            return;
        }
        {
            let click = self.click.as_mut().unwrap();
            click.wait += 1;
            if click.wait < 12 {
                return;
            }
        }
        let step = self.click.as_ref().unwrap().step;
        if matches!(step, 2 | 3 | 7 | 9) && self.click.as_ref().unwrap().wait < 24 {
            return;
        }
        if step == 1 {
            if self.studio.preview().sources.is_empty() {
                self.studio.add_source(SourceKind::Camera);
                self.selected_source = Some(self.studio.preview().sources.len() - 1);
                if std::env::var("OBST_TEST_CAMERA_FILE")
                    .ok()
                    .filter(|p| !p.is_empty())
                    .is_some()
                {
                    if let Some(src) = self.studio.preview_mut().sources.last_mut() {
                        src.x = 160.0;
                        src.y = 36.0;
                        src.w = 960.0;
                        src.h = 540.0;
                    }
                }
            }
            self.media.sync(&self.studio);
            if self.media.camera.latest().is_none() && self.click.as_ref().unwrap().wait < 120 {
                return;
            }
        }
        match step {
            0 => {
                self.dialog = Dialog::None;
                self.studio.wizard_done = true;
            }
            1 => {}
            2 => self.dialog = Dialog::Properties,
            3 => self.dialog = Dialog::Filters,
            4 => {
                self.dialog = Dialog::None;
                if let Some(src) = self.studio.preview_mut().sources.last_mut() {
                    src.cutout = true;
                }
            }
            5 => {
                if let Some(src) = self.studio.preview_mut().sources.last_mut() {
                    src.cutout = false;
                }
                self.studio.destinations[1].enabled = true;
                self.studio.destinations[2].enabled = true;
            }
            6 => {
                if !self.studio.live {
                    self.start_stream();
                }
                let (frames, fps) = self
                    .program
                    .live_snapshot()
                    .map(|snap| (snap.frames, snap.fps))
                    .unwrap_or((0, 0.0));
                if (frames < 45 || fps < 20.0) && self.click.as_ref().unwrap().wait < 240 {
                    return;
                }
            }
            7 => self.dialog = Dialog::Chat,
            8 => {
                self.dialog = Dialog::None;
                self.fire_test_alert();
            }
            9 => {
                self.dash.skip(ObstDash::now_ms());
                self.open_settings();
            }
            10 => {
                self.dialog = Dialog::None;
                self.stop_stream();
            }
            11 => {
                self.dialog = Dialog::None;
                if let Some(src) = self.studio.preview_mut().sources.last_mut() {
                    src.x = 72.0;
                    src.y = 96.0;
                }
            }
            12 => {
                if let Some(src) = self.studio.preview_mut().sources.last_mut() {
                    src.w = 640.0;
                    src.h = 360.0;
                }
            }
            13 => {
                if self.started.elapsed().as_secs_f32() < 4.0 || self.preview_fps < 1.0 {
                    return;
                }
                let click = self.click.as_ref().unwrap();
                let report = click.dir.join("click-through.json");
                let body = serde_json::json!({
                    "ok": click.failed.is_none(),
                    "screenshots": click.saved,
                    "wayland": std::env::var("WAYLAND_DISPLAY").ok(),
                    "errors": self.last_error,
                    "preview_fps": self.preview_fps,
                    "program_fps": self.program.fps(),
                    "camera_frame": self.media.camera.latest().is_some(),
                    "camera_size": self.media.camera.latest().map(|p| [p.width, p.height, p.rgba.len() as u32]),
                    "tray": self.tray.note(),
                });
                let _ = std::fs::write(report, serde_json::to_vec_pretty(&body).unwrap());
                let (_, rgba) = self.program.latest();
                let (out_w, out_h) = crate::encode::output_pixels(&self.studio.output_size);
                let _ = image::save_buffer(
                    click.dir.join("program.png"),
                    &rgba,
                    out_w,
                    out_h,
                    image::ColorType::Rgba8,
                );
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                return;
            }
            _ => return,
        }
        let waiting = self.click.as_ref().unwrap().wait < 180;
        if waiting && !self.click_picture_ready(step) {
            return;
        }
        let slot = self.click.as_ref().unwrap().pending.clone();
        let ctx2 = ctx.clone();
        ctx.request_screenshot(move |image| {
            *slot.lock().unwrap() = Some(image);
            ctx2.request_repaint();
        });
        self.click.as_mut().unwrap().wait = 0;
    }

    fn click_picture_ready(&self, step: usize) -> bool {
        let (_, rgba) = self.program.latest();
        let person_file = std::env::var("OBST_TEST_CAMERA_FILE")
            .ok()
            .filter(|p| !p.is_empty())
            .is_some();
        match step {
            1 | 5 | 6 | 10 if person_file => {
                pixel_lit(&rgba, 500, 100) && pixel_lit(&rgba, 640, 200)
            }
            1 | 5 | 6 | 10 => camera_corner_lit(&rgba),
            4 if person_file => !pixel_lit(&rgba, 500, 100) && pixel_lit(&rgba, 640, 200),
            4 => !camera_corner_lit(&rgba),
            8 => banner_lit(&rgba),
            11 if person_file => pixel_lit(&rgba, 400, 200) && !pixel_lit(&rgba, 1100, 200),
            12 if person_file => pixel_lit(&rgba, 400, 200) && !pixel_lit(&rgba, 400, 500),
            _ => true,
        }
    }
}

fn program_pixel(rgba: &[u8], x: u32, y: u32) -> [u8; 3] {
    let i = ((y * crate::CANVAS_W + x) * 4) as usize;
    if i + 2 >= rgba.len() {
        return [0, 0, 0];
    }
    [rgba[i], rgba[i + 1], rgba[i + 2]]
}

fn camera_corner_lit(rgba: &[u8]) -> bool {
    pixel_lit(rgba, 100, 100)
}

fn pixel_lit(rgba: &[u8], x: u32, y: u32) -> bool {
    let [r, g, b] = program_pixel(rgba, x.min(crate::CANVAS_W - 1), y.min(crate::CANVAS_H - 1));
    r as u16 + g as u16 + b as u16 > 80
}

fn banner_lit(rgba: &[u8]) -> bool {
    let [r, g, b] = program_pixel(rgba, 400, 36);
    r > 180 && g > 80 && b < 90
}

fn step_name(step: usize) -> &'static str {
    match step {
        0 => "studio",
        1 => "camera-source",
        2 => "properties",
        3 => "filters",
        4 => "cutout",
        5 => "destinations",
        6 => "live",
        7 => "chat",
        8 => "alert",
        9 => "settings",
        10 => "idle",
        11 => "canvas-moved",
        12 => "canvas-resized",
        _ => "done",
    }
}

fn save_png(path: &std::path::Path, image: &egui::ColorImage) -> Result<(), String> {
    let [w, h] = image.resolution();
    let mut rgba = Vec::with_capacity(w * h * 4);
    for px in image.pixels() {
        rgba.extend_from_slice(&px.to_array());
    }
    image::save_buffer(path, &rgba, w as u32, h as u32, image::ColorType::Rgba8)
        .map_err(|e| e.to_string())
}

fn pressed_keys(ui: &egui::Ui) -> Vec<String> {
    ui.input(|input| {
        input
            .events
            .iter()
            .filter_map(|event| match event {
                egui::Event::Key {
                    key,
                    pressed: true,
                    repeat: false,
                    ..
                } => Some(key_token(*key)),
                _ => None,
            })
            .collect()
    })
}

fn first_pressed_key(ui: &egui::Ui) -> Option<String> {
    pressed_keys(ui).into_iter().next()
}

fn key_token(key: egui::Key) -> String {
    match key {
        egui::Key::Num0 => "Numpad0".into(),
        egui::Key::Num1 => "Numpad1".into(),
        egui::Key::Num2 => "Numpad2".into(),
        egui::Key::Num3 => "Numpad3".into(),
        egui::Key::Num4 => "Numpad4".into(),
        egui::Key::Num5 => "Numpad5".into(),
        egui::Key::Num6 => "Numpad6".into(),
        egui::Key::Num7 => "Numpad7".into(),
        egui::Key::Num8 => "Numpad8".into(),
        egui::Key::Num9 => "Numpad9".into(),
        other => format!("{other:?}"),
    }
}

fn thread_browse(
    source_id: String,
    filter: crate::source_props::FileFilter,
    tx: std::sync::mpsc::Sender<(String, String)>,
) {
    std::thread::spawn(move || {
        let path = browse_file(filter).unwrap_or_default();
        let _ = tx.send((source_id, path));
    });
}

fn browse_file(filter: crate::source_props::FileFilter) -> Option<String> {
    let try_cmd = |program: &str, args: &[&str]| {
        std::process::Command::new(program)
            .args(args)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|path| !path.is_empty())
    };
    match filter {
        crate::source_props::FileFilter::Image => try_cmd(
            "zenity",
            &[
                "--file-selection",
                "--title=Image",
                "--file-filter=Images | *.png *.jpg *.jpeg *.webp",
            ],
        )
        .or_else(|| {
            try_cmd(
                "kdialog",
                &["--getopenfilename", ".", "*.png *.jpg *.jpeg *.webp"],
            )
        }),
        crate::source_props::FileFilter::Media => try_cmd(
            "zenity",
            &[
                "--file-selection",
                "--title=Media",
                "--file-filter=Media | *.mp4 *.mkv *.webm *.mov *.png *.jpg",
            ],
        )
        .or_else(|| try_cmd("kdialog", &["--getopenfilename", ".", "*"])),
    }
}

fn browse_folder() -> Option<String> {
    let try_cmd = |program: &str, args: &[&str]| {
        std::process::Command::new(program)
            .args(args)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|path| !path.is_empty())
    };
    try_cmd(
        "zenity",
        &[
            "--file-selection",
            "--directory",
            "--title=Recording folder",
        ],
    )
    .or_else(|| try_cmd("kdialog", &["--getexistingdirectory", "."]))
}

fn device_dropdown(
    ui: &mut egui::Ui,
    id: &str,
    device: &mut String,
    devices: &[audio::AudioDevice],
    mut on_open: impl FnMut(),
) -> bool {
    let mut changed = false;
    let selected = if device.is_empty() || device == "default" {
        "Default".to_string()
    } else {
        devices
            .iter()
            .find(|item| item.id == *device)
            .map(|item| item.label.clone())
            .unwrap_or_else(|| device.clone())
    };
    let width = ui.available_width().max(72.0);
    let combo = egui::ComboBox::from_id_salt(id)
        .selected_text(selected)
        .width(width)
        .show_ui(ui, |ui| {
            ui.set_min_width(width.max(180.0));
            if ui
                .selectable_label(device.is_empty() || device == "default", "Default")
                .clicked()
            {
                device.clear();
                changed = true;
            }
            for item in devices {
                if ui
                    .selectable_label(device == &item.id, &item.label)
                    .clicked()
                {
                    *device = item.id.clone();
                    changed = true;
                }
            }
        });
    if combo.response.clicked() {
        on_open();
    }
    changed
}

fn chat_line_key(line: &crate::model::ChatLine) -> String {
    if line.id.is_empty() {
        format!("{}|{}|{}|{}", line.platform, line.user, line.text, line.ts_ms)
    } else {
        line.id.clone()
    }
}

fn chat_known_keys(
    lines: &[crate::model::ChatLine],
    sources: &[crate::chatterbox::ChatterboxSource],
    chat: &crate::chat::ChatHub,
) -> Vec<String> {
    let mut extra: Vec<String> = sources
        .iter()
        .filter(|source| source.enabled)
        .map(|source| {
            crate::chat_filter::filter_key(
                &crate::chatterbox::platform_for_url(&source.url),
                &source.label,
            )
        })
        .collect();
    for id in chat.linked_ids() {
        extra.push(crate::chat_filter::filter_key(
            crate::chat::platform_label(&id),
            crate::chat::platform_label(&id),
        ));
    }
    crate::chat_filter::known_keys(
        lines
            .iter()
            .map(|line| crate::chat_filter::filter_key(&line.platform, &line.platform)),
        &extra,
    )
}

fn paint_chat_line(ui: &mut egui::Ui, line: &crate::model::ChatLine, show_ts: bool, row: usize) {
    let fill = if row % 2 == 0 {
        Color32::from_rgb(0x12, 0x14, 0x18)
    } else {
        Color32::from_rgb(0x16, 0x19, 0x1e)
    };
    egui::Frame::NONE
        .fill(fill)
        .inner_margin(egui::Margin::symmetric(6, 5))
        .show(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                if show_ts && line.ts_ms > 0 {
                    ui.label(
                        egui::RichText::new(crate::chatterbox::format_local_hm(line.ts_ms))
                            .font(theme::mono(11.0))
                            .color(MUTED),
                    );
                }
                let rgb = crate::chat::platform_rgb(&line.platform);
                let tone = Color32::from_rgb(rgb[0], rgb[1], rgb[2]);
                ui.label(
                    egui::RichText::new(crate::chat::platform_label(&line.platform))
                        .color(tone)
                        .background_color(Color32::from_rgb(0x1c, 0x20, 0x26))
                        .small(),
                );
                for mark in crate::chat::micro_badges(&line.badges) {
                    ui.label(
                        egui::RichText::new(mark)
                            .color(MUTED)
                            .background_color(Color32::from_rgb(0x1c, 0x20, 0x26))
                            .small(),
                    );
                }
                let name_color = parse_chat_color(&line.color).unwrap_or(BONE);
                ui.label(
                    egui::RichText::new(&line.user)
                        .font(theme::semibold(13.0))
                        .color(name_color),
                );
                ui.label(
                    egui::RichText::new(&line.text)
                        .color(BONE)
                        .line_height(Some(18.0)),
                );
            });
        });
}

fn parse_chat_color(value: &str) -> Option<Color32> {
    let hex = value.trim().strip_prefix('#')?;
    if hex.len() == 6 {
        let n = u32::from_str_radix(hex, 16).ok()?;
        Some(Color32::from_rgb(
            ((n >> 16) & 0xff) as u8,
            ((n >> 8) & 0xff) as u8,
            (n & 0xff) as u8,
        ))
    } else if hex.len() == 3 {
        let n = u32::from_str_radix(hex, 16).ok()?;
        let r = ((n >> 8) & 0xf) as u8;
        let g = ((n >> 4) & 0xf) as u8;
        let b = (n & 0xf) as u8;
        Some(Color32::from_rgb(r * 17, g * 17, b * 17))
    } else {
        None
    }
}

fn section_label(ui: &mut egui::Ui, text: &str) {
    ui.label(
        egui::RichText::new(text)
            .font(theme::medium(11.0))
            .color(MUTED),
    );
    ui.add_space(6.0);
}

fn tally_button(ui: &mut egui::Ui, live: bool) -> bool {
    let label = if live {
        "Stop Streaming"
    } else {
        "Start Streaming"
    };
    let fill = if live { TALLY } else { PRIMARY };
    let text = if live {
        BONE
    } else {
        Color32::from_rgb(0x07, 0x07, 0x08)
    };
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(156.0, 32.0), Sense::click());
    ui.painter().rect_filled(rect, 16.0, fill);
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        label,
        theme::medium(13.0),
        text,
    );
    resp.clicked()
}

#[derive(Clone, Copy)]
enum Icon {
    Chat,
    Clip,
    Account,
    Settings,
    Help,
}

fn icon_button(ui: &mut egui::Ui, icon: Icon, tip: &str) -> bool {
    let (rect, resp) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::click());
    let fill = if resp.hovered() {
        PANEL_RAISED
    } else {
        Color32::TRANSPARENT
    };
    ui.painter().rect_filled(rect, 8.0, fill);
    let color = if resp.hovered() { BONE } else { MUTED };
    draw_icon(ui.painter(), rect.shrink(7.0), icon, color);
    resp.on_hover_text(tip).clicked()
}

fn draw_icon(painter: &egui::Painter, rect: Rect, icon: Icon, color: Color32) {
    let stroke = Stroke::new(1.4, color);
    match icon {
        Icon::Chat => {
            let body = Rect::from_min_max(
                rect.left_top() + Vec2::new(0.0, 1.0),
                rect.right_bottom() - Vec2::new(0.0, 4.0),
            );
            painter.rect_stroke(body, 3.0, stroke, egui::StrokeKind::Inside);
            painter.line_segment(
                [
                    Pos2::new(body.left() + 4.0, body.bottom()),
                    Pos2::new(body.left() + 2.0, rect.bottom()),
                ],
                stroke,
            );
        }
        Icon::Clip => {
            painter.circle_stroke(rect.left_center() + Vec2::new(3.0, 3.0), 2.4, stroke);
            painter.circle_stroke(rect.left_center() + Vec2::new(3.0, -3.0), 2.4, stroke);
            painter.line_segment(
                [
                    rect.left_center() + Vec2::new(5.0, 2.0),
                    rect.right_top() + Vec2::new(-1.0, 2.0),
                ],
                stroke,
            );
            painter.line_segment(
                [
                    rect.left_center() + Vec2::new(5.0, -2.0),
                    rect.right_bottom() + Vec2::new(-1.0, -2.0),
                ],
                stroke,
            );
        }
        Icon::Account => {
            painter.circle_stroke(rect.center_top() + Vec2::new(0.0, 4.0), 3.2, stroke);
            painter.circle_stroke(rect.center_bottom() - Vec2::new(0.0, 1.0), 6.0, stroke);
        }
        Icon::Settings => {
            painter.circle_stroke(rect.center(), 3.0, stroke);
            painter.circle_stroke(rect.center(), 6.2, stroke);
        }
        Icon::Help => {
            painter.circle_stroke(rect.center(), 7.0, stroke);
            painter.text(
                rect.center(),
                egui::Align2::CENTER_CENTER,
                "?",
                theme::medium(11.0),
                color,
            );
        }
    }
}

fn muted_copy_url(ui: &mut egui::Ui) -> egui::Response {
    ui.add(
        egui::Button::new(egui::RichText::new("Copy URL only").color(MUTED).small())
            .fill(PANEL)
            .stroke(Stroke::new(1.0, RULE)),
    )
}

fn switch(ui: &mut egui::Ui, on: &mut bool) {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(42.0, 20.0), Sense::click());
    let fill = if *on { PRIMARY } else { RULE };
    ui.painter().rect_filled(rect, 10.0, fill);
    let knob_x = if *on {
        rect.right() - 11.0
    } else {
        rect.left() + 11.0
    };
    ui.painter()
        .circle_filled(Pos2::new(knob_x, rect.center().y), 7.0, BONE);
    if resp.clicked() {
        *on = !*on;
    }
}

fn check(ui: &mut egui::Ui, on: &mut bool, label: &str) {
    ui.horizontal(|ui| {
        let (rect, resp) = ui.allocate_exact_size(Vec2::new(16.0, 16.0), Sense::click());
        ui.painter().rect_stroke(
            rect,
            2.0,
            Stroke::new(1.0, if *on { PRIMARY } else { RULE }),
            egui::StrokeKind::Inside,
        );
        if *on {
            ui.painter().rect_filled(rect.shrink(3.0), 1.0, PRIMARY);
        }
        if resp.clicked() {
            *on = !*on;
        }
        ui.label(egui::RichText::new(label).color(BONE));
    });
}

fn form_row(ui: &mut egui::Ui, label: &str, add: impl FnOnce(&mut egui::Ui)) {
    ui.label(egui::RichText::new(label).color(BONE));
    add(ui);
    ui.end_row();
}

fn settings_kv(ui: &mut egui::Ui, label: &str, value: &str) {
    ui.horizontal(|ui| {
        ui.label(label);
        ui.label(egui::RichText::new(value).color(BONE));
    });
}

fn settings_kv_edit(ui: &mut egui::Ui, label: &str, value: &mut String, hint: &str) {
    ui.horizontal(|ui| {
        ui.label(label);
        ui.add(
            egui::TextEdit::singleline(value)
                .desired_width(ui.available_width())
                .hint_text(hint),
        );
    });
}

const DRAG_REORDER_PX: f32 = 10.0;

fn pointer_travel(ctx: &egui::Context) -> f32 {
    ctx.input(
        |input| match (input.pointer.press_origin(), input.pointer.interact_pos()) {
            (Some(start), Some(now)) => start.distance(now),
            _ => 0.0,
        },
    )
}

fn row_pressed_or_clicked(response: &egui::Response) -> bool {
    if response.clicked() {
        return true;
    }
    response.is_pointer_button_down_on()
        && response.ctx.input(|input| input.pointer.primary_pressed())
        && pointer_travel(&response.ctx) < DRAG_REORDER_PX
}

fn begin_row_drag(response: &egui::Response, payload: usize) {
    if (response.dragged() || response.drag_started())
        && pointer_travel(&response.ctx) >= DRAG_REORDER_PX
    {
        egui::DragAndDrop::set_payload(&response.ctx, payload);
    }
}

fn clip_label(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        text.to_string()
    } else {
        let kept: String = text.chars().take(max.saturating_sub(1)).collect();
        format!("{kept}…")
    }
}

fn mask_token(token: &str) -> String {
    if token.len() <= 8 {
        "••••".into()
    } else {
        format!("{}…{}", &token[..4], &token[token.len() - 4..])
    }
}

fn meter_bar(ui: &mut egui::Ui, fill: f32, muted: bool) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 8.0), Sense::hover());
    ui.painter().rect_filled(rect, 0.0, RULE);
    let mut lit = rect;
    lit.set_width(rect.width() * fill);
    ui.painter()
        .rect_filled(lit, 0.0, if muted { MUTED } else { theme::METER });
}

fn preflight(studio: &Studio) -> String {
    let dest = studio.enabled_destinations().len();
    let cams = capture::list_v4l2().len();
    format!("Pre-flight: {dest} destination(s) on, {cams} video device(s), encoder ready to try.")
}

enum UpdateMsg {
    Checked(updater::UpdateCheck),
    Progress(u64, Option<u64>),
    Downloaded(PathBuf),
    Failed(String),
}

#[derive(Clone, Debug)]
enum DockCmd {
    Show(DockTab),
    Hide(DockTab),
    Focus(DockTab),
    Reset,
    CollapseLeft,
    ExpandLeft,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
enum DockTab {
    Preview,
    Scenes,
    Sources,
    Transitions,
    Mixer,
    Controls,
    Stream,
    Chat,
    Clips,
    Dashboard,
    Chatterbox,
    Custom(String),
}

impl DockTab {
    const ALL: [DockTab; 11] = [
        DockTab::Preview,
        DockTab::Scenes,
        DockTab::Sources,
        DockTab::Transitions,
        DockTab::Mixer,
        DockTab::Controls,
        DockTab::Stream,
        DockTab::Chat,
        DockTab::Clips,
        DockTab::Dashboard,
        DockTab::Chatterbox,
    ];

    fn title(&self) -> &str {
        match self {
            DockTab::Preview => "Preview",
            DockTab::Scenes => "Scenes",
            DockTab::Sources => "Sources",
            DockTab::Transitions => "Transitions",
            DockTab::Mixer => "Mixer",
            DockTab::Controls => "Controls",
            DockTab::Stream => "Stream",
            DockTab::Chat => "Chat",
            DockTab::Clips => "Clips",
            DockTab::Dashboard => "Dashboard",
            DockTab::Chatterbox => "Chatterbox",
            DockTab::Custom(_) => "Custom",
        }
    }

    fn builtin_index(&self) -> Option<usize> {
        DockTab::ALL.iter().position(|tab| tab == self)
    }
}

fn dock_has(docks: &egui_dock::DockState<DockTab>, tab: DockTab) -> bool {
    docks.main_surface().find_tab(&tab).is_some()
}

fn hide_left_from(docks: &mut egui_dock::DockState<DockTab>) {
    for tab in [DockTab::Scenes, DockTab::Sources, DockTab::Transitions] {
        if let Some(path) = docks.main_surface().find_tab(&tab) {
            docks.main_surface_mut().remove_tab(path);
        }
    }
}

fn restore_left_into(docks: &mut egui_dock::DockState<DockTab>) {
    if dock_has(docks, DockTab::Scenes) && dock_has(docks, DockTab::Sources) {
        return;
    }
    if !dock_has(docks, DockTab::Preview) {
        *docks = default_docks();
        return;
    }
    if !dock_has(docks, DockTab::Scenes) {
        let [_, left] = docks.main_surface_mut().split_left(
            egui_dock::NodeIndex::root(),
            0.27,
            vec![DockTab::Scenes, DockTab::Transitions],
        );
        if !dock_has(docks, DockTab::Sources) {
            docks
                .main_surface_mut()
                .split_below(left, 0.58, vec![DockTab::Sources]);
        }
    } else {
        if !dock_has(docks, DockTab::Sources) {
            docks
                .main_surface_mut()
                .push_to_focused_leaf(DockTab::Sources);
        }
        if !dock_has(docks, DockTab::Transitions) {
            docks
                .main_surface_mut()
                .push_to_focused_leaf(DockTab::Transitions);
        }
    }
}

fn default_docks() -> egui_dock::DockState<DockTab> {
    let mut docks = egui_dock::DockState::new(vec![DockTab::Preview]);
    let surface = docks.main_surface_mut();
    let [center, left] = surface.split_left(
        egui_dock::NodeIndex::root(),
        0.27,
        vec![DockTab::Scenes, DockTab::Transitions],
    );
    surface.split_below(left, 0.58, vec![DockTab::Sources]);
    let [center, right] = surface.split_right(center, 0.76, vec![DockTab::Stream]);
    surface.split_below(right, 0.48, vec![DockTab::Chat, DockTab::Dashboard]);
    let [_, bottom] = surface.split_below(center, 0.58, vec![DockTab::Mixer]);
    surface.split_right(bottom, 0.58, vec![DockTab::Controls, DockTab::Clips]);
    docks
}

fn apply_bot_awake(studio: &mut Studio, awake: bool) {
    studio.bot_awake = awake;
}

fn destination_after_delete(ids: &[String], deleted: &str, selected: &str) -> String {
    if selected != deleted {
        return selected.to_string();
    }
    let Some(index) = ids.iter().position(|id| id == deleted) else {
        return ids
            .first()
            .cloned()
            .unwrap_or_else(|| "rumble".into());
    };
    let remaining: Vec<String> = ids
        .iter()
        .filter(|id| id.as_str() != deleted)
        .cloned()
        .collect();
    if remaining.is_empty() {
        return "rumble".into();
    }
    remaining[index.min(remaining.len() - 1)].clone()
}

fn load_docks(profile: &std::path::Path) -> egui_dock::DockState<DockTab> {
    let path = persist::docks_path(profile);
    let Ok(text) = std::fs::read_to_string(path) else {
        return default_docks();
    };
    match serde_json::from_str::<egui_dock::DockState<DockTab>>(&text) {
        Ok(docks) if docks.main_surface().find_tab(&DockTab::Preview).is_some() => docks,
        _ => default_docks(),
    }
}

fn prune_custom_tabs(docks: &mut egui_dock::DockState<DockTab>, custom: &[CustomDock]) -> bool {
    let stale: Vec<DockTab> = docks
        .main_surface()
        .iter()
        .filter_map(|node| node.tabs())
        .flatten()
        .filter_map(|tab| match tab {
            DockTab::Custom(id) if !custom.iter().any(|dock| dock.id == *id) => {
                Some(DockTab::Custom(id.clone()))
            }
            _ => None,
        })
        .collect();
    let removed = !stale.is_empty();
    for tab in stale {
        if let Some(path) = docks.main_surface().find_tab(&tab) {
            docks.main_surface_mut().remove_tab(path);
        }
    }
    removed
}

fn dialog_dims_studio(dialog: Dialog) -> bool {
    !matches!(dialog, Dialog::None | Dialog::Properties)
}

fn dialog_backdrop_order() -> egui::Order {
    egui::Order::Middle
}

fn dialog_panel_order() -> egui::Order {
    egui::Order::Foreground
}

fn save_docks(profile: &std::path::Path, docks: &egui_dock::DockState<DockTab>) {
    let path = persist::docks_path(profile);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_vec_pretty(docks) {
        let _ = persist::write_atomic(&path, &text);
    }
}

fn dock_style(style: &egui::Style) -> egui_dock::Style {
    let mut dock = egui_dock::Style::from_egui(style);
    dock.overlay.overlay_type = egui_dock::OverlayType::HighlightedAreas;
    dock.dock_area_padding = Some(egui::Margin::same(6));
    dock.separator.width = 4.0;
    dock.separator.extra_interact_width = 12.0;
    dock.separator.extra = 176.0;
    dock.separator.color_idle = RULE;
    dock.separator.color_hovered = Color32::from_rgb(0x3c, 0x42, 0x4a);
    dock.separator.color_dragged = Color32::from_rgb(0x4a, 0x51, 0x5a);
    dock.main_surface_border_stroke = Stroke::new(1.0, RULE);
    dock.main_surface_border_rounding = egui::CornerRadius::same(10);
    dock.tab_bar.bg_fill = PANEL;
    dock.tab_bar.hline_color = RULE;
    dock.tab.tab_body.bg_fill = PANEL;
    dock.tab.tab_body.stroke = Stroke::new(1.0, RULE);
    dock.tab.tab_body.corner_radius = egui::CornerRadius::same(10);
    dock.tab.tab_body.inner_margin = egui::Margin::same(8);
    dock.tab.active.bg_fill = PANEL_RAISED;
    dock.tab.active.corner_radius = egui::CornerRadius::same(8);
    dock.tab.inactive.bg_fill = PANEL;
    dock.tab.inactive.corner_radius = egui::CornerRadius::same(8);
    dock.tab.hovered.bg_fill = Color32::from_rgb(0x28, 0x2c, 0x33);
    dock.tab.hovered.corner_radius = egui::CornerRadius::same(8);
    dock.tab.focused.bg_fill = PANEL_RAISED;
    dock
}

struct DockViewer<'a> {
    app: &'a mut StudioApp,
}

impl egui_dock::TabViewer for DockViewer<'_> {
    type Tab = DockTab;

    fn id(&mut self, tab: &mut Self::Tab) -> egui::Id {
        egui::Id::new(tab.clone())
    }

    fn title(&mut self, tab: &mut Self::Tab) -> egui::WidgetText {
        if let DockTab::Custom(id) = tab {
            if let Some(dock) = self
                .app
                .studio
                .custom_docks
                .iter()
                .find(|dock| dock.id == *id)
            {
                return dock.name.clone().into();
            }
        }
        tab.title().into()
    }

    fn is_closeable(&self, tab: &Self::Tab) -> bool {
        *tab != DockTab::Preview
    }

    fn scroll_bars(&self, tab: &Self::Tab) -> [bool; 2] {
        if matches!(
            tab,
            DockTab::Preview | DockTab::Controls | DockTab::Mixer | DockTab::Custom(_)
        ) {
            [false, false]
        } else {
            [false, true]
        }
    }

    fn on_tab_button(&mut self, tab: &mut Self::Tab, response: &egui::Response) {
        if row_pressed_or_clicked(response) {
            self.app.dock_cmds.push(DockCmd::Focus(tab.clone()));
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, tab: &mut Self::Tab) {
        ui.set_max_width(ui.available_width());
        match tab {
            DockTab::Preview => self.app.stage(ui),
            DockTab::Scenes => self.app.scenes_panel(ui),
            DockTab::Sources => self.app.sources_panel(ui),
            DockTab::Transitions => self.app.transitions_panel(ui),
            DockTab::Mixer => self.app.dock(ui),
            DockTab::Controls => self.app.controls_panel(ui),
            DockTab::Stream => self.app.stream_panel(ui),
            DockTab::Chat => self.app.chat_panel(ui),
            DockTab::Clips => self.app.clips_panel(ui),
            DockTab::Dashboard => self.app.dashboard_panel(ui),
            DockTab::Chatterbox => self.app.chatterbox_panel(ui),
            DockTab::Custom(id) => self.app.custom_dock_panel(ui, id),
        }
    }
}

#[cfg(test)]
mod dock_tests {
    use super::*;

    #[test]
    fn default_layout_keeps_preview_and_the_requested_docks() {
        let docks = default_docks();
        for tab in DockTab::ALL {
            if tab == DockTab::Chatterbox {
                continue;
            }
            assert!(
                docks.main_surface().find_tab(&tab).is_some(),
                "{} missing from the default layout",
                tab.title()
            );
        }
        assert!(docks.main_surface().find_tab(&DockTab::Chatterbox).is_none());
    }

    #[test]
    fn older_docks_json_without_chatterbox_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let docks = default_docks();
        save_docks(dir.path(), &docks);
        let raw = std::fs::read_to_string(persist::docks_path(dir.path())).unwrap();
        assert!(!raw.contains("Chatterbox"));
        let loaded = load_docks(dir.path());
        assert!(loaded.main_surface().find_tab(&DockTab::Preview).is_some());
        assert!(loaded.main_surface().find_tab(&DockTab::Chat).is_some());
        assert!(loaded
            .main_surface()
            .find_tab(&DockTab::Chatterbox)
            .is_none());
        let ctx = egui::Context::default();
        let mut migrated = loaded;
        migrated
            .main_surface_mut()
            .push_to_focused_leaf(DockTab::Chatterbox);
        for _ in 0..3 {
            let _ = frame(&ctx, &mut migrated, vec![]);
        }
        save_docks(dir.path(), &migrated);
        let again = load_docks(dir.path());
        assert!(again
            .main_surface()
            .find_tab(&DockTab::Chatterbox)
            .is_some());
        assert!(again.main_surface().find_tab(&DockTab::Preview).is_some());
    }

    #[test]
    fn expanding_the_left_docks_keeps_the_mixer_beside_them() {
        let mut docks = default_docks();
        hide_left_from(&mut docks);
        restore_left_into(&mut docks);
        let surface = docks.main_surface();
        let (sources, _) = surface.find_tab(&DockTab::Sources).expect("sources");
        let left_stack = sources.parent().expect("sources sit under the left stack");
        let left_parent = left_stack
            .parent()
            .expect("left stack sits beside the studio");
        let (mixer, _) = surface.find_tab(&DockTab::Mixer).expect("mixer");
        let mut walk = mixer;
        let mut mixer_under_left_parent = false;
        while let Some(parent) = walk.parent() {
            if parent == left_parent {
                mixer_under_left_parent = true;
                break;
            }
            walk = parent;
        }
        assert!(
            mixer_under_left_parent,
            "the mixer row should stay beside the restored left docks"
        );
        let mut walk = sources;
        let mut sources_under_left_parent = false;
        while let Some(parent) = walk.parent() {
            if parent == left_parent {
                sources_under_left_parent = true;
                break;
            }
            walk = parent;
        }
        assert!(sources_under_left_parent);
        assert_ne!(
            mixer.parent(),
            sources.parent(),
            "sources should not share a leaf with the mixer"
        );
    }

    struct Probe;

    impl egui_dock::TabViewer for Probe {
        type Tab = DockTab;

        fn id(&mut self, tab: &mut Self::Tab) -> egui::Id {
            egui::Id::new(tab.clone())
        }

        fn title(&mut self, tab: &mut Self::Tab) -> egui::WidgetText {
            tab.title().into()
        }

        fn ui(&mut self, ui: &mut egui::Ui, _tab: &mut Self::Tab) {
            ui.label("dock body");
        }
    }

    fn frame(
        ctx: &egui::Context,
        docks: &mut egui_dock::DockState<DockTab>,
        events: Vec<egui::Event>,
    ) -> egui::FullOutput {
        let mut input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1440.0, 900.0),
            )),
            events,
            ..Default::default()
        };
        input.time = Some(ctx.cumulative_pass_nr() as f64 * 0.05);
        ctx.options_mut(|opt| opt.input_options.max_click_dist = DRAG_REORDER_PX);
        let mut output = ctx.run_ui(input, |ui| {
            egui_dock::DockArea::new(docks)
                .style(dock_style(ui.style().as_ref()))
                .show_inside(ui, &mut Probe);
        });
        output.textures_delta.clear();
        output
    }

    fn text_center(output: &egui::FullOutput, label: &str) -> egui::Pos2 {
        for clipped in &output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                if text.galley.text() == label {
                    return text.pos + text.galley.size() * 0.5;
                }
            }
        }
        panic!("missing tab label {label}");
    }

    fn right_fraction(docks: &egui_dock::DockState<DockTab>) -> f32 {
        let (mut node, _) = docks
            .main_surface()
            .find_tab(&DockTab::Stream)
            .expect("stream");
        loop {
            let parent = node.parent().expect("stream split");
            if let egui_dock::Node::Horizontal(split) = &docks.main_surface()[parent] {
                return split.fraction;
            }
            node = parent;
        }
    }

    #[test]
    fn hovering_a_divider_does_not_move_it() {
        let ctx = egui::Context::default();
        let mut docks = default_docks();
        for _ in 0..3 {
            let _ = frame(&ctx, &mut docks, vec![]);
        }
        let before = right_fraction(&docks);
        let (mut node, _) = docks
            .main_surface()
            .find_tab(&DockTab::Stream)
            .expect("stream");
        let rect = loop {
            let parent = node.parent().expect("stream split");
            if matches!(docks.main_surface()[parent], egui_dock::Node::Horizontal(_)) {
                break docks.main_surface()[parent].rect().expect("split rect");
            }
            node = parent;
        };
        let x = rect.min.x + rect.width() * before;
        let y = rect.center().y;
        let _ = frame(
            &ctx,
            &mut docks,
            vec![egui::Event::PointerMoved(egui::pos2(x, y))],
        );
        let _ = frame(
            &ctx,
            &mut docks,
            vec![egui::Event::PointerMoved(egui::pos2(x + 80.0, y))],
        );
        let after = right_fraction(&docks);
        assert!(
            (after - before).abs() < 0.001,
            "hover moved the divider from {before} to {after}"
        );
    }

    #[test]
    fn dragging_a_tab_moves_it_to_another_dock() {
        let ctx = egui::Context::default();
        let mut docks = default_docks();
        let mut output = frame(&ctx, &mut docks, vec![]);
        for _ in 0..2 {
            output = frame(&ctx, &mut docks, vec![]);
        }
        let start = text_center(&output, "Controls");
        let preview = docks
            .main_surface()
            .find_tab(&DockTab::Preview)
            .and_then(|(node, _)| docks.main_surface()[node].rect())
            .expect("preview");
        let end = preview.center();
        let _ = frame(&ctx, &mut docks, vec![egui::Event::PointerMoved(start)]);
        let _ = frame(
            &ctx,
            &mut docks,
            vec![egui::Event::PointerButton {
                pos: start,
                button: egui::PointerButton::Primary,
                pressed: true,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        for step in 1..=8 {
            let t = step as f32 / 8.0;
            let pos = start + (end - start) * t;
            let _ = frame(&ctx, &mut docks, vec![egui::Event::PointerMoved(pos)]);
        }
        let _ = frame(
            &ctx,
            &mut docks,
            vec![egui::Event::PointerButton {
                pos: end,
                button: egui::PointerButton::Primary,
                pressed: false,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        let _ = frame(&ctx, &mut docks, vec![]);
        let controls = docks
            .main_surface()
            .find_tab(&DockTab::Controls)
            .expect("controls");
        let clips = docks
            .main_surface()
            .find_tab(&DockTab::Clips)
            .expect("clips");
        assert_ne!(
            controls.0, clips.0,
            "dragging Controls onto Preview should leave Clips behind"
        );
    }

    #[test]
    fn properties_does_not_dim_the_preview() {
        assert!(!dialog_dims_studio(Dialog::Properties));
        assert!(dialog_dims_studio(Dialog::Settings));
    }

    #[test]
    fn settings_dialog_backdrop_stays_under_the_panel() {
        assert_eq!(dialog_backdrop_order(), egui::Order::Middle);
        assert_eq!(dialog_panel_order(), egui::Order::Foreground);
        assert!(dialog_dims_studio(Dialog::Settings));
    }

    #[test]
    fn custom_dock_tabs_round_trip_in_docks_json() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = egui::Context::default();
        let mut docks = default_docks();
        docks
            .main_surface_mut()
            .push_to_focused_leaf(DockTab::Custom("custom-dash".into()));
        for _ in 0..3 {
            let _ = frame(&ctx, &mut docks, vec![]);
        }
        save_docks(dir.path(), &docks);
        let loaded = load_docks(dir.path());
        assert!(loaded
            .main_surface()
            .find_tab(&DockTab::Custom("custom-dash".into()))
            .is_some());
        let mut loaded = loaded;
        prune_custom_tabs(&mut loaded, &[]);
        assert!(loaded
            .main_surface()
            .find_tab(&DockTab::Custom("custom-dash".into()))
            .is_none());
        assert!(loaded.main_surface().find_tab(&DockTab::Preview).is_some());
    }

    #[test]
    fn removing_a_custom_dock_prunes_its_tab_and_persists() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = crate::model::Studio::default();
        let id = custom_docks::add_custom_dock(
            &mut studio.custom_docks,
            "Chat popout",
            "https://example.test/chat",
        )
        .unwrap();
        persist::save_studio(dir.path(), &studio).unwrap();
        let mut docks = default_docks();
        docks
            .main_surface_mut()
            .push_to_focused_leaf(DockTab::Custom(id.clone()));
        save_docks(dir.path(), &docks);
        assert!(custom_docks::remove_custom_dock(
            &mut studio.custom_docks,
            &id
        ));
        persist::save_studio(dir.path(), &studio).unwrap();
        assert!(prune_custom_tabs(&mut docks, &studio.custom_docks));
        save_docks(dir.path(), &docks);
        let loaded_studio = persist::load_studio(dir.path());
        let loaded_docks = load_docks(dir.path());
        assert!(loaded_studio.custom_docks.is_empty());
        assert!(loaded_docks
            .main_surface()
            .find_tab(&DockTab::Custom(id))
            .is_none());
        assert!(loaded_docks
            .main_surface()
            .find_tab(&DockTab::Preview)
            .is_some());
    }

    fn leaf_active(docks: &egui_dock::DockState<DockTab>, tab: &DockTab) -> DockTab {
        let (node, _) = docks.main_surface().find_tab(tab).expect("tab");
        let leaf = docks.main_surface()[node].get_leaf().expect("leaf");
        leaf.tabs[leaf.active.0].clone()
    }

    fn click_with_jitter(
        ctx: &egui::Context,
        docks: &mut egui_dock::DockState<DockTab>,
        start: egui::Pos2,
        jitter: egui::Vec2,
    ) {
        let _ = frame(ctx, docks, vec![]);
        let _ = frame(
            ctx,
            docks,
            vec![egui::Event::PointerButton {
                pos: start,
                button: egui::PointerButton::Primary,
                pressed: true,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        let moved = start + jitter;
        let _ = frame(ctx, docks, vec![egui::Event::PointerMoved(moved)]);
        let _ = frame(
            ctx,
            docks,
            vec![egui::Event::PointerButton {
                pos: moved,
                button: egui::PointerButton::Primary,
                pressed: false,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        let _ = frame(ctx, docks, vec![]);
    }

    #[test]
    fn click_with_slight_jitter_switches_dock_tabs_without_reordering() {
        let ctx = egui::Context::default();
        let mut docks = default_docks();
        let output = frame(&ctx, &mut docks, vec![]);
        let clips = text_center(&output, "Clips");
        let before = docks
            .main_surface()
            .find_tab(&DockTab::Controls)
            .expect("controls");
        click_with_jitter(&ctx, &mut docks, clips, egui::vec2(3.0, 7.0));
        assert_eq!(leaf_active(&docks, &DockTab::Clips), DockTab::Clips);
        let after = docks
            .main_surface()
            .find_tab(&DockTab::Controls)
            .expect("controls");
        assert_eq!(before.0, after.0, "jitter must not drag the Controls tab");
        assert_eq!(
            docks
                .main_surface()
                .find_tab(&DockTab::Clips)
                .expect("clips")
                .0,
            before.0
        );
    }
}

#[cfg(test)]
mod click_drag_tests {
    use super::*;
    use crate::model::SourceKind;

    fn run_rows(
        ctx: &egui::Context,
        studio: &mut Studio,
        selected: &mut Option<usize>,
        events: Vec<egui::Event>,
    ) -> egui::FullOutput {
        let mut input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(280.0, 420.0),
            )),
            events,
            ..Default::default()
        };
        input.time = Some(ctx.cumulative_pass_nr() as f64 * 0.05);
        ctx.options_mut(|opt| opt.input_options.max_click_dist = DRAG_REORDER_PX);
        let mut output = ctx.run_ui(input, |ui| {
            let mut pick = None;
            let mut scene_reorder = None;
            for i in 0..studio.scenes.len() {
                let name = studio.scenes[i].name.clone();
                let (rect, resp) = ui.allocate_exact_size(
                    Vec2::new(ui.available_width(), 36.0),
                    Sense::click_and_drag(),
                );
                ui.painter().text(
                    rect.left_center() + Vec2::new(10.0, 0.0),
                    egui::Align2::LEFT_CENTER,
                    name,
                    theme::sans(14.0),
                    BONE,
                );
                if row_pressed_or_clicked(&resp) {
                    pick = Some(i);
                }
                begin_row_drag(&resp, i);
                if let Some(from) = resp.dnd_release_payload::<usize>() {
                    scene_reorder = Some((*from, i));
                }
            }
            if let Some((from, to)) = scene_reorder {
                studio.reorder_scene(from, to);
            }
            if let Some(i) = pick {
                studio.preview_scene = i;
                studio.program_scene = i;
            }
            ui.add_space(12.0);
            let count = studio.preview().sources.len();
            let mut source_reorder = None;
            for visual in 0..count {
                let i = count - 1 - visual;
                let name = studio.preview().sources[i].name.clone();
                let row = ui
                    .selectable_label(*selected == Some(i), name)
                    .interact(Sense::click_and_drag());
                if row_pressed_or_clicked(&row) {
                    *selected = Some(i);
                }
                begin_row_drag(&row, i);
                if let Some(from) = row.dnd_release_payload::<usize>() {
                    source_reorder = Some((*from, i));
                }
            }
            if let Some((from, to)) = source_reorder {
                if let Some(next) = studio.reorder_source(from, to) {
                    *selected = Some(next);
                }
            }
        });
        output.textures_delta.clear();
        output
    }

    fn click_jitter(
        ctx: &egui::Context,
        studio: &mut Studio,
        selected: &mut Option<usize>,
        start: egui::Pos2,
    ) {
        let _ = run_rows(ctx, studio, selected, vec![]);
        let _ = run_rows(
            ctx,
            studio,
            selected,
            vec![egui::Event::PointerButton {
                pos: start,
                button: egui::PointerButton::Primary,
                pressed: true,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        let moved = start + egui::vec2(4.0, 5.0);
        let _ = run_rows(
            ctx,
            studio,
            selected,
            vec![egui::Event::PointerMoved(moved)],
        );
        let _ = run_rows(
            ctx,
            studio,
            selected,
            vec![egui::Event::PointerButton {
                pos: moved,
                button: egui::PointerButton::Primary,
                pressed: false,
                modifiers: egui::Modifiers::NONE,
            }],
        );
        let _ = run_rows(ctx, studio, selected, vec![]);
    }

    fn text_center(output: &egui::FullOutput, label: &str) -> egui::Pos2 {
        for clipped in &output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                if text.galley.text() == label {
                    return text.pos + text.galley.size() * 0.5;
                }
            }
        }
        panic!("missing label {label}");
    }

    #[test]
    fn click_with_slight_jitter_switches_scenes_and_sources_without_reordering() {
        let ctx = egui::Context::default();
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Test);
        studio.add_source(SourceKind::Color);
        let scene_names: Vec<_> = studio
            .scenes
            .iter()
            .map(|scene| scene.name.clone())
            .collect();
        let source_names: Vec<_> = studio
            .preview()
            .sources
            .iter()
            .map(|source| source.name.clone())
            .collect();
        let mut selected = Some(0);
        let output = run_rows(&ctx, &mut studio, &mut selected, vec![]);
        let color = text_center(&output, "Color");
        click_jitter(&ctx, &mut studio, &mut selected, color);
        let color_index = studio
            .preview()
            .sources
            .iter()
            .position(|source| source.name == "Color")
            .expect("color");
        assert_eq!(selected, Some(color_index));
        assert_eq!(
            studio
                .preview()
                .sources
                .iter()
                .map(|source| source.name.clone())
                .collect::<Vec<_>>(),
            source_names
        );

        let output = run_rows(&ctx, &mut studio, &mut selected, vec![]);
        let camera = text_center(&output, "Camera");
        click_jitter(&ctx, &mut studio, &mut selected, camera);
        assert_eq!(studio.preview().name, "Camera");
        assert_eq!(studio.program_scene, studio.preview_scene);
        assert_eq!(
            studio
                .scenes
                .iter()
                .map(|scene| scene.name.clone())
                .collect::<Vec<_>>(),
            scene_names
        );
    }

    #[test]
    fn drag_reorder_starts_only_after_the_click_threshold() {
        assert_eq!(DRAG_REORDER_PX, 10.0);
        assert!(4.0_f32.hypot(5.0) < DRAG_REORDER_PX);
        assert!(12.0 >= DRAG_REORDER_PX);
    }
}

#[cfg(test)]
mod bot_awake_tests {
    use super::*;
    use crate::model::SourceKind;

    #[test]
    fn set_bot_awake_does_not_insert_a_cohost_source() {
        let mut studio = Studio::default();
        let before: Vec<_> = studio
            .preview()
            .sources
            .iter()
            .map(|source| source.kind)
            .collect();
        apply_bot_awake(&mut studio, true);
        assert!(studio.bot_awake);
        assert_eq!(
            studio
                .preview()
                .sources
                .iter()
                .map(|source| source.kind)
                .collect::<Vec<_>>(),
            before
        );
        assert!(!studio
            .preview()
            .sources
            .iter()
            .any(|source| source.kind == SourceKind::Cohost));
        studio.add_source(SourceKind::Cohost);
        assert!(studio
            .preview()
            .sources
            .iter()
            .any(|source| source.kind == SourceKind::Cohost));
    }

    #[test]
    fn custom_destination_delete_clears_the_key_and_keeps_a_neighbor_selected() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.destinations.push(crate::model::Destination {
            id: "custom-1".into(),
            label: "Custom 1".into(),
            enabled: true,
            custom: true,
            server: "rtmp://custom.example/live".into(),
            key_hint: String::new(),
        });
        studio.destinations.push(crate::model::Destination {
            id: "custom-2".into(),
            label: "Custom 2".into(),
            enabled: false,
            custom: false,
            server: "rtmp://custom2.example/live".into(),
            key_hint: String::new(),
        });
        crate::persist::save_studio(dir.path(), &studio).unwrap();
        crate::account::save_stream_key(
            dir.path(),
            "custom-1",
            "rtmp://custom.example/live",
            "custom-one-key",
        )
        .unwrap();
        crate::account::save_stream_key(
            dir.path(),
            "custom-2",
            "rtmp://custom2.example/live",
            "custom-two-key",
        )
        .unwrap();
        crate::account::save_stream_key(
            dir.path(),
            "rumble",
            "rtmp://rtmp.rumble.com/live",
            "rumble-keep",
        )
        .unwrap();
        let ids: Vec<String> = studio
            .destinations
            .iter()
            .map(|dest| dest.id.clone())
            .collect();
        assert!(ids.iter().any(|id| id.starts_with("custom")));
        assert!(studio.remove_custom_destination("custom-1"));
        crate::account::remove_stream_key(dir.path(), "custom-1").unwrap();
        assert!(!studio.destinations.iter().any(|dest| dest.id == "custom-1"));
        assert!(studio.destinations.iter().any(|dest| dest.id == "custom-2"));
        let keys = crate::account::load_stream_keys(dir.path());
        assert!(keys.get("custom-1").is_none());
        assert_eq!(keys["custom-2"].key, "custom-two-key");
        assert_eq!(keys["rumble"].key, "rumble-keep");
        assert_eq!(
            destination_after_delete(&ids, "custom-1", "custom-1"),
            "custom-2"
        );
        assert_eq!(
            destination_after_delete(&ids, "custom-1", "rumble"),
            "rumble"
        );
        assert!(studio.remove_custom_destination("custom-2"));
        crate::account::remove_stream_key(dir.path(), "custom-2").unwrap();
        assert!(!studio
            .destinations
            .iter()
            .any(|dest| dest.id.starts_with("custom")));
        assert!(crate::account::load_stream_keys(dir.path())
            .get("custom-2")
            .is_none());
        assert!(!studio.remove_custom_destination("rumble"));
    }

    #[test]
    fn scene_switch_drops_a_source_index_past_the_new_scene() {
        assert_eq!(clamp_source_index(Some(2), 1), None);
        assert_eq!(clamp_source_index(Some(0), 1), Some(0));
        assert_eq!(clamp_source_index(None, 3), None);
    }
}

fn clamp_source_index(selected: Option<usize>, len: usize) -> Option<usize> {
    selected.filter(|index| *index < len)
}
