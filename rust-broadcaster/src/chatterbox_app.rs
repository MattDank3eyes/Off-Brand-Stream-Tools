use std::path::PathBuf;

use eframe::egui::{self, Color32, Sense, Stroke};

use crate::chatterbox::{
    self, merge_feed, parse_capture, ChatterboxConfig, ChatterboxLine, ChatterboxSource,
};
use crate::chatterbox_chrome;
use crate::dock_webview::{DockFocus, DockHost, DockRect};
use crate::theme::{self, AMBER, BG, BONE, MUTED, PANEL, PRIMARY, RULE};

pub struct ChatterboxSession {
    pub profile: PathBuf,
    pub config: ChatterboxConfig,
    pub feed: Vec<ChatterboxLine>,
    pub draft_label: String,
    pub draft_url: String,
    pub reply_id: Option<String>,
    pub note: String,
    pub host: DockHost,
    pub slots: Vec<(String, DockRect)>,
    pub focus: DockFocus,
    pub filter_runtime: crate::chat_filter::ChatFilterRuntime,
    noted: std::collections::HashSet<String>,
    pub gates: std::collections::HashMap<String, String>,
}

impl ChatterboxSession {
    pub fn load(profile: PathBuf) -> Self {
        let mut host = DockHost::default();
        host.enable_page_ipc(chatterbox::observer_script());
        Self {
            config: chatterbox::load_config(&profile),
            profile,
            feed: Vec::new(),
            draft_label: String::new(),
            draft_url: String::new(),
            reply_id: None,
            note: String::new(),
            host,
            slots: Vec::new(),
            focus: DockFocus::default(),
            filter_runtime: crate::chat_filter::ChatFilterRuntime::default(),
            noted: std::collections::HashSet::new(),
            gates: std::collections::HashMap::new(),
        }
    }

    pub fn persist(&mut self) {
        if let Err(err) = chatterbox::save_config(&self.profile, &self.config) {
            self.note = err.to_string();
        }
    }

    pub fn ingest_ipc(&mut self) {
        let packets = self.host.take_ipc();
        if packets.is_empty() {
            return;
        }
        let now = chatterbox::now_ms();
        let mut incoming = Vec::new();
        for (id, payload) in packets {
            let Some(source) = self.config.sources.iter().find(|source| source.id == id) else {
                continue;
            };
            if let Some(status) = chatterbox::capture_status(&payload) {
                self.gates.insert(id.clone(), status.clone());
                self.note = status;
                continue;
            }
            self.gates.remove(&id);
            if let Some(line) = parse_capture(source, &payload, now) {
                incoming.push(line);
            }
        }
        if !incoming.is_empty() {
            self.feed = merge_feed(&self.feed, incoming);
        }
        self.note_filter();
    }

    fn note_filter(&mut self) {
        for line in &self.feed {
            let key = format!("{}|{}", line.source_id, line.key);
            if !self.noted.insert(key.clone()) {
                continue;
            }
            let filter_key = crate::chat_filter::filter_key(&line.platform, &line.label);
            self.filter_runtime
                .note(&self.config.chat_filter, &filter_key, &key);
        }
    }

    pub fn hosted_docks(&self) -> Vec<crate::custom_docks::CustomDock> {
        chatterbox::enabled_docks(&self.config.sources)
    }
}

pub struct ChatterboxApp {
    session: ChatterboxSession,
}

impl ChatterboxApp {
    pub fn new(cc: &eframe::CreationContext<'_>) -> Self {
        crate::tls::install();
        theme::install(&cc.egui_ctx);
        let profile = crate::persist::profile_dir();
        let _ = std::fs::create_dir_all(&profile);
        Self {
            session: ChatterboxSession::load(profile),
        }
    }
}

