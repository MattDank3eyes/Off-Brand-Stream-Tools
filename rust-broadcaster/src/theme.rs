//! Charcoal studio theme.
//! Near-black surfaces, quiet layering, Inter type, amber tally.
//! No purple, no glass, no Kick lime in the chrome.

use egui::{Color32, CornerRadius, FontData, FontDefinitions, FontFamily, Stroke, Style, Visuals};

pub const BG: Color32 = Color32::from_rgb(0x0e, 0x0f, 0x11);
pub const PANEL: Color32 = Color32::from_rgb(0x16, 0x18, 0x1c);
pub const PANEL_RAISED: Color32 = Color32::from_rgb(0x1e, 0x21, 0x26);
pub const RULE: Color32 = Color32::from_rgb(0x2c, 0x30, 0x36);
pub const BONE: Color32 = Color32::from_rgb(0xee, 0xef, 0xf1);
pub const MUTED: Color32 = Color32::from_rgb(0x8d, 0x93, 0x9c);
pub const AMBER: Color32 = Color32::from_rgb(0xd4, 0x78, 0x3a);
pub const AMBER_DIM: Color32 = Color32::from_rgb(0x8a, 0x4e, 0x24);
pub const TALLY: Color32 = Color32::from_rgb(0xc4, 0x3c, 0x2c);
pub const PREVIEW: Color32 = Color32::from_rgb(0x3d, 0x8f, 0x6e);
pub const METER: Color32 = Color32::from_rgb(0xc6, 0xb1, 0x5a);
pub const KICK: Color32 = Color32::from_rgb(0x53, 0xfc, 0x18);

pub fn install(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    fonts.font_data.insert(
        "sans".into(),
        FontData::from_static(include_bytes!("../assets/fonts/Inter-Regular.ttf")).into(),
    );
    fonts.font_data.insert(
        "sans-medium".into(),
        FontData::from_static(include_bytes!("../assets/fonts/Inter-Medium.ttf")).into(),
    );
    fonts.font_data.insert(
        "sans-semibold".into(),
        FontData::from_static(include_bytes!("../assets/fonts/Inter-SemiBold.ttf")).into(),
    );
    fonts.font_data.insert(
        "sans-bold".into(),
        FontData::from_static(include_bytes!("../assets/fonts/Inter-Bold.ttf")).into(),
    );
    fonts.font_data.insert(
        "mono".into(),
        FontData::from_static(include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf")).into(),
    );
    fonts
        .families
        .entry(FontFamily::Proportional)
        .or_default()
        .insert(0, "sans".into());
    fonts
        .families
        .entry(FontFamily::Monospace)
        .or_default()
        .insert(0, "mono".into());
    fonts.families.insert(
        FontFamily::Name("sans-medium".into()),
        vec!["sans-medium".into(), "sans".into()],
    );
    fonts.families.insert(
        FontFamily::Name("sans-semibold".into()),
        vec!["sans-semibold".into(), "sans-bold".into(), "sans".into()],
    );
    fonts.families.insert(
        FontFamily::Name("sans-bold".into()),
        vec!["sans-bold".into(), "sans".into()],
    );
    ctx.set_fonts(fonts);

    let mut style = Style::default();
    style.visuals = visuals();
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
    style.spacing.button_padding = egui::vec2(10.0, 6.0);
    style.spacing.window_margin = egui::Margin::same(12);
    style.spacing.indent = 16.0;
    style.spacing.interact_size = egui::vec2(36.0, 28.0);
    ctx.set_global_style(style);
    // A click may jitter a little. Reorder drags start only after a deliberate move.
    ctx.options_mut(|opt| opt.input_options.max_click_dist = 10.0);
}

fn visuals() -> Visuals {
    let mut v = Visuals::dark();
    v.dark_mode = true;
    v.override_text_color = Some(BONE);
    v.panel_fill = BG;
    v.window_fill = PANEL;
    v.window_shadow = egui::Shadow::NONE;
    v.popup_shadow = egui::Shadow::NONE;
    v.extreme_bg_color = Color32::from_rgb(0x0a, 0x0b, 0x0d);
    v.faint_bg_color = PANEL;
    v.widgets.noninteractive.bg_fill = PANEL;
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, RULE);
    v.widgets.inactive.bg_fill = PANEL_RAISED;
    v.widgets.inactive.weak_bg_fill = PANEL_RAISED;
    v.widgets.inactive.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, RULE);
    v.widgets.hovered.bg_fill = Color32::from_rgb(0x28, 0x2c, 0x33);
    v.widgets.hovered.weak_bg_fill = Color32::from_rgb(0x28, 0x2c, 0x33);
    v.widgets.hovered.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.hovered.bg_stroke = Stroke::new(1.0, Color32::from_rgb(0x3a, 0x40, 0x48));
    v.widgets.active.bg_fill = Color32::from_rgb(0x32, 0x28, 0x20);
    v.widgets.active.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.active.bg_stroke = Stroke::new(1.0, AMBER_DIM);
    v.widgets.open.bg_fill = PANEL_RAISED;
    v.selection.bg_fill = Color32::from_rgb(0x3a, 0x2a, 0x1c);
    v.selection.stroke = Stroke::new(1.0, AMBER);
    v.hyperlink_color = AMBER;
    v.window_stroke = Stroke::new(1.0, RULE);
    let radius = CornerRadius::same(8);
    v.widgets.noninteractive.corner_radius = radius;
    v.widgets.inactive.corner_radius = radius;
    v.widgets.hovered.corner_radius = radius;
    v.widgets.active.corner_radius = radius;
    v.widgets.open.corner_radius = radius;
    v.window_corner_radius = CornerRadius::same(10);
    v.menu_corner_radius = CornerRadius::same(10);
    v
}

pub fn sans(size: f32) -> egui::FontId {
    egui::FontId::new(size, FontFamily::Proportional)
}

pub fn medium(size: f32) -> egui::FontId {
    egui::FontId::new(size, FontFamily::Name("sans-medium".into()))
}

pub fn semibold(size: f32) -> egui::FontId {
    egui::FontId::new(size, FontFamily::Name("sans-semibold".into()))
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
        assert_eq!(BG, Color32::from_rgb(0x0e, 0x0f, 0x11));
    }
}
