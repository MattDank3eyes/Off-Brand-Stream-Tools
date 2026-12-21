//! Tungsten control-room theme.
//! Warm charcoal, bone type, amber tally. No purple, no glass, no Kick lime in the chrome.

use egui::{Color32, CornerRadius, FontData, FontDefinitions, FontFamily, Stroke, Style, Visuals};

pub const BG: Color32 = Color32::from_rgb(0x14, 0x11, 0x0e);
pub const PANEL: Color32 = Color32::from_rgb(0x1c, 0x18, 0x14);
pub const PANEL_RAISED: Color32 = Color32::from_rgb(0x24, 0x1f, 0x19);
pub const RULE: Color32 = Color32::from_rgb(0x3a, 0x32, 0x28);
pub const BONE: Color32 = Color32::from_rgb(0xf3, 0xea, 0xdc);
pub const MUTED: Color32 = Color32::from_rgb(0x9a, 0x8d, 0x7c);
pub const AMBER: Color32 = Color32::from_rgb(0xd4, 0x78, 0x3a);
pub const AMBER_DIM: Color32 = Color32::from_rgb(0x8a, 0x4e, 0x24);
pub const TALLY: Color32 = Color32::from_rgb(0xc4, 0x3c, 0x2c);
pub const PREVIEW: Color32 = Color32::from_rgb(0x3d, 0x8f, 0x6e);
pub const METER: Color32 = Color32::from_rgb(0xc6, 0xb1, 0x5a);
pub const KICK: Color32 = Color32::from_rgb(0x53, 0xfc, 0x18);

pub fn install(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    fonts.font_data.insert(
        "serif".into(),
        FontData::from_static(include_bytes!("../assets/fonts/LiberationSerif-Regular.ttf")).into(),
    );
    fonts.font_data.insert(
        "serif-bold".into(),
        FontData::from_static(include_bytes!("../assets/fonts/LiberationSerif-Bold.ttf")).into(),
    );
    fonts.font_data.insert(
        "sans".into(),
        FontData::from_static(include_bytes!("../assets/fonts/LiberationSans-Regular.ttf")).into(),
    );
    fonts.font_data.insert(
        "sans-bold".into(),
        FontData::from_static(include_bytes!("../assets/fonts/LiberationSans-Bold.ttf")).into(),
    );
    fonts.font_data.insert(
        "mono".into(),
        FontData::from_static(include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf")).into(),
    );
    fonts.families.entry(FontFamily::Proportional).or_default().insert(0, "sans".into());
    fonts.families.entry(FontFamily::Monospace).or_default().insert(0, "mono".into());
    fonts.families.insert(FontFamily::Name("serif".into()), vec!["serif".into(), "sans".into()]);
    fonts.families.insert(FontFamily::Name("serif-bold".into()), vec!["serif-bold".into(), "sans-bold".into()]);
    ctx.set_fonts(fonts);

    let mut style = Style::default();
    style.visuals = visuals();
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
    style.spacing.button_padding = egui::vec2(10.0, 6.0);
    style.spacing.window_margin = egui::Margin::same(10);
    ctx.set_global_style(style);
}

fn visuals() -> Visuals {
    let mut v = Visuals::dark();
    v.dark_mode = true;
    v.override_text_color = Some(BONE);
    v.panel_fill = BG;
    v.window_fill = PANEL;
    v.window_shadow = egui::Shadow::NONE;
    v.popup_shadow = egui::Shadow::NONE;
    v.extreme_bg_color = Color32::from_rgb(0x0e, 0x0c, 0x0a);
    v.faint_bg_color = PANEL;
    v.widgets.noninteractive.bg_fill = PANEL;
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.inactive.bg_fill = PANEL_RAISED;
    v.widgets.inactive.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, RULE);
    v.widgets.hovered.bg_fill = Color32::from_rgb(0x2c, 0x25, 0x1d);
    v.widgets.hovered.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.hovered.bg_stroke = Stroke::new(1.0, AMBER_DIM);
    v.widgets.active.bg_fill = AMBER_DIM;
    v.widgets.active.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.open.bg_fill = PANEL_RAISED;
    v.selection.bg_fill = Color32::from_rgb(0x3a, 0x2a, 0x1c);
    v.selection.stroke = Stroke::new(1.0, AMBER);
    v.hyperlink_color = AMBER;
    v.window_stroke = Stroke::new(1.0, RULE);
    let radius = CornerRadius::same(2);
    v.widgets.noninteractive.corner_radius = radius;
    v.widgets.inactive.corner_radius = radius;
    v.widgets.hovered.corner_radius = radius;
    v.widgets.active.corner_radius = radius;
    v.widgets.open.corner_radius = radius;
    v.window_corner_radius = radius;
    v.menu_corner_radius = radius;
    v
}

pub fn serif(size: f32) -> egui::FontId {
    egui::FontId::new(size, FontFamily::Name("serif-bold".into()))
}

pub fn sans(size: f32) -> egui::FontId {
    egui::FontId::new(size, FontFamily::Proportional)
}

pub fn mono(size: f32) -> egui::FontId {
    egui::FontId::new(size, FontFamily::Monospace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accent_is_amber_and_kick_lime_is_not_the_chrome() {
        assert_eq!(AMBER, Color32::from_rgb(0xd4, 0x78, 0x3a));
        assert_ne!(AMBER, KICK);
        assert_ne!(TALLY, KICK);
        // The old Electron studio accent must not return.
        assert_ne!(AMBER, Color32::from_rgb(0x8b, 0x5c, 0xf6));
    }
}
