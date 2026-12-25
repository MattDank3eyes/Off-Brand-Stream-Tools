use eframe::egui::{
    self, Color32, CursorIcon, Id, PointerButton, Pos2, Rect, Sense, Stroke, Vec2, ViewportCommand,
};

use crate::theme::{BONE, PANEL, PRIMARY, RULE, TALLY};

pub const RESIZE_EDGE: f32 = 6.0;
pub const RESIZE_CORNER: f32 = 14.0;

const PRESS_ON_CONTROL: &str = "chatterbox-chrome-press-on-control";
const DRAG_SENT: &str = "chatterbox-chrome-drag-sent";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChromeButton {
    Minimize,
    Maximize,
    Restore,
    Close,
}

pub fn window_controls(ui: &mut egui::Ui) {
    ui.spacing_mut().item_spacing.x = 2.0;
    if chrome_button(ui, ChromeButton::Close) {
        ui.ctx().send_viewport_cmd(ViewportCommand::Close);
    }
    let maximized = ui.input(|i| i.viewport().maximized.unwrap_or(false));
    if maximized {
        if chrome_button(ui, ChromeButton::Restore) {
            ui.ctx()
                .send_viewport_cmd(ViewportCommand::Maximized(false));
        }
    } else if chrome_button(ui, ChromeButton::Maximize) {
        ui.ctx().send_viewport_cmd(ViewportCommand::Maximized(true));
    }
    if chrome_button(ui, ChromeButton::Minimize) {
        ui.ctx().send_viewport_cmd(ViewportCommand::Minimized(true));
    }
}

pub fn drag_top_bar(ui: &mut egui::Ui, bar: Rect) {
    let ctx = ui.ctx().clone();
    let press_id = Id::unique(PRESS_ON_CONTROL);
    let drag_id = Id::unique(DRAG_SENT);
    let pressed = ui.input(|i| i.pointer.primary_pressed());
    let down = ui.input(|i| i.pointer.primary_down());
    let origin = ui.input(|i| i.pointer.press_origin());
    let dragging = ui.input(|i| {
        i.pointer.primary_down()
            && i.pointer
                .total_drag_delta()
                .map(|delta| delta.length() > 6.0)
                .unwrap_or(false)
    });
    let double = ui.input(|i| i.pointer.button_double_clicked(PointerButton::Primary));
    let hover = ui.input(|i| i.pointer.hover_pos());

    if pressed {
        let on_control = ctx.viewport(|v| {
            v.hits
                .click
                .as_ref()
                .map(|w| press_hits_control(w.enabled, w.sense.senses_click(), w.rect, bar))
                .unwrap_or(false)
        });
        ctx.data_mut(|d| d.insert_temp(press_id, on_control));
        ctx.data_mut(|d| d.insert_temp(drag_id, false));
    }

    if !down {
        ctx.data_mut(|d| d.insert_temp(drag_id, false));
    }

    let Some(origin) = origin else {
        return;
    };
    if !bar.contains(origin) {
        return;
    }
    let on_control = ctx.data(|d| d.get_temp::<bool>(press_id).unwrap_or(false));
    if on_control {
        return;
    }

    if double && hover.map(|pos| bar.contains(pos)).unwrap_or(false) {
        let maximized = ui.input(|i| i.viewport().maximized.unwrap_or(false));
        ctx.send_viewport_cmd(ViewportCommand::Maximized(!maximized));
    }

    let already = ctx.data(|d| d.get_temp::<bool>(drag_id).unwrap_or(false));
    if dragging && !already {
        ctx.send_viewport_cmd(ViewportCommand::StartDrag);
        ctx.data_mut(|d| d.insert_temp(drag_id, true));
    }
}

pub fn resize_handles(ui: &mut egui::Ui) {
    let maximized = ui.input(|i| i.viewport().maximized.unwrap_or(false));
    let fullscreen = ui.input(|i| i.viewport().fullscreen.unwrap_or(false));
    paint_window_edge(ui, maximized || fullscreen);
    if maximized || fullscreen {
        return;
    }
    let rect = ui.ctx().viewport_rect();
    for (direction, handle) in resize_handle_rects(rect) {
        let id = Id::unique(("chatterbox-chrome-resize", direction_key(direction)));
        let response = ui.interact(handle, id, Sense::drag());
        if response.hovered() || response.dragged() {
            ui.ctx().set_cursor_icon(cursor_for(direction));
        }
        let pressed = ui.input(|i| i.pointer.primary_pressed());
        if (pressed && response.hovered()) || response.drag_started_by(PointerButton::Primary) {
            ui.ctx()
                .send_viewport_cmd(ViewportCommand::BeginResize(direction));
        }
    }
}

pub fn press_hits_control(enabled: bool, senses_click: bool, widget: Rect, bar: Rect) -> bool {
    enabled
        && senses_click
        && widget.width() + 8.0 < bar.width()
        && widget.height() <= bar.height() + 1.0
}

