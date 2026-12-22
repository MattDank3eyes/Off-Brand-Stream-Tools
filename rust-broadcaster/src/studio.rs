use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use eframe::egui::{self, Color32, Pos2, Rect, Sense, Stroke, Vec2};

use crate::account::{self, AccountStatus};
use crate::audio::{self, Levels, MicTap};
use crate::capture;
use crate::chat::ChatHub;
use crate::clips::{self, ReplayTap};
use crate::media::MediaHub;
use crate::model::{SourceKind, Studio};
use crate::overlay::{self, HostedWidget};
use crate::persist;
use crate::program::ProgramBus;
use crate::session::LiveSession;
use crate::theme::{self, AMBER, BONE, MUTED, PANEL, PANEL_RAISED, PREVIEW, RULE, TALLY};
use crate::tray::{TrayCmd, TrayHandle};
use crate::tts::Speaker;
use crate::updater;
use crate::{APP_NAME, VERSION};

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
}

pub struct StudioApp {
    pub studio: Studio,
    profile: PathBuf,
    preview: Option<egui::TextureHandle>,
    program_view: Option<egui::TextureHandle>,
    program_gen: u64,
    logo: Option<egui::TextureHandle>,
    team: crate::team::TeamHub,
    team_draft: String,
    chat_tab: u8,
    tick: u64,
    selected_source: Option<usize>,
    dialog: Dialog,
    toast: String,
    levels: Levels,
    account: AccountStatus,
    update_note: String,
    update_rx: Option<Receiver<UpdateMsg>>,
    update_check: Option<updater::UpdateCheck>,
    update_ready: Option<PathBuf>,
    update_progress: Option<(u64, Option<u64>)>,
    started: Instant,
    click: Option<ClickThrough>,
    last_error: String,
    screen_note: String,
    camera_note: String,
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
    mic: MicTap,
    tray: TrayHandle,
    widgets: Vec<HostedWidget>,
    overlay_token: String,
    spoken: usize,
    sign_in: Option<Receiver<Result<AccountStatus, String>>>,
    key_dest: String,
    key_server: String,
    key_secret: String,
    key_note: String,
    drag: Option<CanvasDrag>,
    alert_until: Option<Instant>,
    docks: egui_dock::DockState<DockTab>,
    dock_cmds: Vec<DockCmd>,
    open_tabs: [bool; 9],
    docks_live: bool,
    left_layout: Option<egui_dock::DockState<DockTab>>,
    replay: Option<ReplayTap>,
    clip_hold: Vec<u8>,
    clip_note: String,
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
        studio.sort_destinations();
        crate::encode::prefer_hardware(&mut studio);
        let encoder_note = crate::encode::encoder_report(studio.software_encode);
        let encoder_name = crate::encode::pick_encoder(studio.software_encode);
        let docks = load_docks(&profile);
        studio.live = false;
        studio.recording = false;
        studio.alert_banner.clear();
        let wizard_done = studio.wizard_done;
        if click_dir.is_some() {
            std::env::set_var("OBST_TEST_CAMERA", "1");
        }
        let restored = account::restore(&profile, account::ACCOUNT_ORIGIN);
        if restored.signed_in {
            studio.account_name = restored.name.clone();
            let _ = persist::save_studio(&profile, &studio);
        }
        let session = account::load_session(&profile);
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
        let mic_rnnoise = studio.mic_filters.rnnoise;
        let media = MediaHub::start();
        let program = ProgramBus::start(
            studio.clone(),
            media.camera.clone(),
            media.screen.clone(),
            media.window.clone(),
            media.game.clone(),
            media.cutout.clone(),
        );
        Self {
            studio,
            profile,
            preview: None,
            program_view: None,
            program_gen: 0,
            logo: None,
            team: crate::team::TeamHub::start(account::ACCOUNT_ORIGIN.into(), session.clone()),
            team_draft: String::new(),
            chat_tab: 0,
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
            update_rx: None,
            update_check: None,
            update_ready: None,
            update_progress: None,
            started: Instant::now(),
            click,
            last_error: String::new(),
            screen_note: String::new(),
            camera_note: String::new(),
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
            chat: ChatHub::start(account::ACCOUNT_ORIGIN.into(), session.clone()),
            speaker: Speaker::start(),
            mic: MicTap::start(mic_rnnoise),
            tray: TrayHandle::start(),
            widgets: overlay::fetch_catalog(account::ACCOUNT_ORIGIN, &session.cookie)
                .unwrap_or_default(),
            overlay_token: String::new(),
            spoken: 0,
            sign_in: None,
            key_dest: "kick".into(),
            key_server: String::new(),
            key_secret: String::new(),
            key_note: String::new(),
            drag: None,
            alert_until: None,
            docks,
            dock_cmds: Vec::new(),
            open_tabs: [true; 9],
            docks_live: true,
            left_layout: None,
            replay: None,
            clip_hold: Vec::new(),
            clip_note: String::new(),
        }
    }

    fn persist_now(&mut self) {
        if let Err(err) = persist::save_studio(&self.profile, &self.studio) {
            eprintln!("save failed: {err}");
        }
        if self.docks_live {
            save_docks(&self.profile, &self.docks);
        }
        self.dirty = false;
        self.last_save = Instant::now();
    }

    fn refresh_preview(&mut self, ctx: &egui::Context) {
        self.tick = self.tick.wrapping_add(1);
        self.media.sync(&self.studio);
        self.program.publish_studio(&self.studio);
        let (generation, rgba) = if self.studio.studio_mode {
            self.program.latest_preview()
        } else {
            self.program.latest()
        };
        if generation != self.preview_gen
            && rgba.len() == (crate::CANVAS_W * crate::CANVAS_H * 4) as usize
        {
            let image = egui::ColorImage::from_rgba_unmultiplied(
                [crate::CANVAS_W as usize, crate::CANVAS_H as usize],
                &rgba,
            );
            match &mut self.preview {
                Some(tex) => tex.set(image, egui::TextureOptions::NEAREST),
                None => {
                    self.preview =
                        Some(ctx.load_texture("preview", image, egui::TextureOptions::NEAREST));
                }
            }
            self.preview_gen = generation;
            self.preview_frames += 1;
        }
        let (program_gen, program_rgba) = self.program.latest();
        if program_gen != self.program_gen
            && program_rgba.len() == (crate::CANVAS_W * crate::CANVAS_H * 4) as usize
        {
            let image = egui::ColorImage::from_rgba_unmultiplied(
                [crate::CANVAS_W as usize, crate::CANVAS_H as usize],
                &program_rgba,
            );
            match &mut self.program_view {
                Some(tex) => tex.set(image, egui::TextureOptions::NEAREST),
                None => {
                    self.program_view =
                        Some(ctx.load_texture("program", image, egui::TextureOptions::NEAREST));
                }
            }
            self.program_gen = program_gen;
        }
        if self.preview_mark.elapsed().as_secs_f32() >= 1.0 {
            self.preview_fps =
                self.preview_frames as f32 / self.preview_mark.elapsed().as_secs_f32();
            self.preview_frames = 0;
            self.preview_mark = Instant::now();
        }
        self.drain_chat();
        self.drain_tray(ctx);
        self.handle_hotkeys(ctx);
        if let Some(rx) = &self.sign_in {
            if let Ok(result) = rx.try_recv() {
                match result {
                    Ok(status) => {
                        self.studio.account_name = status.name.clone();
                        self.account = status;
                        let session = account::load_session(&self.profile);
                        self.team.set_cookie(session.cookie);
                        self.dirty = true;
                    }
                    Err(err) => self.account.note = err,
                }
                self.sign_in = None;
            }
        }
        if self
            .alert_until
            .is_some_and(|until| Instant::now() >= until)
        {
            self.studio.alert_banner.clear();
            self.alert_until = None;
        }
        self.mic.set_rnnoise(self.studio.mic_filters.rnnoise);
        let mic = self.mic.levels.lock().clone();
        self.levels.mic = mic.mic;
        self.levels.alert = if self.studio.alert_banner.is_empty() {
            -60.0
        } else {
            -18.0
        };
        if let Some(session) = self.program.live_session() {
            let session = session.lock();
            session.attach_mic(self.mic.pcm.clone());
            let strip = self.studio.mixer.iter().find(|strip| strip.id == "mic");
            let volume = strip.map(|strip| strip.volume).unwrap_or(0.8);
            let muted = strip.map(|strip| strip.muted).unwrap_or(false);
            session.set_mix(volume, muted, self.studio.master_mute);
            if let Some(err) = session.error() {
                self.last_error = err;
            }
        }
        if !self.media.note.is_empty() {
            self.camera_note = self.media.note.clone();
        }
        // 30 Hz matches the preview. A faster wake makes the window drop clicks
        // while capture and the compositor are busy. Dragging still tracks at 60 Hz.
        let delay = if self.drag.is_some() { 16 } else { 33 };
        ctx.request_repaint_after(Duration::from_millis(delay));
    }

    fn drain_chat(&mut self) {
        let lines = self.chat.snapshot();
        if lines.len() != self.studio.chat.len() {
            if self.studio.chat_tts {
                for line in lines.iter().skip(self.spoken) {
                    self.speaker
                        .say(&format!("{} says {}", line.user, line.text));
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
        match LiveSession::start(&self.studio, &self.profile, self.studio.recording) {
            Ok(session) => {
                let notes = session.output_notes.lock().clone();
                self.program.attach_live(session);
                self.studio.live = true;
                self.toast = if notes.is_empty() {
                    "Streaming. One encode is shared by every destination that is on.".into()
                } else {
                    format!("Streaming. {}", notes.join(" "))
                };
            }
            Err(err) => {
                self.last_error = crate::redact::redact(&err.to_string());
                self.toast = format!("Could not start the encode: {}", self.last_error);
            }
        }
    }

    fn stop_stream(&mut self) {
        if self.studio.recording {
            if let Some(session) = self.program.live_session() {
                // The recording reads the same encode. Stop only the RTMP copies.
                session.lock().stop_outputs();
            }
            self.studio.live = false;
            self.last_error.clear();
            self.toast = "Streaming stopped. The recording is still running.".into();
            return;
        }
        if let Some(mut session) = self.program.take_live() {
            session.stop_all();
        }
        self.studio.live = false;
        self.toast = "Idle.".into();
    }

    fn toggle_record(&mut self) {
        if self.studio.recording {
            if let Some(session) = self.program.live_session() {
                session.lock().stop_recording();
                if !self.studio.live {
                    session.lock().stop_encode();
                    let _ = self.program.take_live();
                }
            }
            self.studio.recording = false;
            self.toast = "Recording stopped.".into();
            return;
        }
        if self.program.live_session().is_none() {
            match LiveSession::start(&self.studio, &self.profile, true) {
                Ok(session) => {
                    self.program.attach_live(session);
                }
                Err(err) => {
                    self.toast = format!("Recording did not start: {err}");
                    return;
                }
            }
        } else if let Some(session) = self.program.live_session() {
            let _ = session.lock().start_recording(&self.profile);
        }
        self.studio.recording = true;
        self.toast = "Recording the same encode to an MKV.".into();
    }
}

fn click_dir_skip_wizard(click: &Option<ClickThrough>) -> bool {
    click.is_some()
}

impl eframe::App for StudioApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.refresh_preview(&ctx);
        self.drive_click_through(&ctx);
        self.poll_updates(&ctx);

        egui::Panel::top("rail")
            .exact_size(56.0)
            .frame(
                egui::Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(12.0)
                    .corner_radius(0.0),
            )
            .show(ui, |ui| self.top_rail(ui));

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
        if ui.input(|input| input.key_pressed(egui::Key::F8))
            && !ui.ctx().egui_wants_keyboard_input()
        {
            self.save_clip();
        }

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
        self.apply_dock_cmds();

        self.dialogs(ui);
        self.dirty = true;
        if self.last_save.elapsed() >= Duration::from_secs(2) {
            self.persist_now();
        }
    }

    fn on_exit(&mut self) {
        if let Some(mut session) = self.program.take_live() {
            session.stop_all();
        }
        self.mic.stop();
        self.chat.stop();
        self.program.stop();
        if let Some(mut replay) = self.replay.take() {
            replay.stop();
        }
        self.persist_now();
    }
}

