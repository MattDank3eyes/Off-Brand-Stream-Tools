use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use eframe::egui::{self, Color32, Pos2, Rect, Sense, Stroke, Vec2};

use crate::account::{self, AccountStatus};
use crate::audio::{self, Levels};
use crate::capture;
use crate::composite;
use crate::model::{SourceKind, Studio};
use crate::persist;
use crate::session::LiveSession;
use crate::theme::{self, AMBER, BONE, MUTED, PANEL, PANEL_RAISED, PREVIEW, RULE, TALLY};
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
    tick: u64,
    selected_source: Option<usize>,
    dialog: Dialog,
    toast: String,
    live: Option<LiveSession>,
    record_only: bool,
    levels: Levels,
    account: AccountStatus,
    update_note: String,
    started: Instant,
    click: Option<ClickThrough>,
    last_error: String,
    screen_note: String,
    camera_note: String,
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
        theme::install(&cc.egui_ctx);
        let profile = persist::profile_dir();
        let _ = std::fs::create_dir_all(&profile);
        let mut studio = persist::load_studio(&profile);
        studio.sort_destinations();
        studio.live = false;
        studio.recording = false;
        let wizard_done = studio.wizard_done;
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
        Self {
            studio,
            profile,
            preview: None,
            tick: 0,
            selected_source: Some(0),
            dialog: if wizard_done || click_dir_skip_wizard(&click) {
                Dialog::None
            } else {
                Dialog::Wizard
            },
            toast: String::new(),
            live: None,
            record_only: false,
            levels: Levels::idle(),
            account: AccountStatus::default(),
            update_note: String::new(),
            started: Instant::now(),
            click,
            last_error: String::new(),
            screen_note: String::new(),
            camera_note: String::new(),
        }
    }

    fn persist_now(&self) {
        if let Err(err) = persist::save_studio(&self.profile, &self.studio) {
            eprintln!("save failed: {err}");
        }
    }

    fn refresh_preview(&mut self, ctx: &egui::Context) {
        self.tick = self.tick.wrapping_add(1);
        let frame = composite::render(&self.studio, self.tick, None, None);
        let image = egui::ColorImage::from_rgba_unmultiplied(
            [crate::CANVAS_W as usize, crate::CANVAS_H as usize],
            &frame.rgba,
        );
        match &mut self.preview {
            Some(tex) => tex.set(image, egui::TextureOptions::LINEAR),
            None => {
                self.preview = Some(ctx.load_texture("program", image, egui::TextureOptions::LINEAR));
            }
        }
        if let Some(session) = self.live.as_mut() {
            session.push_frame(&self.studio, self.tick);
            if let Some(err) = session.error() {
                self.last_error = err;
            }
        }
        let t = self.started.elapsed().as_secs_f32();
        let live = if self.studio.live || self.studio.recording { 1.0 } else { 0.25 };
        self.levels.card = -48.0 + 10.0 * (t * 1.7).sin().abs() * live;
        self.levels.desktop = -42.0 + 12.0 * (t * 1.1).sin().abs() * live;
        self.levels.mic = -36.0 + 14.0 * (t * 2.3).sin().abs() * live;
        self.levels.alert = if self.studio.alert_banner.is_empty() { -60.0 } else { -18.0 };
        ctx.request_repaint();
    }

    fn start_stream(&mut self) {
        if self.studio.enabled_destinations().is_empty() {
            self.toast = "Turn on at least one destination before Start Streaming.".into();
            return;
        }
        match LiveSession::start(&self.studio, &self.profile, self.studio.recording) {
            Ok(session) => {
                self.live = Some(session);
                self.studio.live = true;
                self.toast = "Streaming. One encode is shared by every destination that is on.".into();
            }
            Err(err) => {
                self.last_error = crate::redact::redact(&err.to_string());
                self.toast = format!("Could not start the encode: {}", self.last_error);
            }
        }
    }

    fn stop_stream(&mut self) {
        if self.studio.recording {
            if let Some(session) = self.live.as_mut() {
                session.stop_encode();
            }
            self.studio.live = false;
            self.toast = "Streaming stopped. The recording is still running.".into();
            return;
        }
        if let Some(mut session) = self.live.take() {
            session.stop_all();
        }
        self.studio.live = false;
        self.toast = "Idle.".into();
    }

    fn toggle_record(&mut self) {
        if self.studio.recording {
            if let Some(session) = self.live.as_mut() {
                session.stop_recording();
                if !self.studio.live {
                    session.stop_encode();
                    self.live = None;
                }
            }
            self.studio.recording = false;
            self.toast = "Recording stopped.".into();
            return;
        }
        if self.live.is_none() {
            match LiveSession::start(&self.studio, &self.profile, true) {
                Ok(session) => {
                    self.record_only = true;
                    self.live = Some(session);
                }
                Err(err) => {
                    self.toast = format!("Recording did not start: {err}");
                    return;
                }
            }
        } else if let Some(session) = self.live.as_mut() {
            let _ = session.start_recording(&self.profile);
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

        egui::Panel::top("rail")
            .exact_size(52.0)
            .frame(egui::Frame::new().fill(PANEL).stroke(Stroke::new(1.0, RULE)).inner_margin(10.0))
            .show(ui, |ui| self.top_rail(ui));

        egui::Panel::bottom("status")
            .exact_size(28.0)
            .frame(egui::Frame::new().fill(PANEL).stroke(Stroke::new(1.0, RULE)).inner_margin(6.0))
            .show(ui, |ui| self.status_bar(ui));

        egui::Panel::left("scenes")
            .exact_size(210.0)
            .frame(egui::Frame::new().fill(PANEL).stroke(Stroke::new(1.0, RULE)).inner_margin(10.0))
            .show(ui, |ui| self.scenes_panel(ui));

        egui::Panel::right("sources")
            .exact_size(280.0)
            .frame(egui::Frame::new().fill(PANEL).stroke(Stroke::new(1.0, RULE)).inner_margin(10.0))
            .show(ui, |ui| self.sources_panel(ui));

        egui::Panel::bottom("dock")
            .resizable(false)
            .exact_size(228.0)
            .min_size(228.0)
            .frame(egui::Frame::new().fill(PANEL).stroke(Stroke::new(1.0, RULE)).inner_margin(10.0))
            .show(ui, |ui| {
                ui.set_min_height(200.0);
                self.dock(ui);
            });

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(theme::BG).inner_margin(12.0))
            .show(ui, |ui| self.stage(ui));

        self.dialogs(ui);
        self.persist_now();
    }

    fn on_exit(&mut self) {
        if let Some(mut session) = self.live.take() {
            session.stop_all();
        }
        self.persist_now();
    }
}

