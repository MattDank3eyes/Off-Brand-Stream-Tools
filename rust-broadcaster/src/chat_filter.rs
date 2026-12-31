use std::collections::{HashMap, HashSet};

use eframe::egui::{self, Color32, RichText, Stroke};
use serde::{Deserialize, Serialize};

use crate::chat::{platform_id, platform_label};
use crate::theme::{BONE, MUTED};

pub const ORDER: [&str; 6] = ["antislave", "kick", "rumble", "twitch", "x", "youtube"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatFilterState {
    #[serde(default)]
    pub only: Option<Vec<String>>,
    #[serde(default = "default_true")]
    pub ts: bool,
}

impl Default for ChatFilterState {
    fn default() -> Self {
        Self {
            only: None,
            ts: true,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Default)]
pub struct ChatFilterRuntime {
    pub count: HashMap<String, u32>,
    pub unread: HashMap<String, u32>,
    pub seen: HashSet<String>,
}

impl ChatFilterState {
    pub fn normalize(&mut self, known: &[String]) {
        if let Some(only) = self.only.as_mut() {
            only.retain(|key| known.iter().any(|have| have == key));
            if only.is_empty() || known.iter().all(|key| only.iter().any(|have| have == key)) {
                self.only = None;
            }
        }
    }

    pub fn shown(&self, key: &str) -> bool {
        match &self.only {
            None => true,
            Some(only) => only.iter().any(|have| have == key),
        }
    }

    pub fn show_all(&mut self, runtime: &mut ChatFilterRuntime) {
        self.only = None;
        runtime.unread.clear();
    }

    pub fn toggle(&mut self, key: &str, known: &[String], runtime: &mut ChatFilterRuntime) {
        if self.only.is_none() {
            self.only = Some(vec![key.to_string()]);
        } else if let Some(only) = self.only.as_mut() {
            if only.iter().any(|have| have == key) {
                only.retain(|have| have != key);
            } else {
                only.push(key.to_string());
            }
        }
        self.normalize(known);
        if self.shown(key) {
            runtime.unread.insert(key.to_string(), 0);
        }
    }

    pub fn toggle_ts(&mut self) {
        self.ts = !self.ts;
    }
}

impl ChatFilterRuntime {
    pub fn note(&mut self, state: &ChatFilterState, key: &str, line_key: &str) {
        if !self.seen.insert(line_key.to_string()) {
            return;
        }
        *self.count.entry(key.to_string()).or_insert(0) += 1;
        if !state.shown(key) {
            *self.unread.entry(key.to_string()).or_insert(0) += 1;
        }
    }

    pub fn chip_count(&self, state: &ChatFilterState, key: &str) -> String {
        let unread = self.unread.get(key).copied().unwrap_or(0);
        if !state.shown(key) && unread > 0 {
            format!("+{unread}")
        } else {
            self.count.get(key).copied().unwrap_or(0).to_string()
        }
    }
}

pub fn filter_key(platform: &str, label: &str) -> String {
    let id = platform_id(platform);
    if ORDER.contains(&id.as_str()) {
        id
    } else if !label.trim().is_empty() {
        label.trim().to_string()
    } else if !platform.trim().is_empty() {
        platform.trim().to_string()
    } else {
        "chat".into()
    }
}

pub fn chip_label(key: &str) -> String {
    if ORDER.contains(&key) {
        platform_label(key).to_string()
    } else {
        key.to_string()
    }
}

pub fn known_keys(from_lines: impl IntoIterator<Item = String>, extra: &[String]) -> Vec<String> {
    let mut known = Vec::new();
    for key in extra.iter().cloned().chain(from_lines) {
        if key.is_empty() || known.iter().any(|have| have == &key) {
            continue;
        }
        known.push(key);
    }
    known.sort_by(|a, b| {
        let ai = ORDER.iter().position(|id| *id == a).unwrap_or(ORDER.len());
        let bi = ORDER.iter().position(|id| *id == b).unwrap_or(ORDER.len());
        ai.cmp(&bi).then_with(|| a.cmp(b))
    });
    known
}

pub fn draw_bar(
    ui: &mut egui::Ui,
    state: &mut ChatFilterState,
    runtime: &mut ChatFilterRuntime,
    known: &[String],
) -> bool {
    let mut changed = false;
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if chip(ui, "All", state.only.is_none(), None).clicked() {
            state.show_all(runtime);
            changed = true;
        }
        for key in known {
            let shown = state.shown(key);
            let unread = runtime.unread.get(key).copied().unwrap_or(0);
            let count = runtime.count.get(key).copied().unwrap_or(0);
            let label = if !state.shown(key) && unread > 0 {
                format!("{}  +{unread}", chip_label(key))
            } else if count == 0 {
                chip_label(key).to_string()
            } else {
                format!("{}  {count}", chip_label(key))
            };
            if chip(ui, &label, shown || state.only.is_none(), Some(!shown && unread > 0)).clicked()
            {
                state.toggle(key, known, runtime);
                changed = true;
            }
        }
    });
    changed
}

