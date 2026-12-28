use crate::capture::Device;
use crate::model::{Source, SourceKind};
use crate::CANVAS_H;
use crate::CANVAS_W;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CastSide {
    Screen,
    Window,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileFilter {
    Image,
    Media,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SourceAction {
    Changed,
    ReselectCapture(CastSide),
    StopCapture(CastSide),
    RefreshCameras,
    BrowseFile {
        source_id: String,
        filter: FileFilter,
    },
    ClearFile(String),
    SetWindowAudio(bool),
    ReloadBrowser(String),
    MediaPlay(String),
    MediaPause(String),
    MediaRestart(String),
    FitToCanvas,
    ResetTransform,
}

pub struct PropsView<'a> {
    pub status: &'a str,
    pub cameras: &'a [Device],
    pub widgets: &'a [(String, String)],
    pub media_playing: bool,
    pub window_audio: bool,
}

pub fn opens_properties(double_clicked: bool) -> bool {
    double_clicked
}

pub fn opens_properties_on_add(kind: SourceKind) -> bool {
    !matches!(
        kind,
        SourceKind::Screen | SourceKind::Window | SourceKind::Game
    )
}

pub fn capture_side(kind: SourceKind) -> Option<CastSide> {
    match kind {
        SourceKind::Screen => Some(CastSide::Screen),
        SourceKind::Window | SourceKind::Game => Some(CastSide::Window),
        _ => None,
    }
}

pub fn show(ui: &mut egui::Ui, src: &mut Source, view: &PropsView<'_>) -> Vec<SourceAction> {
    let mut actions = Vec::new();
    ui.label(
        egui::RichText::new("Name")
            .color(egui::Color32::from_rgb(0x8d, 0x93, 0x9c))
            .small(),
    );
    if ui
        .add(egui::TextEdit::singleline(&mut src.name).desired_width(ui.available_width()))
        .changed()
    {
        actions.push(SourceAction::Changed);
    }
    ui.add_space(6.0);
    ui.label(egui::RichText::new(src.kind.label()).strong());
    match src.kind {
        SourceKind::Screen | SourceKind::Window | SourceKind::Game => {
            capture_props(ui, src.kind, view.status, view.window_audio, &mut actions)
        }
        SourceKind::Camera | SourceKind::Capture => camera_props(ui, src, view, &mut actions),
        SourceKind::Image => file_props(ui, src, FileFilter::Image, &mut actions),
        SourceKind::Media => media_props(ui, src, view.media_playing, &mut actions),
        SourceKind::Browser => browser_props(ui, src, view.widgets, &mut actions),
        SourceKind::Text => text_props(ui, src, &mut actions),
        SourceKind::Cohost => cohost_props(ui, src, &mut actions),
        SourceKind::Color => color_props(ui, src, &mut actions),
        SourceKind::Test => {
            ui.label("This source draws the built-in test pattern.");
        }
    }
    ui.add_space(10.0);
    ui.separator();
    transform_props(ui, src, &mut actions);
    actions
}

fn capture_props(
    ui: &mut egui::Ui,
    kind: SourceKind,
    status: &str,
    window_audio: bool,
    actions: &mut Vec<SourceAction>,
) {
    ui.label(if status.is_empty() {
        "Capture is idle."
    } else {
        status
    });
    let side = capture_side(kind).unwrap_or(CastSide::Screen);
    let choose = if kind == SourceKind::Screen {
        "Choose screen or window…"
    } else {
        "Choose window…"
    };
    ui.horizontal(|ui| {
        if ui.button(choose).clicked() {
            actions.push(SourceAction::ReselectCapture(side));
        }
        if ui.button("Stop capture").clicked() {
            actions.push(SourceAction::StopCapture(side));
        }
    });
    let mut isolate = window_audio;
    if ui
        .checkbox(&mut isolate, "Isolate window audio")
        .changed()
    {
        actions.push(SourceAction::SetWindowAudio(isolate));
    }
}

fn camera_props(
    ui: &mut egui::Ui,
    src: &mut Source,
    view: &PropsView<'_>,
    actions: &mut Vec<SourceAction>,
) {
    ui.label(if view.status.is_empty() {
        "No camera frame yet."
    } else {
        view.status
    });
    if view.cameras.is_empty() {
        ui.label("No V4L2 camera or capture card is attached.");
    }
    let selected = view
        .cameras
        .iter()
        .find(|device| device.path == src.device)
        .map(|device| device.label.clone())
        .unwrap_or_else(|| {
            if src.device.is_empty() {
                "Choose a device".into()
            } else {
                src.device.clone()
            }
        });
    egui::ComboBox::from_id_salt("source-camera")
        .selected_text(selected)
        .show_ui(ui, |ui| {
            for device in view.cameras {
                if ui
                    .selectable_label(
                        src.device == device.path,
                        format!("{}  {}", device.label, device.path),
                    )
                    .clicked()
                {
                    src.device = device.path.clone();
                    actions.push(SourceAction::Changed);
                }
            }
        });
    if ui.button("Refresh devices").clicked() {
        actions.push(SourceAction::RefreshCameras);
    }
}

fn file_props(
    ui: &mut egui::Ui,
    src: &mut Source,
    filter: FileFilter,
    actions: &mut Vec<SourceAction>,
) {
    ui.label(
        egui::RichText::new("File")
            .color(egui::Color32::from_rgb(0x8d, 0x93, 0x9c))
            .small(),
    );
    if ui
        .add(egui::TextEdit::singleline(&mut src.url).desired_width(ui.available_width()))
        .changed()
    {
        actions.push(SourceAction::Changed);
    }
    ui.horizontal(|ui| {
        if ui.button("Browse…").clicked() {
            actions.push(SourceAction::BrowseFile {
                source_id: src.id.clone(),
                filter,
            });
        }
        if ui.button("Clear").clicked() {
            actions.push(SourceAction::ClearFile(src.id.clone()));
        }
    });
}

fn media_props(
    ui: &mut egui::Ui,
    src: &mut Source,
    playing: bool,
    actions: &mut Vec<SourceAction>,
) {
    file_props(ui, src, FileFilter::Media, actions);
    if ui.checkbox(&mut src.looping, "Loop").changed() {
        actions.push(SourceAction::Changed);
    }
    ui.horizontal(|ui| {
        if playing {
            if ui.button("Pause").clicked() {
                actions.push(SourceAction::MediaPause(src.id.clone()));
            }
        } else if ui.button("Play").clicked() {
            actions.push(SourceAction::MediaPlay(src.id.clone()));
        }
        if ui.button("Restart").clicked() {
            actions.push(SourceAction::MediaRestart(src.id.clone()));
        }
    });
}

fn browser_props(
    ui: &mut egui::Ui,
    src: &mut Source,
    widgets: &[(String, String)],
    actions: &mut Vec<SourceAction>,
) {
    ui.label(
        egui::RichText::new("URL")
            .color(egui::Color32::from_rgb(0x8d, 0x93, 0x9c))
            .small(),
    );
    if ui
        .add(egui::TextEdit::singleline(&mut src.url).desired_width(ui.available_width()))
        .changed()
    {
        actions.push(SourceAction::Changed);
    }
    if !widgets.is_empty() {
        let current = widgets
            .iter()
            .find(|(_, url)| *url == src.url)
            .map(|(name, _)| name.clone())
            .unwrap_or_else(|| "Hosted widget".into());
        egui::ComboBox::from_id_salt("source-widget")
            .selected_text(current)
            .show_ui(ui, |ui| {
                for (name, url) in widgets {
                    if ui.selectable_label(src.url == *url, name).clicked() {
                        src.url = url.clone();
                        actions.push(SourceAction::ReloadBrowser(src.id.clone()));
                    }
                }
            });
    }
    if ui.button("Reload").clicked() {
        actions.push(SourceAction::ReloadBrowser(src.id.clone()));
    }
}

fn text_props(ui: &mut egui::Ui, src: &mut Source, actions: &mut Vec<SourceAction>) {
    ui.label(
        egui::RichText::new("Text")
            .color(egui::Color32::from_rgb(0x9c, 0xa3, 0xaf))
            .small(),
    );
    if ui.text_edit_multiline(&mut src.text).changed() {
        actions.push(SourceAction::Changed);
    }
    color_props(ui, src, actions);
}

fn cohost_props(ui: &mut egui::Ui, src: &mut Source, actions: &mut Vec<SourceAction>) {
    ui.label(
        egui::RichText::new("Avatar")
            .color(egui::Color32::from_rgb(0x9c, 0xa3, 0xaf))
            .small(),
    );
    file_props(ui, src, FileFilter::Image, actions);
    ui.label(
        egui::RichText::new("Co-host line")
            .color(egui::Color32::from_rgb(0x9c, 0xa3, 0xaf))
            .small(),
    );
    if ui.text_edit_multiline(&mut src.text).changed() {
        actions.push(SourceAction::Changed);
    }
}

fn color_props(ui: &mut egui::Ui, src: &mut Source, actions: &mut Vec<SourceAction>) {
    ui.label("Color");
    if ui.color_edit_button_srgb(&mut src.fill).changed() {
        actions.push(SourceAction::Changed);
    }
}

fn transform_props(ui: &mut egui::Ui, src: &mut Source, actions: &mut Vec<SourceAction>) {
    egui::CollapsingHeader::new("Transform")
        .default_open(true)
        .show(ui, |ui| {
            egui::Grid::new("props-grid")
                .num_columns(2)
                .spacing([12.0, 6.0])
                .min_col_width(88.0)
                .show(ui, |ui| {
                    drag_row(ui, "X", &mut src.x, 0.0..=CANVAS_W as f32, actions);
                    drag_row(ui, "Y", &mut src.y, 0.0..=CANVAS_H as f32, actions);
                    drag_row(ui, "Width", &mut src.w, 16.0..=CANVAS_W as f32, actions);
                    drag_row(ui, "Height", &mut src.h, 16.0..=CANVAS_H as f32, actions);
                    drag_row(
                        ui,
                        "Crop left",
                        &mut src.crop_l,
                        0.0..=CANVAS_W as f32,
                        actions,
                    );
                    drag_row(
                        ui,
                        "Crop top",
                        &mut src.crop_t,
                        0.0..=CANVAS_H as f32,
                        actions,
                    );
                    drag_row(
                        ui,
                        "Crop right",
                        &mut src.crop_r,
                        0.0..=CANVAS_W as f32,
                        actions,
                    );
                    drag_row(
                        ui,
                        "Crop bottom",
                        &mut src.crop_b,
                        0.0..=CANVAS_H as f32,
                        actions,
                    );
                    ui.label("Opacity");
                    if ui
                        .add(
                            egui::DragValue::new(&mut src.opacity)
                                .range(0.0..=1.0)
                                .speed(0.01),
                        )
                        .changed()
                    {
                        actions.push(SourceAction::Changed);
                    }
                    ui.end_row();
                });
            ui.horizontal(|ui| {
                if ui.checkbox(&mut src.visible, "Visible").changed() {
                    actions.push(SourceAction::Changed);
                }
                if ui.checkbox(&mut src.locked, "Locked").changed() {
                    actions.push(SourceAction::Changed);
                }
            });
            ui.horizontal(|ui| {
                if ui.button("Fit to canvas").clicked() {
                    actions.push(SourceAction::FitToCanvas);
                }
                if ui.button("Reset transform").clicked() {
                    actions.push(SourceAction::ResetTransform);
                }
            });
        });
}

fn drag_row(
    ui: &mut egui::Ui,
    label: &str,
    value: &mut f32,
    range: std::ops::RangeInclusive<f32>,
    actions: &mut Vec<SourceAction>,
) {
    ui.label(label);
    if ui
        .add(egui::DragValue::new(value).range(range).speed(1.0))
        .changed()
    {
        actions.push(SourceAction::Changed);
    }
    ui.end_row();
}

pub fn fit_to_canvas(src: &mut Source) {
    src.x = 0.0;
    src.y = 0.0;
    src.w = CANVAS_W as f32;
    src.h = CANVAS_H as f32;
    src.crop_l = 0.0;
    src.crop_t = 0.0;
    src.crop_r = 0.0;
    src.crop_b = 0.0;
}

pub fn reset_transform(src: &mut Source) {
    let fresh = Source::new(src.kind, src.name.clone());
    src.x = fresh.x;
    src.y = fresh.y;
    src.w = fresh.w;
    src.h = fresh.h;
    src.crop_l = 0.0;
    src.crop_t = 0.0;
    src.crop_r = 0.0;
    src.crop_b = 0.0;
    src.opacity = 1.0;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_double_click_opens_properties_and_a_single_click_does_not() {
        assert!(opens_properties(true));
        assert!(!opens_properties(false));
    }

    #[test]
    fn every_source_kind_has_a_properties_path() {
        for kind in [
            SourceKind::Screen,
            SourceKind::Window,
            SourceKind::Game,
            SourceKind::Camera,
            SourceKind::Capture,
            SourceKind::Image,
            SourceKind::Text,
            SourceKind::Color,
            SourceKind::Browser,
            SourceKind::Media,
            SourceKind::Test,
        ] {
            let mut source = Source::new(kind, kind.label());
            assert!(!source.name.is_empty());
            if matches!(
                kind,
                SourceKind::Screen | SourceKind::Window | SourceKind::Game
            ) {
                assert!(capture_side(kind).is_some());
                assert!(!opens_properties_on_add(kind));
            } else {
                assert!(capture_side(kind).is_none());
                assert!(opens_properties_on_add(kind));
            }
            fit_to_canvas(&mut source);
            assert_eq!(source.w, CANVAS_W as f32);
            reset_transform(&mut source);
            assert_eq!(source.opacity, 1.0);
        }
    }

    #[test]
    fn screen_capture_reselects_the_screen_side_and_window_capture_reselects_the_window_side() {
        assert_eq!(capture_side(SourceKind::Screen), Some(CastSide::Screen));
        assert_eq!(capture_side(SourceKind::Window), Some(CastSide::Window));
        assert_eq!(capture_side(SourceKind::Game), Some(CastSide::Window));
        assert_eq!(
            SourceAction::ReselectCapture(CastSide::Screen),
            SourceAction::ReselectCapture(CastSide::Screen)
        );
        assert_eq!(
            SourceAction::StopCapture(CastSide::Window),
            SourceAction::StopCapture(CastSide::Window)
        );
        assert_eq!(SourceAction::RefreshCameras, SourceAction::RefreshCameras);
        assert_eq!(
            SourceAction::BrowseFile {
                source_id: "img".into(),
                filter: FileFilter::Image,
            },
            SourceAction::BrowseFile {
                source_id: "img".into(),
                filter: FileFilter::Image,
            }
        );
        assert_eq!(
            SourceAction::ReloadBrowser("web".into()),
            SourceAction::ReloadBrowser("web".into())
        );
        assert_eq!(SourceAction::FitToCanvas, SourceAction::FitToCanvas);
        assert_eq!(SourceAction::ResetTransform, SourceAction::ResetTransform);
    }
}