impl StudioApp {
    fn top_rail(&mut self, ui: &mut egui::Ui) {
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
                    .color(AMBER),
            );
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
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
                if icon_button(ui, Icon::Settings, "Stream settings") {
                    self.dialog = Dialog::Settings;
                }
                if icon_button(ui, Icon::Account, "Account") {
                    self.account = account::open_account(&self.profile, account::ACCOUNT_ORIGIN);
                    if self.account.signed_in {
                        self.studio.account_name = self.account.name.clone();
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
            });
        });
    }

    fn scenes_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "SCENES");
        let mut pick = None;
        for (i, scene) in self.studio.scenes.iter().enumerate() {
            let selected = i == self.studio.preview_scene;
            let program = self.studio.studio_mode && i == self.studio.program_scene;
            let fill = if selected { PANEL_RAISED } else { PANEL };
            let stroke = if program {
                Stroke::new(2.0, TALLY)
            } else if selected {
                Stroke::new(1.0, AMBER)
            } else {
                Stroke::new(1.0, RULE)
            };
            let (rect, resp) =
                ui.allocate_exact_size(Vec2::new(ui.available_width(), 36.0), Sense::click());
            ui.painter()
                .rect(rect, 8.0, fill, stroke, egui::StrokeKind::Inside);
            ui.painter().text(
                rect.left_center() + Vec2::new(10.0, 0.0),
                egui::Align2::LEFT_CENTER,
                &scene.name,
                theme::sans(14.0),
                BONE,
            );
            if resp.clicked() {
                pick = Some(i);
            }
        }
        if let Some(i) = pick {
            self.studio.pick_scene(i);
            self.dirty = true;
        }
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            if ui.button("+").clicked() {
                let n = self.studio.scenes.len() + 1;
                self.studio.add_scene(&format!("Scene {n}"));
            }
            if ui.button("-").clicked() {
                self.studio.remove_scene();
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

    fn transitions_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "TRANSITIONS");
        egui::ComboBox::from_id_salt("transition-kind")
            .selected_text(crate::transitions::TransitionKind::parse(&self.studio.transition).label())
            .show_ui(ui, |ui| {
                for kind in crate::transitions::KINDS {
                    if ui
                        .selectable_label(self.studio.transition == kind.id(), kind.label())
                        .clicked()
                    {
                        self.studio.transition = kind.id().into();
                        self.dirty = true;
                    }
                }
            });
        ui.add(egui::Slider::new(&mut self.studio.transition_ms, 0..=2000).text("ms"));
        ui.add(egui::Slider::new(&mut self.studio.transition_softness, 0.02..=0.25).text("soft edge"));
        if self.studio.transition == "fade-to-color" {
            ui.horizontal(|ui| {
                ui.label("Color");
                ui.add(egui::DragValue::new(&mut self.studio.transition_fade_rgb[0]).range(0..=255));
                ui.add(egui::DragValue::new(&mut self.studio.transition_fade_rgb[1]).range(0..=255));
                ui.add(egui::DragValue::new(&mut self.studio.transition_fade_rgb[2]).range(0..=255));
            });
        }
        if self.studio.transition == "luma-wipe" {
            ui.horizontal(|ui| {
                for kind in [
                    crate::transitions::LumaKind::Linear,
                    crate::transitions::LumaKind::Radial,
                    crate::transitions::LumaKind::Clock,
                    crate::transitions::LumaKind::BarnDoor,
                ] {
                    if ui
                        .selectable_label(self.studio.transition_luma == kind.id(), kind.label())
                        .clicked()
                    {
                        self.studio.transition_luma = kind.id().into();
                    }
                }
            });
        }
        if self.studio.transition == "stinger" {
            ui.label("WebM with alpha");
            ui.text_edit_singleline(&mut self.studio.stinger_path);
            ui.add(egui::Slider::new(&mut self.studio.stinger_point_ms, 0..=2000).text("cut ms"));
        }
        ui.horizontal(|ui| {
            if ui.button("Preview").clicked() {
                self.studio.begin_preview_transition();
            }
            if ui.button("Transition").clicked() {
                self.studio.take();
            }
        });
        ui.label(
            egui::RichText::new("Preview plays the look here. Transition sends it to program, stream, and recording.")
                .color(MUTED)
                .small(),
        );
    }

    fn sources_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "SOURCES");
        let count = self.studio.preview().sources.len();
        // The top row is the front of the canvas. Paint order is the reverse.
        for visual in 0..count {
            let i = count - 1 - visual;
            let (name, visible) = {
                let src = &self.studio.preview().sources[i];
                (src.name.clone(), src.visible)
            };
            let selected = self.selected_source == Some(i);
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
                if ui.selectable_label(selected, name).clicked() {
                    self.selected_source = Some(i);
                }
            });
        }
        ui.add_space(6.0);
        ui.menu_button("Add source", |ui| {
            for kind in SourceKind::add_menu() {
                if ui.button(kind.label()).clicked() {
                    let index = self.studio.add_source(*kind);
                    self.selected_source = Some(index);
                    if matches!(kind, SourceKind::Screen | SourceKind::Window | SourceKind::Game) {
                        self.screen_note = "Opening the desktop picker. The source stays in the scene if the picker is cancelled.".into();
                        self.persist_now();
                    }
                    if matches!(kind, SourceKind::Camera | SourceKind::Capture) {
                        let devices = capture::list_v4l2();
                        self.camera_note = if devices.is_empty() {
                            "No V4L2 camera or capture card is present on this machine.".into()
                        } else {
                            format!("{} device(s) listed.", devices.len())
                        };
                    }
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
        egui::ScrollArea::vertical()
            .id_salt("stream-details")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.set_max_width(ui.available_width());
                section_label(ui, "STREAM");
                ui.label(egui::RichText::new("Title").color(MUTED).small());
                ui.add(
                    egui::TextEdit::singleline(&mut self.studio.title)
                        .desired_width(ui.available_width())
                        .hint_text("Stream title"),
                );
                ui.add_space(4.0);
                ui.label(egui::RichText::new("Category").color(MUTED).small());
                ui.add(
                    egui::TextEdit::singleline(&mut self.studio.category)
                        .desired_width(ui.available_width())
                        .hint_text("Category"),
                );
                ui.add_space(8.0);
                section_label(ui, "DESTINATIONS");
                ui.label(
                    egui::RichText::new("On or off. One Start Streaming control.")
                        .color(MUTED)
                        .small(),
                );
                for dest in &mut self.studio.destinations {
                    ui.horizontal(|ui| {
                        switch(ui, &mut dest.enabled);
                        let color = if dest.id == "kick" { theme::KICK } else { BONE };
                        ui.label(egui::RichText::new(&dest.label).color(color));
                    });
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
                    self.studio.sort_destinations();
                }
                ui.add_space(8.0);
                section_label(ui, "WIDGETS");
                ui.spacing_mut().item_spacing.y = 2.0;
                for widget in &mut self.studio.widgets {
                    check(ui, &mut widget.on, &widget.label);
                }
                ui.spacing_mut().item_spacing.y = 6.0;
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
                let fps = self
                    .program
                    .live_session()
                    .map(|session| session.lock().profile.fps)
                    .unwrap_or(self.studio.output_fps);
                ui.label(format!(
                    "Output  {}   {} fps   {} kbps",
                    self.studio.output_size, fps, self.studio.video_kbps
                ));
                ui.label(format!("Version  {VERSION}"));
                ui.label(
                    egui::RichText::new("One encode. Destinations only turn that copy on or off.")
                        .color(MUTED)
                        .small(),
                );
                if !self.update_note.is_empty() {
                    ui.label(egui::RichText::new(&self.update_note).color(MUTED).small());
                }
            });
    }

    fn chat_panel(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            if ui.selectable_label(self.chat_tab == 0, "Stream").clicked() {
                self.chat_tab = 0;
            }
            let team = self.team.snapshot();
            if team.on_team && ui.selectable_label(self.chat_tab == 1, "Team").clicked() {
                self.chat_tab = 1;
            }
            if team.on_team && ui.selectable_label(self.chat_tab == 2, "Overlays").clicked() {
                self.chat_tab = 2;
            }
        });
        if self.chat_tab == 1 {
            self.team_panel(ui);
            return;
        }
        if self.chat_tab == 2 {
            self.overlay_panel(ui);
            return;
        }
        check(ui, &mut self.studio.chat_tts, "Read chat aloud");
        let note = self.chat.note();
        if !note.is_empty() {
            ui.label(egui::RichText::new(note).color(MUTED).small());
        }
        egui::ScrollArea::vertical()
            .id_salt("docked-chat")
            .auto_shrink([false, false])
            .stick_to_bottom(true)
            .show(ui, |ui| {
                ui.set_max_width(ui.available_width());
                if self.studio.chat.is_empty() {
                    ui.label(
                        egui::RichText::new("No chat yet. Linked platforms feed this list.")
                            .color(MUTED)
                            .small(),
                    );
                }
                for line in &self.studio.chat {
                    ui.label(format!("{}  {}  {}", line.platform, line.user, line.text));
                }
            });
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
            if self.studio.live {
                ui.label(
                    egui::RichText::new("LIVE")
                        .font(theme::mono(12.0))
                        .color(TALLY),
                );
            }
        });
        let avail = ui.available_size();
        if self.studio.studio_mode {
            ui.horizontal(|ui| {
                let half = ((avail.x - 16.0) * 0.5).max(160.0);
                let h = (half * 9.0 / 16.0).min((avail.y - 28.0).max(80.0));
                let w = h * 16.0 / 9.0;
                ui.vertical(|ui| {
                    ui.label(egui::RichText::new("PREVIEW").font(theme::mono(11.0)).color(PREVIEW));
                    let (rect, response) =
                        ui.allocate_exact_size(Vec2::new(w, h), Sense::click_and_drag());
                    paint_canvas(ui, rect, self.preview.as_ref());
                    self.edit_canvas(ui, rect, &response);
                });
                ui.vertical(|ui| {
                    ui.label(egui::RichText::new("PROGRAM").font(theme::mono(11.0)).color(TALLY));
                    let (rect, _) = ui.allocate_exact_size(Vec2::new(w, h), Sense::hover());
                    paint_canvas(ui, rect, self.program_view.as_ref());
                });
            });
            if ui.button("Transition").clicked() {
                self.studio.take();
            }
            return;
        }
        let mut w = avail.x;
        let mut h = w * 9.0 / 16.0;
        if h > avail.y - 8.0 {
            h = (avail.y - 8.0).max(80.0);
            w = h * 16.0 / 9.0;
        }
        let (rect, response) = ui.allocate_exact_size(Vec2::new(w, h), Sense::click_and_drag());
        paint_canvas(ui, rect, self.preview.as_ref());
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
                // A click, including a click on the source list, must not resize.
                // Size changes only after the pointer actually moves on the canvas.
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
                    Stroke::new(1.5, AMBER),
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
                            Stroke::new(1.0, AMBER),
                            egui::StrokeKind::Outside,
                        );
                    }
                }
            }
        }
    }

    fn dock(&mut self, ui: &mut egui::Ui) {
        egui::ScrollArea::vertical()
            .id_salt("mixer-scroll")
            .max_height(ui.available_height())
            .auto_shrink([false, false])
            .show(ui, |ui| self.mixer_body(ui));
    }

    fn mixer_body(&mut self, ui: &mut egui::Ui) {
        let levels = self.levels.clone();
        let master = self.studio.master_mute;
        ui.vertical(|ui| {
            ui.allocate_ui_with_layout(
                Vec2::new(ui.available_width(), ui.available_height()),
                egui::Layout::top_down(egui::Align::Min),
                |ui| {
                    section_label(ui, "MIXER");
                    for strip in &mut self.studio.mixer {
                        let db = match strip.id.as_str() {
                            "card" => levels.card,
                            "desktop" => levels.desktop,
                            "mic" => levels.mic,
                            _ => levels.alert,
                        };
                        ui.horizontal(|ui| {
                            ui.label(egui::RichText::new(&strip.label).color(BONE).small());
                            check(ui, &mut strip.muted, "Mute");
                            ui.spacing_mut().slider_width = 160.0;
                            ui.add(
                                egui::Slider::new(&mut strip.volume, 0.0..=1.0).show_value(false),
                            );
                        });
                        meter_bar(ui, audio::meter_fill(db), strip.muted || master);
                    }
                    ui.horizontal(|ui| {
                        check(ui, &mut self.studio.master_mute, "Master mute");
                        if ui.button("Mic filters").clicked() {
                            self.dialog = Dialog::Audio;
                        }
                    });
                },
            );
        });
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
        check(ui, &mut self.studio.portrait_guides, "Portrait safe area");
        ui.horizontal(|ui| {
            if ui.button("Starting Soon").clicked() {
                self.studio.start_countdown("Starting Soon", 180);
            }
            if ui.button("BRB").clicked() {
                self.studio.start_countdown("BRB", 120);
            }
            if ui.button("Ending").clicked() {
                self.studio.start_countdown("Ending", 60);
            }
        });
        if ui.button("Pre-flight check").clicked() {
            self.toast = preflight(&self.studio);
        }
        if ui.button("Test alert").clicked() {
            self.studio.alert_banner = "Test tip from a supporter".into();
            self.alert_until = Some(Instant::now() + Duration::from_secs(6));
            if let Some(w) = self.studio.widgets.iter_mut().find(|w| w.id == "alerts") {
                w.on = true;
            }
            self.studio.chat.push(crate::model::ChatLine {
                platform: "Kick".into(),
                user: "supporter".into(),
                text: "Test tip".into(),
            });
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
        let want = self.program.live_session().is_some();
        if want && self.replay.is_none() {
            if let Some(session) = self.program.live_session() {
                if let Some(tap) = session.lock().add_tap() {
                    self.replay = Some(ReplayTap::start(tap, self.studio.clip_seconds));
                    self.clip_hold.clear();
                }
            }
        }
        if !want {
            if let Some(mut replay) = self.replay.take() {
                self.clip_hold = replay.buffer.lock().snapshot();
                replay.stop();
            }
        }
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
            return self.open_tabs[tab as usize];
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
                DockCmd::Reset => {
                    self.docks = default_docks();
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
        if !self.dock_open(tab) {
            self.docks.main_surface_mut().push_to_focused_leaf(tab);
        }
        if let Some(path) = self.docks.find_tab(&tab) {
            let _ = self.docks.set_active_tab(path);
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
            let mut open = self.dock_open(tab);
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
        ui.separator();
        if ui.button("Reset layout").clicked() {
            self.dock_cmds.push(DockCmd::Reset);
            ui.close();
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
                    .color(if self.studio.live { TALLY } else { BONE }),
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
            ui.label(
                egui::RichText::new(format!(
                    "{} kbps  {}",
                    self.studio.video_kbps,
                    if self.studio.live { "stream health ok" } else { "idle" }
                ))
                .font(theme::mono(12.0))
                .color(MUTED),
            );
            if let Some(session) = self.program.live_session() {
                let session = session.lock();
                let frames = session.frames();
                let fps = session.fps();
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
            Dialog::Settings => "Stream settings",
            Dialog::Help => "Help",
            Dialog::Wizard => "Setup",
            Dialog::Audio => "Microphone filters",
            Dialog::Account => "Account",
            Dialog::Chat => "Chat and TTS",
            Dialog::None => "",
        };
        let screen = ui.ctx().content_rect();
        let stage_top = screen.top() + 60.0;
        let stage_bottom = screen.bottom() - 228.0 - 36.0;
        let panel_h = (stage_bottom - stage_top - 8.0).clamp(200.0, 320.0);
        let panel_w = 420.0;
        let panel_pos = Pos2::new(
            screen.center().x - panel_w * 0.5,
            ((stage_top + stage_bottom) * 0.5 - panel_h * 0.5).max(stage_top),
        );
        let mut close = false;
        ui.ctx().all_styles_mut(|style| style.animation_time = 0.0);
        ui.ctx().request_repaint();
        let backdrop = ui.ctx().layer_painter(egui::LayerId::new(
            egui::Order::Foreground,
            egui::Id::unique("studio-dialog-backdrop"),
        ));
        backdrop.rect_filled(screen, 0.0, Color32::from_black_alpha(150));
        egui::Area::new(egui::Id::unique("studio-dialog"))
            .order(egui::Order::Tooltip)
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

    fn dialog_body(&mut self, ui: &mut egui::Ui) {
        match self.dialog {
            Dialog::None => {}
            Dialog::Properties => {
                if let Some(i) = self.selected_source {
                    if let Some(src) = self.studio.preview_mut().sources.get_mut(i) {
                        ui.label(
                            egui::RichText::new(&src.name)
                                .font(theme::semibold(16.0))
                                .color(BONE),
                        );
                        egui::Grid::new("props-grid")
                            .num_columns(2)
                            .spacing([16.0, 8.0])
                            .show(ui, |ui| {
                                form_row(ui, "X", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.x)
                                            .range(0.0..=1280.0)
                                            .speed(1.0),
                                    );
                                });
                                form_row(ui, "Y", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.y)
                                            .range(0.0..=720.0)
                                            .speed(1.0),
                                    );
                                });
                                form_row(ui, "Width", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.w)
                                            .range(16.0..=1280.0)
                                            .speed(1.0),
                                    );
                                });
                                form_row(ui, "Height", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.h)
                                            .range(16.0..=720.0)
                                            .speed(1.0),
                                    );
                                });
                                form_row(ui, "Opacity", |ui| {
                                    ui.add(
                                        egui::DragValue::new(&mut src.opacity)
                                            .range(0.0..=1.0)
                                            .speed(0.01),
                                    );
                                });
                            });
                        ui.horizontal(|ui| {
                            check(ui, &mut src.visible, "Visible");
                            check(ui, &mut src.locked, "Locked");
                        });
                        if src.kind == SourceKind::Text {
                            ui.text_edit_singleline(&mut src.text);
                        }
                    }
                } else {
                    ui.label("Select a source.");
                }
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
                ui.horizontal(|ui| {
                    ui.selectable_value(&mut self.studio.output_size, "720p".into(), "720p");
                    ui.selectable_value(&mut self.studio.output_size, "1080p".into(), "1080p");
                });
                ui.horizontal(|ui| {
                    ui.selectable_value(&mut self.studio.output_fps, 30, "30 fps");
                    ui.selectable_value(&mut self.studio.output_fps, 60, "60 fps");
                });
                ui.horizontal(|ui| {
                    ui.label("Bitrate");
                    ui.add(
                        egui::DragValue::new(&mut self.studio.video_kbps)
                            .range(1000..=12000)
                            .suffix(" kbps"),
                    );
                });
                let before = self.studio.software_encode;
                check(ui, &mut self.studio.software_encode, "Software H.264");
                if self.studio.software_encode != before {
                    self.studio.software_encode_explicit = true;
                    self.encoder_note = crate::encode::encoder_report(self.studio.software_encode);
                    self.encoder_name = crate::encode::pick_encoder(self.studio.software_encode);
                }
                ui.label(&self.encoder_note);
                ui.label("One output size is scaled inside the one encode. Destinations do not start a second encoder.");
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
                ui.label(self.mic.note.lock().clone());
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
                ui.label("Kick, Twitch, YouTube, X, and Rumble stay listed A-Z after they are linked. Signing in does not fill a stream key.");
                ui.label("Stream key");
                ui.horizontal(|ui| {
                    for dest in ["kick", "rumble", "twitch", "x", "youtube", "antislave"] {
                        ui.selectable_value(&mut self.key_dest, dest.to_string(), dest);
                    }
                });
                ui.label("Server");
                ui.text_edit_singleline(&mut self.key_server);
                ui.label("Key");
                ui.add(egui::TextEdit::singleline(&mut self.key_secret).password(true));
                if ui.button("Save stream key").clicked() {
                    match account::save_stream_key(
                        &self.profile,
                        &self.key_dest,
                        self.key_server.trim(),
                        self.key_secret.trim(),
                    ) {
                        Ok(()) => {
                            self.key_secret.clear();
                            self.key_note = format!("Saved a stream key for {}.", self.key_dest);
                        }
                        Err(err) => self.key_note = crate::redact::redact(&err.to_string()),
                    }
                }
                if !self.key_note.is_empty() {
                    ui.label(&self.key_note);
                }
                if !self.widgets.is_empty() {
                    ui.label("Hosted widgets");
                    for widget in &self.widgets {
                        ui.label(format!("{}  {}", widget.name, widget.url));
                    }
                }
            }
            Dialog::Chat => {
                check(ui, &mut self.studio.chat_tts, "Read chat aloud");
                ui.label(format!("Speech engine: {}", crate::tts::engine_name()));
                let note = self.chat.note();
                if !note.is_empty() {
                    ui.label(note);
                }
                if self.studio.chat.is_empty() {
                    ui.label("No chat yet. Linked platforms feed this list. X chat stays pending API approval.");
                }
                for line in &self.studio.chat {
                    ui.label(format!("{}  {}  {}", line.platform, line.user, line.text));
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
                    .live_session()
                    .map(|s| {
                        let session = s.lock();
                        (session.frames(), session.fps())
                    })
                    .unwrap_or((0, 0.0));
                if (frames < 45 || fps < 20.0) && self.click.as_ref().unwrap().wait < 240 {
                    return;
                }
            }
            7 => self.dialog = Dialog::Chat,
            8 => {
                self.dialog = Dialog::None;
                self.studio.alert_banner = "Test tip from a supporter".into();
                if let Some(w) = self.studio.widgets.iter_mut().find(|w| w.id == "alerts") {
                    w.on = true;
                }
            }
            9 => {
                self.studio.alert_banner.clear();
                self.dialog = Dialog::Settings;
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
                self.dialog = Dialog::None;
                self.studio.transition = "fade".into();
                self.dock_cmds.push(DockCmd::Show(DockTab::Transitions));
            }
            14 => {
                self.studio.studio_mode = true;
                self.studio.pick_scene(1);
            }
            15 => {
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
                let _ = image::save_buffer(
                    click.dir.join("program.png"),
                    &rgba,
                    crate::CANVAS_W,
                    crate::CANVAS_H,
                    image::ColorType::Rgba8,
                );
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                return;
            }
            _ => return,
        }
        // The program worker composites on its own clock. Wait until that picture
        // matches the step, or the screenshot lands on the previous frame.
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

    fn team_panel(&mut self, ui: &mut egui::Ui) {
        let snap = self.team.snapshot();
        if !snap.on_team {
            ui.label("Team chat is only for this channel's owner, admins, mods, and editors.");
            if !snap.note.is_empty() {
                ui.label(egui::RichText::new(&snap.note).color(MUTED).small());
            }
            return;
        }
        ui.label(format!("{} · {} on {}", snap.me, snap.role, snap.channel));
        if !snap.channels.is_empty() {
            ui.horizontal(|ui| {
                if ui.button("My channel").clicked() {
                    let _ = self.team.switch_channel(0);
                }
                for (id, name, role) in &snap.channels {
                    if ui.button(format!("{name} ({role})")).clicked() {
                        let _ = self.team.switch_channel(*id);
                    }
                }
            });
        }
        egui::ScrollArea::vertical()
            .id_salt("team-chat")
            .max_height(180.0)
            .stick_to_bottom(true)
            .show(ui, |ui| {
                for msg in &snap.messages {
                    ui.label(format!("{} · {}  {}", msg.role, msg.user, msg.text));
                }
            });
        ui.horizontal(|ui| {
            ui.text_edit_singleline(&mut self.team_draft);
            if ui.button("Send").clicked() {
                match self.team.send(self.team_draft.trim()) {
                    Ok(()) => self.team_draft.clear(),
                    Err(err) => self.toast = err,
                }
            }
        });
    }

    fn overlay_panel(&mut self, ui: &mut egui::Ui) {
        let snap = self.team.snapshot();
        if !snap.on_team {
            ui.label("Overlay tools follow the same team role as the website.");
            return;
        }
        let Some(overlay) = snap.overlay else {
            ui.label("Overlay controls need a signed-in website session.");
            return;
        };
        ui.label(format!(
            "Hidden {}   Alerts {}   Held {}",
            overlay.hidden,
            if overlay.paused { "paused" } else { "playing" },
            overlay.held
        ));
        if snap.can_mod_overlay {
            ui.horizontal(|ui| {
                if ui.button(if overlay.paused { "Resume alerts" } else { "Pause alerts" }).clicked() {
                    let action = if overlay.paused { "resume" } else { "pause" };
                    if let Err(err) = self.team.alert_action(action) {
                        self.toast = err;
                    }
                }
                if ui.button("Skip alert").clicked() {
                    if let Err(err) = self.team.alert_action("skip") {
                        self.toast = err;
                    }
                }
            });
        }
        if snap.can_edit_overlay {
            if ui.button(if overlay.hidden { "Show overlay" } else { "Hide overlay" }).clicked() {
                if let Err(err) = self.team.set_hidden(!overlay.hidden) {
                    self.toast = err;
                }
            }
            for (widget, on) in overlay.widgets {
                let mut value = on;
                if ui.checkbox(&mut value, &widget).changed() {
                    if let Err(err) = self.team.set_widget(&widget, value) {
                        self.toast = err;
                    }
                }
            }
        } else {
            ui.label(
                egui::RichText::new("Mods can pause and skip alerts. Editors change overlay widgets.")
                    .color(MUTED)
                    .small(),
            );
        }
    }

    fn handle_hotkeys(&mut self, ctx: &egui::Context) {
        if !self.studio.hotkeys || ctx.egui_wants_keyboard_input() {
            return;
        }
        ctx.input(|input| {
            for (i, key) in [
                egui::Key::Num1,
                egui::Key::Num2,
                egui::Key::Num3,
                egui::Key::Num4,
                egui::Key::Num5,
                egui::Key::Num6,
                egui::Key::Num7,
                egui::Key::Num8,
                egui::Key::Num9,
            ]
            .into_iter()
            .enumerate()
            {
                if input.key_pressed(key) {
                    self.studio.pick_scene(i);
                }
            }
            if input.key_pressed(egui::Key::Enter) && self.studio.studio_mode {
                self.studio.take();
            }
        });
    }
}