fn chrome_button(ui: &mut egui::Ui, kind: ChromeButton) -> bool {
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(28.0), Sense::click());
    let hovered = response.hovered();
    let fill = match kind {
        ChromeButton::Close if hovered => TALLY,
        _ if hovered => Color32::from_rgb(0x2a, 0x2a, 0x2c),
        _ => PANEL,
    };
    ui.painter().rect_filled(rect, 6.0, fill);
    let stroke = Stroke::new(1.4, if hovered { BONE } else { PRIMARY });
    let c = rect.center();
    match kind {
        ChromeButton::Minimize => {
            ui.painter()
                .line_segment([Pos2::new(c.x - 6.0, c.y), Pos2::new(c.x + 6.0, c.y)], stroke);
        }
        ChromeButton::Maximize => {
            ui.painter().rect_stroke(
                Rect::from_center_size(c, Vec2::splat(11.0)),
                1.0,
                stroke,
                egui::StrokeKind::Inside,
            );
        }
        ChromeButton::Restore => {
            ui.painter().rect_stroke(
                Rect::from_center_size(c + Vec2::new(-1.5, 1.5), Vec2::splat(9.0)),
                1.0,
                stroke,
                egui::StrokeKind::Inside,
            );
            ui.painter().rect_stroke(
                Rect::from_center_size(c + Vec2::new(1.5, -1.5), Vec2::splat(9.0)),
                1.0,
                stroke,
                egui::StrokeKind::Inside,
            );
        }
        ChromeButton::Close => {
            ui.painter().line_segment(
                [Pos2::new(c.x - 5.0, c.y - 5.0), Pos2::new(c.x + 5.0, c.y + 5.0)],
                stroke,
            );
            ui.painter().line_segment(
                [Pos2::new(c.x + 5.0, c.y - 5.0), Pos2::new(c.x - 5.0, c.y + 5.0)],
                stroke,
            );
        }
    }
    response.clicked()
}

fn paint_window_edge(ui: &egui::Ui, maximized: bool) {
    if maximized {
        return;
    }
    ui.painter().rect_stroke(
        ui.ctx().viewport_rect(),
        0.0,
        Stroke::new(1.0, RULE),
        egui::StrokeKind::Inside,
    );
}

fn resize_handle_rects(window: Rect) -> [(egui::ResizeDirection, Rect); 8] {
    let e = RESIZE_EDGE;
    let c = RESIZE_CORNER;
    [
        (
            egui::ResizeDirection::NorthWest,
            Rect::from_min_size(window.left_top(), Vec2::splat(c)),
        ),
        (
            egui::ResizeDirection::NorthEast,
            Rect::from_min_size(window.right_top() - Vec2::new(c, 0.0), Vec2::splat(c)),
        ),
        (
            egui::ResizeDirection::SouthWest,
            Rect::from_min_size(window.left_bottom() - Vec2::new(0.0, c), Vec2::splat(c)),
        ),
        (
            egui::ResizeDirection::SouthEast,
            Rect::from_min_size(window.right_bottom() - Vec2::splat(c), Vec2::splat(c)),
        ),
        (
            egui::ResizeDirection::North,
            Rect::from_min_max(
                Pos2::new(window.left() + c, window.top()),
                Pos2::new(window.right() - c, window.top() + e),
            ),
        ),
        (
            egui::ResizeDirection::South,
            Rect::from_min_max(
                Pos2::new(window.left() + c, window.bottom() - e),
                Pos2::new(window.right() - c, window.bottom()),
            ),
        ),
        (
            egui::ResizeDirection::West,
            Rect::from_min_max(
                Pos2::new(window.left(), window.top() + c),
                Pos2::new(window.left() + e, window.bottom() - c),
            ),
        ),
        (
            egui::ResizeDirection::East,
            Rect::from_min_max(
                Pos2::new(window.right() - e, window.top() + c),
                Pos2::new(window.right(), window.bottom() - c),
            ),
        ),
    ]
}

fn cursor_for(direction: egui::ResizeDirection) -> CursorIcon {
    match direction {
        egui::ResizeDirection::North => CursorIcon::ResizeNorth,
        egui::ResizeDirection::South => CursorIcon::ResizeSouth,
        egui::ResizeDirection::East => CursorIcon::ResizeEast,
        egui::ResizeDirection::West => CursorIcon::ResizeWest,
        egui::ResizeDirection::NorthEast => CursorIcon::ResizeNorthEast,
        egui::ResizeDirection::NorthWest => CursorIcon::ResizeNorthWest,
        egui::ResizeDirection::SouthEast => CursorIcon::ResizeSouthEast,
        egui::ResizeDirection::SouthWest => CursorIcon::ResizeSouthWest,
    }
}

fn direction_key(direction: egui::ResizeDirection) -> u8 {
    match direction {
        egui::ResizeDirection::North => 0,
        egui::ResizeDirection::South => 1,
        egui::ResizeDirection::East => 2,
        egui::ResizeDirection::West => 3,
        egui::ResizeDirection::NorthEast => 4,
        egui::ResizeDirection::NorthWest => 5,
        egui::ResizeDirection::SouthEast => 6,
        egui::ResizeDirection::SouthWest => 7,
    }
}