impl eframe::App for ChatterboxApp {
    fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame) {
        self.session.host.pump();
        self.session.ingest_ipc();
        self.session.slots.clear();
        ui.painter().rect_filled(ui.max_rect(), 0.0, BG);
        egui::Panel::top("chatterbox-rail")
            .exact_size(40.0)
            .frame(
                egui::Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, RULE))
                    .inner_margin(egui::Margin::symmetric(10, 6)),
            )
            .show(ui, |ui| {
                let bar = ui.max_rect();
                ui.horizontal(|ui| {
                    ui.label(
                        egui::RichText::new("Chatterbox")
                            .font(theme::semibold(16.0))
                            .color(PRIMARY),
                    );
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        chatterbox_chrome::window_controls(ui);
                    });
                });
                chatterbox_chrome::drag_top_bar(ui, bar);
            });
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(BG).inner_margin(10.0))
            .show(ui, |ui| {
                draw_session(ui, &mut self.session, false);
            });
        chatterbox_chrome::resize_handles(ui);
        let hide = false;
        self.session.host.sync_hosted(
            frame,
            &self.session.hosted_docks(),
            &self.session.slots,
            hide,
            ui.ctx().pixels_per_point(),
        );
        forward_session_keys(ui, &mut self.session);
        if !self.session.host.error().is_empty() {
            self.session.note = self.session.host.error().to_string();
        }
        ui.ctx().request_repaint();
    }

    fn on_exit(&mut self) {
        self.session.host.hide_all();
        self.session.persist();
    }
}

pub fn draw_session(ui: &mut egui::Ui, session: &mut ChatterboxSession, studio_launch: bool) {
    session.slots.clear();
    ui.horizontal(|ui| {
        ui.label(egui::RichText::new("Pop-out chats").font(theme::semibold(15.0)).color(BONE));
        if studio_launch && ui.button("Open window").clicked() {
            if let Err(err) = chatterbox::launch_standalone() {
                session.note = err;
            }
        }
        if ui.button("Clear feed").clicked() {
            session.feed.clear();
        }
    });
    ui.add_space(6.0);
    ui.horizontal(|ui| {
        ui.add(
            egui::TextEdit::singleline(&mut session.draft_label)
                .hint_text("Label")
                .desired_width(120.0),
        );
        ui.add(
            egui::TextEdit::singleline(&mut session.draft_url)
                .hint_text("https://")
                .desired_width(280.0),
        );
        if ui.button("Add").clicked() {
            match chatterbox::add_source(
                &mut session.config.sources,
                &session.draft_label,
                &session.draft_url,
            ) {
                Ok(_) => {
                    session.draft_label.clear();
                    session.draft_url.clear();
                    session.note.clear();
                    session.persist();
                }
                Err(err) => session.note = err,
            }
        }
    });
    if !session.note.is_empty() {
        ui.label(egui::RichText::new(&session.note).color(AMBER).small());
    }
    ui.add_space(6.0);
    let sources = session.config.sources.clone();
    if !sources.is_empty() {
        let source_cap = (ui.available_height() * 0.35).clamp(48.0, 180.0);
        egui::ScrollArea::vertical()
            .id_salt("chatterbox-sources")
            .max_height(source_cap)
            .auto_shrink([false, true])
            .show(ui, |ui| {
                for source in sources {
                    draw_source_row(ui, session, &source);
                }
            });
    }
    ui.add_space(8.0);
    ui.separator();
    ui.add_space(6.0);
    draw_feed_filters(ui, session);
    if let Some(reply_id) = session.reply_id.clone() {
        ui.columns(2, |cols| {
            draw_feed(&mut cols[0], session);
            draw_reply(&mut cols[1], session, &reply_id);
        });
    } else {
        draw_feed(ui, session);
    }
}

fn draw_feed_filters(ui: &mut egui::Ui, session: &mut ChatterboxSession) {
    session.note_filter();
    let extra: Vec<String> = session
        .config
        .sources
        .iter()
        .filter(|source| source.enabled)
        .map(|source| {
            crate::chat_filter::filter_key(
                &chatterbox::platform_for_url(&source.url),
                &source.label,
            )
        })
        .collect();
    let known = crate::chat_filter::known_keys(
        session
            .feed
            .iter()
            .map(|line| crate::chat_filter::filter_key(&line.platform, &line.label)),
        &extra,
    );
    session.config.chat_filter.normalize(&known);
    if crate::chat_filter::draw_bar(
        ui,
        &mut session.config.chat_filter,
        &mut session.filter_runtime,
        &known,
    ) {
        session.persist();
    }
}