pub fn remaining_list_height(ui: &egui::Ui) -> f32 {
    (ui.clip_rect().bottom() - ui.cursor().min.y)
        .min(ui.available_height())
        .max(48.0)
}

pub fn show_list(ui: &mut egui::Ui, id: &'static str, add_rows: impl FnOnce(&mut egui::Ui)) {
    let height = remaining_list_height(ui);
    let mut clip = ui.clip_rect();
    clip.min.y = clip.min.y.max(ui.cursor().min.y);
    let previous_clip = ui.clip_rect();
    ui.set_clip_rect(clip);
    egui::ScrollArea::vertical()
        .id_salt(id)
        .max_height(height)
        .auto_shrink([false, false])
        .stick_to_bottom(true)
        .show(ui, add_rows);
    ui.set_clip_rect(previous_clip);
}

fn chip(ui: &mut egui::Ui, label: &str, on: bool, unread: Option<bool>) -> egui::Response {
    let fill = if on {
        Color32::from_rgb(0x24, 0x2a, 0x32)
    } else {
        Color32::from_rgb(0x1c, 0x20, 0x26)
    };
    let ink = if on {
        BONE
    } else if unread == Some(true) {
        Color32::from_rgb(0xc5, 0xcb, 0xd3)
    } else {
        MUTED
    };
    let stroke = if on {
        Stroke::new(1.0, Color32::from_rgb(0x8b, 0x95, 0xa3))
    } else {
        Stroke::new(1.0, Color32::from_rgb(0x2c, 0x33, 0x3c))
    };
    ui.add(
        egui::Button::new(RichText::new(label).color(ink).small())
            .fill(fill)
            .stroke(stroke)
            .corner_radius(6.0),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_solo_multiselect_and_reset_match_multichat() {
        let known = vec!["kick".into(), "twitch".into(), "youtube".into()];
        let mut state = ChatFilterState::default();
        let mut runtime = ChatFilterRuntime::default();
        assert!(state.shown("kick") && state.shown("twitch"));
        state.toggle("kick", &known, &mut runtime);
        assert_eq!(state.only.as_deref(), Some(["kick".to_string()].as_slice()));
        assert!(state.shown("kick"));
        assert!(!state.shown("twitch"));
        state.toggle("twitch", &known, &mut runtime);
        assert!(state.shown("kick") && state.shown("twitch") && !state.shown("youtube"));
        state.toggle("kick", &known, &mut runtime);
        assert!(!state.shown("kick") && state.shown("twitch"));
        state.toggle("twitch", &known, &mut runtime);
        assert!(state.only.is_none());
        state.toggle("kick", &known, &mut runtime);
        state.toggle("twitch", &known, &mut runtime);
        state.toggle("youtube", &known, &mut runtime);
        assert!(state.only.is_none());
        state.toggle("kick", &known, &mut runtime);
        runtime.unread.insert("twitch".into(), 3);
        state.show_all(&mut runtime);
        assert!(state.only.is_none());
        assert!(runtime.unread.is_empty());
    }

    #[test]
    fn hidden_platforms_accumulate_unread_until_shown() {
        let known = vec!["kick".into(), "rumble".into()];
        let mut state = ChatFilterState::default();
        let mut runtime = ChatFilterRuntime::default();
        state.toggle("kick", &known, &mut runtime);
        runtime.note(&state, "rumble", "r1");
        runtime.note(&state, "rumble", "r2");
        runtime.note(&state, "kick", "k1");
        assert_eq!(runtime.chip_count(&state, "rumble"), "+2");
        assert_eq!(runtime.chip_count(&state, "kick"), "1");
        state.toggle("rumble", &known, &mut runtime);
        assert_eq!(runtime.chip_count(&state, "rumble"), "2");
        runtime.note(&state, "rumble", "r3");
        assert_eq!(runtime.chip_count(&state, "rumble"), "3");
    }

    #[test]
    fn timestamp_toggle_defaults_on_and_serde_fills_missing_fields() {
        let state = ChatFilterState::default();
        assert!(state.ts);
        assert!(state.only.is_none());
        let loaded: ChatFilterState = serde_json::from_str("{}").unwrap();
        assert!(loaded.ts);
        assert!(loaded.only.is_none());
        let mut toggled = loaded;
        toggled.toggle_ts();
        assert!(!toggled.ts);
    }

    fn text_rect(output: &egui::FullOutput, label: &str) -> egui::Rect {
        for clipped in &output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                if text.galley.text() == label {
                    return egui::Rect::from_min_size(text.pos, text.galley.size());
                }
            }
        }
        panic!("missing label {label}");
    }

    #[test]
    fn first_chat_row_stays_fully_below_the_filter_chips() {
        let ctx = egui::Context::default();
        crate::theme::install(&ctx);
        let mut state = ChatFilterState::default();
        let mut runtime = ChatFilterRuntime::default();
        let known = vec!["twitch".into()];
        let rows: Vec<String> = (1..=24)
            .map(|n| format!("first-row-check message {n}"))
            .collect();
        let mut output = None;
        for frame in 0..8 {
            let mut input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(320.0, 220.0),
                )),
                ..Default::default()
            };
            input.time = Some(frame as f64 * 0.05);
            let mut full = ctx.run_ui(input, |ui| {
                ui.set_max_width(ui.available_width());
                draw_bar(ui, &mut state, &mut runtime, &known);
                show_list(ui, "clip-test-chat", |ui| {
                    for row in &rows {
                        ui.label(row);
                    }
                });
            });
            full.textures_delta.clear();
            output = Some(full);
        }
        let output = output.expect("frame");
        assert_first_row_fully_below_chips(&output, &rows);
        for frame in 8..12 {
            let mut input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(320.0, 220.0),
                )),
                ..Default::default()
            };
            input.time = Some(frame as f64 * 0.05);
            let mut full = ctx.run_ui(input, |ui| {
                ui.set_max_width(ui.available_width());
                draw_bar(ui, &mut state, &mut runtime, &known);
                show_list(ui, "clip-test-chat", |ui| {
                    for row in &rows {
                        ui.label(row);
                    }
                });
            });
            full.textures_delta.clear();
            assert_first_row_fully_below_chips(&full, &rows);
        }
    }

    fn assert_first_row_fully_below_chips(output: &egui::FullOutput, rows: &[String]) {
        let chips = text_rect(output, "All");
        let twitch = text_rect(output, "Twitch");
        let chip_bottom = chips.bottom().max(twitch.bottom());
        let mut first_visible = None;
        for clipped in &output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                let label = text.galley.text();
                if rows.iter().any(|row| row == label) {
                    let rect = egui::Rect::from_min_size(text.pos, text.galley.size())
                        .intersect(clipped.clip_rect);
                    if rect.height() > 1.0
                        && first_visible
                            .map(|have: egui::Rect| rect.top() < have.top())
                            .unwrap_or(true)
                    {
                        first_visible = Some(rect);
                    }
                }
            }
        }
        let first = first_visible.expect("visible chat row");
        let last = text_rect(output, "first-row-check message 24");
        assert!(
            last.bottom() <= 220.5 && last.top() + 0.5 >= chip_bottom,
            "latest chat row is not visible in the list"
        );
        assert!(
            first.top() + 0.5 >= chip_bottom,
            "first chat row top {} sits under chips ending at {}",
            first.top(),
            chip_bottom
        );
    }

    #[test]
    fn short_chat_dock_keeps_the_latest_row_visible() {
        let ctx = egui::Context::default();
        crate::theme::install(&ctx);
        let mut state = ChatFilterState::default();
        let mut runtime = ChatFilterRuntime::default();
        let known = vec!["twitch".into()];
        let rows: Vec<String> = (1..=24)
            .map(|n| format!("first-row-check message {n}"))
            .collect();
        let mut output = None;
        for frame in 0..8 {
            let mut input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(240.0, 180.0),
                )),
                ..Default::default()
            };
            input.time = Some(frame as f64 * 0.05);
            let mut full = ctx.run_ui(input, |ui| {
                ui.set_max_width(ui.available_width());
                draw_bar(ui, &mut state, &mut runtime, &known);
                show_list(ui, "short-dock-chat", |ui| {
                    for row in &rows {
                        ui.label(row);
                    }
                });
            });
            full.textures_delta.clear();
            output = Some(full);
        }
        let output = output.expect("frame");
        let chips = text_rect(&output, "All");
        let twitch = text_rect(&output, "Twitch");
        let chip_bottom = chips.bottom().max(twitch.bottom());
        let last = text_rect(&output, "first-row-check message 24");
        assert!(
            last.bottom() <= 180.5 && last.top() + 0.5 >= chip_bottom,
            "latest chat row is not visible in the short dock"
        );
        let mut first_visible = None;
        for clipped in &output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                let label = text.galley.text();
                if rows.iter().any(|row| row == label) {
                    let rect = egui::Rect::from_min_size(text.pos, text.galley.size())
                        .intersect(clipped.clip_rect);
                    if rect.height() > 1.0
                        && first_visible
                            .map(|have: egui::Rect| rect.top() < have.top())
                            .unwrap_or(true)
                    {
                        first_visible = Some(rect);
                    }
                }
            }
        }
        let first = first_visible.expect("visible chat row");
        assert!(
            first.top() + 0.5 >= chip_bottom,
            "first chat row top {} sits under chips ending at {}",
            first.top(),
            chip_bottom
        );
    }
}