fn paint_canvas(ui: &mut egui::Ui, rect: Rect, tex: Option<&egui::TextureHandle>) {
    ui.painter()
        .rect_filled(rect.expand(8.0), 10.0, Color32::from_rgb(0x0a, 0x0b, 0x0d));
    let gate = Stroke::new(1.0, RULE);
    ui.painter()
        .rect_stroke(rect.expand(8.0), 10.0, gate, egui::StrokeKind::Outside);
    if let Some(tex) = tex {
        ui.painter().image(
            tex.id(),
            rect,
            Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)),
            Color32::WHITE,
        );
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
        13 => "transitions",
        14 => "studio-mode",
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
    let fill = if live { TALLY } else { AMBER };
    let text = if live {
        BONE
    } else {
        Color32::from_rgb(0x1a, 0x12, 0x0c)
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

fn switch(ui: &mut egui::Ui, on: &mut bool) {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(42.0, 20.0), Sense::click());
    let fill = if *on { AMBER } else { RULE };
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
            Stroke::new(1.0, if *on { AMBER } else { RULE }),
            egui::StrokeKind::Inside,
        );
        if *on {
            ui.painter().rect_filled(rect.shrink(3.0), 1.0, AMBER);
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

#[derive(Clone, Copy, Debug)]
enum DockCmd {
    Show(DockTab),
    Hide(DockTab),
    Reset,
    CollapseLeft,
    ExpandLeft,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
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
}

impl DockTab {
    const ALL: [DockTab; 9] = [
        DockTab::Preview,
        DockTab::Scenes,
        DockTab::Sources,
        DockTab::Transitions,
        DockTab::Mixer,
        DockTab::Controls,
        DockTab::Stream,
        DockTab::Chat,
        DockTab::Clips,
    ];

    fn title(self) -> &'static str {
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
        }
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

/// Put Scenes and Sources back on the left of the whole studio, including the
/// mixer row. Splitting only Preview leaves the mixer under the restored stack.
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
    surface.split_below(right, 0.48, vec![DockTab::Chat]);
    let [_, bottom] = surface.split_below(center, 0.58, vec![DockTab::Mixer]);
    surface.split_right(bottom, 0.58, vec![DockTab::Controls, DockTab::Clips]);
    docks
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

fn save_docks(profile: &std::path::Path, docks: &egui_dock::DockState<DockTab>) {
    let path = persist::docks_path(profile);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_vec_pretty(docks) {
        let _ = std::fs::write(path, text);
    }
}

fn dock_style(style: &egui::Style) -> egui_dock::Style {
    let mut dock = egui_dock::Style::from_egui(style);
    dock.overlay.overlay_type = egui_dock::OverlayType::HighlightedAreas;
    dock.dock_area_padding = Some(egui::Margin::same(6));
    dock.main_surface_border_stroke = Stroke::new(1.0, RULE);
    dock.main_surface_border_rounding = egui::CornerRadius::same(10);
    dock.tab_bar.bg_fill = PANEL;
    dock.tab_bar.hline_color = RULE;
    dock.tab.tab_body.bg_fill = PANEL;
    dock.tab.tab_body.stroke = Stroke::new(1.0, RULE);
    dock.tab.tab_body.corner_radius = egui::CornerRadius::same(10);
    dock.tab.tab_body.inner_margin = egui::Margin::same(10);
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
        egui::Id::new(*tab)
    }

    fn title(&mut self, tab: &mut Self::Tab) -> egui::WidgetText {
        tab.title().into()
    }

    fn is_closeable(&self, tab: &Self::Tab) -> bool {
        *tab != DockTab::Preview
    }

    fn scroll_bars(&self, tab: &Self::Tab) -> [bool; 2] {
        if *tab == DockTab::Preview {
            [false, false]
        } else {
            [false, true]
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
            assert!(
                docks.main_surface().find_tab(&tab).is_some(),
                "{} missing from the default layout",
                tab.title()
            );
        }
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
}