impl StudioApp {
    fn top_rail(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.label(egui::RichText::new("OFF-BRAND").font(theme::serif(20.0)).color(BONE));
            ui.label(egui::RichText::new("STUDIO").font(theme::mono(12.0)).color(AMBER));
            ui.add_space(16.0);
            ui.label(egui::RichText::new("TITLE").font(theme::mono(10.0)).color(MUTED));
            ui.add(egui::TextEdit::singleline(&mut self.studio.title).desired_width(180.0));
            ui.label(egui::RichText::new("CATEGORY").font(theme::mono(10.0)).color(MUTED));
            ui.add(egui::TextEdit::singleline(&mut self.studio.category).desired_width(140.0));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if tally_button(ui, self.studio.live) {
                    if self.studio.live {
                        self.stop_stream();
                    } else {
                        self.start_stream();
                    }
                }
                if ui.button("Help").clicked() {
                    self.dialog = Dialog::Help;
                }
                if ui.button("Stream settings").clicked() {
                    self.dialog = Dialog::Settings;
                }
                if ui.button("Account").clicked() {
                    self.account = account::probe_account(account::ACCOUNT_ORIGIN);
                    self.dialog = Dialog::Account;
                }
                if ui.button("Chat").clicked() {
                    self.dialog = Dialog::Chat;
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
            let (rect, resp) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 36.0), Sense::click());
            ui.painter().rect(rect, 2.0, fill, stroke, egui::StrokeKind::Inside);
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
            self.studio.preview_scene = i;
            if !self.studio.studio_mode {
                self.studio.program_scene = i;
            }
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
        ui.add_space(12.0);
        section_label(ui, "TRANSITIONS");
        ui.horizontal(|ui| {
            if ui.selectable_label(self.studio.transition == "cut", "Cut").clicked() {
                self.studio.transition = "cut".into();
            }
            if ui.selectable_label(self.studio.transition == "fade", "Fade").clicked() {
                self.studio.transition = "fade".into();
            }
        });
        ui.add(egui::Slider::new(&mut self.studio.transition_ms, 0..=2000).text("ms"));
        if self.studio.studio_mode && ui.button("Take").clicked() {
            self.studio.take();
        }
    }

    fn sources_panel(&mut self, ui: &mut egui::Ui) {
        section_label(ui, "SOURCES");
        let sources = self.studio.preview().sources.clone();
        for (i, src) in sources.iter().enumerate() {
            let selected = self.selected_source == Some(i);
            let mark = if src.visible { "On" } else { "Off" };
            let label = format!("{mark}  {}", src.name);
            if ui.selectable_label(selected, label).clicked() {
                self.selected_source = Some(i);
            }
        }
        ui.add_space(6.0);
        ui.menu_button("Add source", |ui| {
            for kind in SourceKind::add_menu() {
                if ui.button(kind.label()).clicked() {
                    self.studio.add_source(*kind);
                    self.selected_source = Some(self.studio.preview().sources.len() - 1);
                    if matches!(kind, SourceKind::Screen | SourceKind::Window | SourceKind::Game) {
                        self.screen_note = match capture::grab_screen_rgba() {
                            Ok(_) => "Screen frame captured.".into(),
                            Err(note) => note,
                        };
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
        ui.horizontal(|ui| {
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
        if !self.screen_note.is_empty() {
            ui.label(egui::RichText::new(&self.screen_note).color(MUTED).small());
        }
        if !self.camera_note.is_empty() {
            ui.label(egui::RichText::new(&self.camera_note).color(MUTED).small());
        }
        ui.add_space(10.0);
        section_label(ui, "WIDGETS");
        for widget in &mut self.studio.widgets {
            ui.checkbox(&mut widget.on, &widget.label);
        }
        ui.add_space(10.0);
        section_label(ui, "DESTINATIONS");
        ui.label(egui::RichText::new("On or off. One Start Streaming control.").color(MUTED).small());
        for dest in &mut self.studio.destinations {
            ui.horizontal(|ui| {
                rocker(ui, &mut dest.enabled);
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
    }

    fn stage(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            let preview_tag = if self.studio.studio_mode { "PREVIEW" } else { "PROGRAM" };
            ui.label(egui::RichText::new(preview_tag).font(theme::mono(11.0)).color(PREVIEW));
            ui.label(egui::RichText::new(&self.studio.preview().name).font(theme::serif(16.0)).color(BONE));
            if self.studio.live {
                ui.label(egui::RichText::new("LIVE").font(theme::mono(12.0)).color(TALLY));
            }
        });
        let avail = ui.available_size();
        let mut w = avail.x;
        let mut h = w * 9.0 / 16.0;
        if h > avail.y - 8.0 {
            h = (avail.y - 8.0).max(80.0);
            w = h * 16.0 / 9.0;
        }
        let (rect, _) = ui.allocate_exact_size(Vec2::new(w, h), Sense::hover());
        ui.painter().rect_filled(rect.expand(6.0), 0.0, Color32::from_rgb(0x0a, 0x08, 0x07));
        let gate = Stroke::new(1.0, RULE);
        ui.painter().rect_stroke(rect.expand(6.0), 0.0, gate, egui::StrokeKind::Outside);
        if let Some(tex) = &self.preview {
            ui.painter().image(
                tex.id(),
                rect,
                Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)),
                Color32::WHITE,
            );
        }
        if !self.toast.is_empty() {
            ui.label(egui::RichText::new(&self.toast).color(AMBER));
        }
        if !self.last_error.is_empty() {
            ui.label(egui::RichText::new(&self.last_error).color(TALLY));
        }
    }

    fn dock(&mut self, ui: &mut egui::Ui) {
        let levels = self.levels.clone();
        let master = self.studio.master_mute;
        ui.horizontal_top(|ui| {
            ui.allocate_ui_with_layout(Vec2::new(ui.available_width() * 0.46, 200.0), egui::Layout::top_down(egui::Align::Min), |ui| {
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
                        ui.checkbox(&mut strip.muted, "Mute");
                        ui.spacing_mut().slider_width = 160.0;
                        ui.add(egui::Slider::new(&mut strip.volume, 0.0..=1.0).show_value(false));
                    });
                    meter_bar(ui, audio::meter_fill(db), strip.muted || master);
                }
                ui.horizontal(|ui| {
                    ui.checkbox(&mut self.studio.master_mute, "Master mute");
                    if ui.button("Mic filters").clicked() {
                        self.dialog = Dialog::Audio;
                    }
                });
            });
            ui.separator();
            ui.allocate_ui_with_layout(Vec2::new(220.0, 200.0), egui::Layout::top_down(egui::Align::Min), |ui| {
                section_label(ui, "CONTROLS");
                if ui.button(if self.studio.recording { "Stop Recording" } else { "Start Recording" }).clicked() {
                    self.toggle_record();
                }
                ui.checkbox(&mut self.studio.studio_mode, "Studio Mode");
                if ui.button("Pre-flight check").clicked() {
                    self.toast = preflight(&self.studio);
                }
                if ui.button("Test alert").clicked() {
                    self.studio.alert_banner = "Test tip from a supporter".into();
                    if let Some(w) = self.studio.widgets.iter_mut().find(|w| w.id == "alerts") {
                        w.on = true;
                    }
                    self.studio.chat.push(crate::model::ChatLine {
                        platform: "Kick".into(),
                        user: "supporter".into(),
                        text: "Test tip".into(),
                    });
                }
                if ui.button("Check for updates").clicked() {
                    let check = updater::check_for_update(self.studio.live);
                    self.update_note = check.message;
                    self.toast = self.update_note.clone();
                }
            });
            ui.separator();
            ui.vertical(|ui| {
                section_label(ui, "SESSION");
                ui.label(format!(
                    "Encoder  {}",
                    if self.studio.software_encode { "libx264" } else { "auto NVENC / VAAPI / x264" }
                ));
                ui.label(format!(
                    "Output  {}   {} fps   {} kbps",
                    self.studio.output_size, self.studio.output_fps, self.studio.video_kbps
                ));
                ui.label(format!("Version  {VERSION}"));
                ui.label(egui::RichText::new("One encode. Destinations only turn that copy on or off.").color(MUTED).small());
                if !self.update_note.is_empty() {
                    ui.label(egui::RichText::new(&self.update_note).color(MUTED).small());
                }
            });
        });
    }

    fn status_bar(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            let clock = chrono::Local::now().format("%H:%M:%S");
            ui.label(egui::RichText::new(clock.to_string()).font(theme::mono(12.0)).color(MUTED));
            ui.separator();
            let state = if self.studio.live {
                "LIVE"
            } else if self.studio.recording {
                "REC"
            } else {
                "IDLE"
            };
            ui.label(egui::RichText::new(state).font(theme::mono(12.0)).color(if self.studio.live { TALLY } else { BONE }));
            if let Some(session) = &self.live {
                ui.label(egui::RichText::new(format!("{:.1} fps", session.fps())).font(theme::mono(12.0)).color(MUTED));
                ui.label(egui::RichText::new(format!("{} frames", session.frames())).font(theme::mono(12.0)).color(MUTED));
            }
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.label(egui::RichText::new(APP_NAME).font(theme::mono(11.0)).color(MUTED));
            });
        });
    }

    fn dialogs(&mut self, ui: &mut egui::Ui) {
        match self.dialog {
            Dialog::None => {}
            Dialog::Properties => {
                studio_window("Properties").show(ui.ctx(), |ui| {
                    if let Some(i) = self.selected_source {
                        if let Some(src) = self.studio.preview_mut().sources.get_mut(i) {
                            ui.label(&src.name);
                            ui.add(egui::Slider::new(&mut src.x, 0.0..=1280.0).text("X"));
                            ui.add(egui::Slider::new(&mut src.y, 0.0..=720.0).text("Y"));
                            ui.add(egui::Slider::new(&mut src.w, 16.0..=1280.0).text("W"));
                            ui.add(egui::Slider::new(&mut src.h, 16.0..=720.0).text("H"));
                            ui.add(egui::Slider::new(&mut src.opacity, 0.0..=1.0).text("Opacity"));
                            ui.checkbox(&mut src.visible, "Visible");
                            ui.checkbox(&mut src.locked, "Locked");
                            if src.kind == SourceKind::Text {
                                ui.text_edit_singleline(&mut src.text);
                            }
                        }
                    } else {
                        ui.label("Select a source.");
                    }
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Filters => {
                studio_window("Filters").show(ui.ctx(), |ui| {
                    if let Some(i) = self.selected_source {
                        if let Some(src) = self.studio.preview_mut().sources.get_mut(i) {
                            ui.checkbox(&mut src.cutout, "Background removal");
                            ui.checkbox(&mut src.chroma, "Chroma key");
                            ui.add(egui::Slider::new(&mut src.color.brightness, -0.5..=0.5).text("Brightness"));
                            ui.add(egui::Slider::new(&mut src.color.contrast, 0.5..=1.8).text("Contrast"));
                            ui.add(egui::Slider::new(&mut src.color.saturation, 0.0..=2.0).text("Saturation"));
                        }
                    }
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Settings => {
                studio_window("Stream settings").show(ui.ctx(), |ui| {
                    ui.horizontal(|ui| {
                        ui.selectable_value(&mut self.studio.output_size, "720p".into(), "720p");
                        ui.selectable_value(&mut self.studio.output_size, "1080p".into(), "1080p");
                    });
                    ui.horizontal(|ui| {
                        ui.selectable_value(&mut self.studio.output_fps, 30, "30 fps");
                        ui.selectable_value(&mut self.studio.output_fps, 60, "60 fps");
                    });
                    ui.add(egui::Slider::new(&mut self.studio.video_kbps, 1000..=12000).text("kbps"));
                    ui.checkbox(&mut self.studio.software_encode, "Software H.264");
                    ui.label("One output size is scaled inside the one encode. Destinations do not start a second encoder.");
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Help => {
                studio_window("Help").show(ui.ctx(), |ui| {
                    ui.label("Scenes, sources, mixer, and a preview. Destinations are on/off toggles. Start Streaming sends one encode to every destination that is on.");
                    ui.label("Screen and window capture on Wayland ask the desktop portal. Game capture uses the same picture, cropped to the game.");
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Wizard => {
                studio_window("Setup").show(ui.ctx(), |ui| {
                    ui.label(egui::RichText::new("First run").font(theme::serif(18.0)));
                    ui.label("Choose a camera, a microphone, and a destination when you are ready. The studio can open on the test pattern.");
                    if ui.button("Skip").clicked() || ui.button("Done").clicked() {
                        self.studio.wizard_done = true;
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Audio => {
                studio_window("Microphone filters").show(ui.ctx(), |ui| {
                    ui.checkbox(&mut self.studio.mic_filters.rnnoise, "RNNoise");
                    ui.checkbox(&mut self.studio.mic_filters.gate, "Noise gate");
                    ui.checkbox(&mut self.studio.mic_filters.compressor, "Compressor");
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Account => {
                studio_window("Account").show(ui.ctx(), |ui| {
                    ui.label(&self.account.note);
                    ui.label(format!("Sign in at {}", account::login_url(account::ACCOUNT_ORIGIN)));
                    ui.label("Kick, Twitch, YouTube, X, and Rumble stay listed A-Z after they are linked.");
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
            Dialog::Chat => {
                studio_window("Chat and TTS").show(ui.ctx(), |ui| {
                    ui.checkbox(&mut self.studio.chat_tts, "Read chat aloud");
                    if self.studio.chat.is_empty() {
                        ui.label("No chat yet. Linked platforms feed this list. X chat stays pending API approval.");
                    }
                    for line in &self.studio.chat {
                        ui.label(format!("{}  {}  {}", line.platform, line.user, line.text));
                    }
                    if ui.button("Close").clicked() {
                        self.dialog = Dialog::None;
                    }
                });
            }
        }
    }

    fn drive_click_through(&mut self, ctx: &egui::Context) {
        let Some(click) = self.click.as_ref() else { return };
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
            if click.wait < 4 {
                return;
            }
        }
        let step = self.click.as_ref().unwrap().step;
        match step {
            0 => {
                self.dialog = Dialog::None;
                self.studio.wizard_done = true;
            }
            1 => {
                self.studio.add_source(SourceKind::Camera);
                self.selected_source = Some(self.studio.preview().sources.len() - 1);
            }
            2 => self.dialog = Dialog::Properties,
            3 => self.dialog = Dialog::Filters,
            4 => {
                self.dialog = Dialog::None;
                if let Some(src) = self.studio.preview_mut().sources.last_mut() {
                    src.cutout = true;
                }
            }
            5 => {
                self.studio.destinations[1].enabled = true;
                self.studio.destinations[2].enabled = true;
            }
            6 => self.start_stream(),
            7 => self.dialog = Dialog::Chat,
            8 => {
                self.dialog = Dialog::None;
                self.studio.alert_banner = "Test tip from a supporter".into();
                if let Some(w) = self.studio.widgets.iter_mut().find(|w| w.id == "alerts") {
                    w.on = true;
                }
            }
            9 => self.dialog = Dialog::Settings,
            10 => {
                self.dialog = Dialog::None;
                self.stop_stream();
            }
            11 => {
                let click = self.click.as_ref().unwrap();
                let report = click.dir.join("click-through.json");
                let body = serde_json::json!({
                    "ok": click.failed.is_none(),
                    "screenshots": click.saved,
                    "wayland": std::env::var("WAYLAND_DISPLAY").ok(),
                    "errors": self.last_error,
                });
                let _ = std::fs::write(report, serde_json::to_vec_pretty(&body).unwrap());
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                return;
            }
            _ => return,
        }
        let slot = self.click.as_ref().unwrap().pending.clone();
        let ctx2 = ctx.clone();
        ctx.request_screenshot(move |image| {
            *slot.lock().unwrap() = Some(image);
            ctx2.request_repaint();
        });
        self.click.as_mut().unwrap().wait = 0;
    }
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
        _ => "done",
    }
}

fn save_png(path: &std::path::Path, image: &egui::ColorImage) -> Result<(), String> {
    let [w, h] = image.resolution();
    let mut rgba = Vec::with_capacity(w * h * 4);
    for px in image.pixels() {
        rgba.extend_from_slice(&px.to_array());
    }
    image::save_buffer(path, &rgba, w as u32, h as u32, image::ColorType::Rgba8).map_err(|e| e.to_string())
}

fn studio_window(title: &str) -> egui::Window<'static> {
    egui::Window::new(title.to_owned())
        .collapsible(false)
        .resizable(false)
        .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
        .default_width(400.0)
        .min_width(360.0)
        .frame(
            egui::Frame::new()
                .fill(PANEL)
                .stroke(Stroke::new(1.0, RULE))
                .inner_margin(14.0)
                .corner_radius(2.0),
        )
}

fn section_label(ui: &mut egui::Ui, text: &str) {
    ui.label(egui::RichText::new(text).font(theme::mono(11.0)).color(AMBER));
    ui.add_space(4.0);
}

fn tally_button(ui: &mut egui::Ui, live: bool) -> bool {
    let label = if live { "Stop Streaming" } else { "Start Streaming" };
    let fill = if live { TALLY } else { AMBER };
    let text = if live { BONE } else { Color32::from_rgb(0x1a, 0x12, 0x0c) };
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(148.0, 30.0), Sense::click());
    ui.painter().rect_filled(rect, 2.0, fill);
    ui.painter().text(rect.center(), egui::Align2::CENTER_CENTER, label, theme::sans(13.0), text);
    resp.clicked()
}

fn rocker(ui: &mut egui::Ui, on: &mut bool) {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(36.0, 18.0), Sense::click());
    let fill = if *on { AMBER } else { RULE };
    ui.painter().rect_filled(rect, 2.0, fill);
    let knob_x = if *on { rect.right() - 10.0 } else { rect.left() + 10.0 };
    ui.painter().circle_filled(Pos2::new(knob_x, rect.center().y), 6.0, BONE);
    if resp.clicked() {
        *on = !*on;
    }
}

fn meter_bar(ui: &mut egui::Ui, fill: f32, muted: bool) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 8.0), Sense::hover());
    ui.painter().rect_filled(rect, 0.0, RULE);
    let mut lit = rect;
    lit.set_width(rect.width() * fill);
    ui.painter().rect_filled(lit, 0.0, if muted { MUTED } else { theme::METER });
}

fn preflight(studio: &Studio) -> String {
    let dest = studio.enabled_destinations().len();
    let cams = capture::list_v4l2().len();
    format!("Pre-flight: {dest} destination(s) on, {cams} video device(s), encoder ready to try.")
}
