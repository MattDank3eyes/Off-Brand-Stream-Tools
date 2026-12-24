use egui::{Color32, CornerRadius, FontData, FontDefinitions, FontFamily, Stroke, Style, Visuals};

pub const BG: Color32 = Color32::from_rgb(0x07, 0x07, 0x08);
pub const PANEL: Color32 = Color32::from_rgb(0x13, 0x13, 0x14);
pub const PANEL_RAISED: Color32 = Color32::from_rgb(0x20, 0x20, 0x21);
pub const RULE: Color32 = Color32::from_rgb(0x26, 0x26, 0x26);
pub const BONE: Color32 = Color32::from_rgb(0xfa, 0xfa, 0xfa);
pub const MUTED: Color32 = Color32::from_rgb(0x9c, 0xa3, 0xaf);
pub const PRIMARY: Color32 = Color32::from_rgb(0x3c, 0xc8, 0xd2);
pub const PRIMARY_DEEP: Color32 = Color32::from_rgb(0x1e, 0x8c, 0x96);
pub const SECONDARY: Color32 = Color32::from_rgb(0x71, 0x9d, 0xef);
pub const PREVIEW: Color32 = Color32::from_rgb(0x34, 0xd3, 0x99);
pub const AMBER: Color32 = Color32::from_rgb(0xfc, 0xd3, 0x4d);
pub const AMBER_DIM: Color32 = Color32::from_rgb(0x8a, 0x74, 0x2a);
pub const TALLY: Color32 = Color32::from_rgb(0xef, 0x44, 0x44);
pub const METER: Color32 = Color32::from_rgb(0x3c, 0xc8, 0xd2);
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
    v.extreme_bg_color = BG;
    v.faint_bg_color = PANEL;
    v.widgets.noninteractive.bg_fill = PANEL;
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, RULE);
    v.widgets.inactive.bg_fill = PANEL_RAISED;
    v.widgets.inactive.weak_bg_fill = PANEL_RAISED;
    v.widgets.inactive.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, RULE);
    v.widgets.hovered.bg_fill = Color32::from_rgb(0x2a, 0x2a, 0x2c);
    v.widgets.hovered.weak_bg_fill = Color32::from_rgb(0x2a, 0x2a, 0x2c);
    v.widgets.hovered.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.hovered.bg_stroke = Stroke::new(1.0, PRIMARY_DEEP);
    v.widgets.active.bg_fill = Color32::from_rgb(0x16, 0x3a, 0x3e);
    v.widgets.active.fg_stroke = Stroke::new(1.0, BONE);
    v.widgets.active.bg_stroke = Stroke::new(1.0, PRIMARY);
    v.widgets.open.bg_fill = PANEL_RAISED;
    v.selection.bg_fill = Color32::from_rgb(0x16, 0x3a, 0x3e);
    v.selection.stroke = Stroke::new(1.0, PRIMARY);
    v.hyperlink_color = PRIMARY;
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
    fn dankos_palette_is_obsidian_cyan_and_not_kick_lime() {
        assert_eq!(BG, Color32::from_rgb(0x07, 0x07, 0x08));
        assert_eq!(PANEL, Color32::from_rgb(0x13, 0x13, 0x14));
        assert_eq!(PANEL_RAISED, Color32::from_rgb(0x20, 0x20, 0x21));
        assert_eq!(RULE, Color32::from_rgb(0x26, 0x26, 0x26));
        assert_eq!(BONE, Color32::from_rgb(0xfa, 0xfa, 0xfa));
        assert_eq!(MUTED, Color32::from_rgb(0x9c, 0xa3, 0xaf));
        assert_eq!(PRIMARY, Color32::from_rgb(0x3c, 0xc8, 0xd2));
        assert_eq!(PRIMARY_DEEP, Color32::from_rgb(0x1e, 0x8c, 0x96));
        assert_eq!(SECONDARY, Color32::from_rgb(0x71, 0x9d, 0xef));
        assert_eq!(PREVIEW, Color32::from_rgb(0x34, 0xd3, 0x99));
        assert_eq!(AMBER, Color32::from_rgb(0xfc, 0xd3, 0x4d));
        assert_eq!(TALLY, Color32::from_rgb(0xef, 0x44, 0x44));
        assert_ne!(PRIMARY, KICK);
        assert_ne!(AMBER, KICK);
        assert_ne!(TALLY, KICK);
        assert_ne!(PRIMARY, Color32::from_rgb(0x8b, 0x5c, 0xf6));
        assert_ne!(PRIMARY, Color32::from_rgb(0xd4, 0x78, 0x3a));
        assert_ne!(PRIMARY, Color32::from_rgb(0xfc, 0xd3, 0x4d));
        assert_ne!(PRIMARY, Color32::from_rgb(0xc6, 0xb1, 0x5a));
        assert_ne!(PRIMARY, Color32::from_rgb(0x53, 0xfc, 0x18));
        assert_eq!(METER, PRIMARY);
    }
}