fn draw_source_row(ui: &mut egui::Ui, session: &mut ChatterboxSession, source: &ChatterboxSource) {
    ui.horizontal(|ui| {
        let mut enabled = source.enabled;
        if ui.checkbox(&mut enabled, "").changed() {
            chatterbox::toggle_source(&mut session.config.sources, &source.id);
            if session.reply_id.as_deref() == Some(source.id.as_str()) && !enabled {
                session.reply_id = None;
            }
            session.persist();
        }
        ui.label(
            egui::RichText::new(&source.label)
                .color(if source.enabled { BONE } else { MUTED }),
        );
        ui.label(
            egui::RichText::new(chatterbox::platform_for_url(&source.url))
                .color(PRIMARY)
                .small(),
        );
        ui.label(egui::RichText::new(&source.url).color(MUTED).small());
        if ui.small_button("Up").clicked() {
            chatterbox::reorder_source(&mut session.config.sources, &source.id, -1);
            session.persist();
        }
        if ui.small_button("Down").clicked() {
            chatterbox::reorder_source(&mut session.config.sources, &source.id, 1);
            session.persist();
        }
        if ui.small_button("Rename").clicked() {
            session.draft_label = source.label.clone();
            session.draft_url = source.url.clone();
            session.reply_id = Some(format!("edit:{}", source.id));
        }
        if session.reply_id.as_deref() == Some(&format!("edit:{}", source.id))
            && ui.small_button("Save").clicked()
        {
            let _ = chatterbox::label_source(
                &mut session.config.sources,
                &source.id,
                &session.draft_label,
            );
            if chatterbox::set_source_url(
                &mut session.config.sources,
                &source.id,
                &session.draft_url,
            )
            .is_ok()
            {
                session.persist();
                session.reply_id = None;
                session.draft_label.clear();
                session.draft_url.clear();
            }
        }
        if ui.small_button("Open").clicked() {
            session.reply_id = Some(source.id.clone());
        }
        let gated = session.gates.contains_key(&source.id);
        if gated && ui.small_button("Sign in").clicked() {
            session.reply_id = Some(source.id.clone());
            session.host.request_reload(&source.id);
        }
        if ui.small_button("Outside").clicked() {
            if let Err(err) = crate::open_url::open_http_url(&source.url) {
                session.note = err;
            }
        }
        if ui.small_button("Remove").clicked() {
            chatterbox::remove_source(&mut session.config.sources, &source.id);
            if session.reply_id.as_deref() == Some(source.id.as_str()) {
                session.reply_id = None;
            }
            session.persist();
        }
    });
}

fn draw_feed(ui: &mut egui::Ui, session: &ChatterboxSession) {
    ui.label(egui::RichText::new("Merged feed").font(theme::semibold(14.0)).color(BONE));
    let show_ts = session.config.chat_filter.ts;
    crate::chat_filter::show_list(ui, "chatterbox-feed", |ui| {
        if session.feed.is_empty() {
            ui.label(
                egui::RichText::new("Add a pop-out chat URL to start the merged feed.")
                    .color(MUTED),
            );
        }
        for line in &session.feed {
            let key = crate::chat_filter::filter_key(&line.platform, &line.label);
            if !session.config.chat_filter.shown(&key) {
                continue;
            }
            crate::chat_filter::note_row(ui, "chatterbox-feed");
            ui.horizontal_wrapped(|ui| {
                if show_ts {
                    ui.label(
                        egui::RichText::new(chatterbox::format_local_hm(line.ts_ms))
                            .font(theme::mono(11.0))
                            .color(MUTED),
                    );
                }
                if !line.label.is_empty() {
                    ui.label(
                        egui::RichText::new(&line.label)
                            .color(PRIMARY)
                            .small(),
                    );
                }
                if !line.badge.is_empty() {
                    ui.label(egui::RichText::new(&line.badge).color(AMBER).small());
                }
                if !line.author.is_empty() {
                    let color = parse_css_color(&line.color).unwrap_or(BONE);
                    ui.label(egui::RichText::new(&line.author).color(color));
                }
                ui.label(egui::RichText::new(&line.text).color(BONE));
            });
        }
    });
}

fn draw_reply(ui: &mut egui::Ui, session: &mut ChatterboxSession, id: &str) {
    if id.starts_with("edit:") {
        return;
    }
    let Some(source) = session
        .config
        .sources
        .iter()
        .find(|source| source.id == id)
        .cloned()
    else {
        session.reply_id = None;
        return;
    };
    ui.horizontal(|ui| {
        ui.label(
            egui::RichText::new(format!("Reply in {}", source.label))
                .font(theme::semibold(14.0))
                .color(BONE),
        );
        if ui.button("Close pop-out").clicked() {
            session.reply_id = None;
        }
    });
    let rect = ui.available_rect_before_wrap();
    let size = egui::vec2(rect.width().max(8.0), rect.height().max(8.0));
    let (response, painter) = ui.allocate_painter(size, Sense::click_and_drag());
    painter.rect_filled(response.rect, 0.0, PANEL);
    if let Some(image) = session.host.snapshot(&source.id) {
        let texture = ui.ctx().load_texture(
            format!("chatterbox-{}", source.id),
            image,
            egui::TextureOptions::LINEAR,
        );
        painter.image(
            texture.id(),
            response.rect,
            egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
            Color32::WHITE,
        );
    } else if session.host.uses_snapshot() {
        painter.text(
            response.rect.center(),
            egui::Align2::CENTER_CENTER,
            "Loading chat...",
            egui::FontId::proportional(13.0),
            MUTED,
        );
    }
    if session.host.uses_snapshot() {
        forward_reply_pointer(ui, session, &source.id, &response);
    } else if response.clicked() {
        session.focus.click_inside(&source.id);
    }
    session.slots.push((
        source.id.clone(),
        DockRect {
            x: response.rect.min.x,
            y: response.rect.min.y,
            w: response.rect.width(),
            h: response.rect.height(),
        },
    ));
}

fn forward_reply_pointer(
    ui: &egui::Ui,
    session: &mut ChatterboxSession,
    id: &str,
    response: &egui::Response,
) {
    let hovered = response.hovered();
    let local = response
        .hover_pos()
        .or(response.interact_pointer_pos())
        .map(|pos| (pos.x - response.rect.min.x, pos.y - response.rect.min.y));
    if response.clicked() || response.drag_started() || response.secondary_clicked() {
        session.focus.click_inside(id);
        session.host.focus_view(id);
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
                    egui::PointerButton::Secondary => crate::dock_webview::DockPointerButton::Right,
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
                session.host.pointer_move(id, x, y);
            }
            crate::dock_webview::DockInput::PointerPress { x, y, button } => {
                session.focus.click_inside(id);
                session.host.pointer_press(id, x, y, button);
            }
            crate::dock_webview::DockInput::PointerRelease { x, y, button } => {
                session.host.pointer_release(id, x, y, button);
            }
            crate::dock_webview::DockInput::Scroll { x, y, dx, dy } => {
                session.host.scroll(id, x, y, dx, dy);
            }
            _ => {}
        }
    }
}

pub fn forward_session_keys(ui: &egui::Ui, session: &mut ChatterboxSession) {
    let Some(id) = session.focus.focused().map(str::to_string) else {
        return;
    };
    if !session.host.uses_snapshot() {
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
                session.host.send_text(&id, &chunk);
            }
            crate::dock_webview::DockInput::Key { key, pressed, ctrl } => {
                session.host.send_key(&id, key, pressed, ctrl);
            }
            _ => {}
        }
    }
}

fn parse_css_color(raw: &str) -> Option<Color32> {
    let raw = raw.trim();
    if let Some(hex) = raw.strip_prefix('#') {
        if hex.len() == 6 {
            let n = u32::from_str_radix(hex, 16).ok()?;
            return Some(Color32::from_rgb(
                ((n >> 16) & 0xff) as u8,
                ((n >> 8) & 0xff) as u8,
                (n & 0xff) as u8,
            ));
        }
    }
    let inner = raw
        .strip_prefix("rgb(")
        .or_else(|| raw.strip_prefix("rgba("))?
        .trim_end_matches(')');
    let mut parts = inner.split(',');
    let r = parts.next()?.trim().parse().ok()?;
    let g = parts.next()?.trim().parse().ok()?;
    let b = parts.next()?.trim().parse().ok()?;
    Some(Color32::from_rgb(r, g, b))
}
