use eframe::egui::{
    self, Color32, CursorIcon, Id, PointerButton, Pos2, Rect, Sense, Stroke, Vec2, ViewportCommand,
};

use crate::theme::{BONE, MUTED, PANEL_RAISED, RULE, TALLY};

pub const RESIZE_EDGE: f32 = 6.0;
pub const RESIZE_CORNER: f32 = 14.0;

const PRESS_ON_CONTROL: &str = "studio-chrome-press-on-control";
const DRAG_SENT: &str = "studio-chrome-drag-sent";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChromeButton {
    Minimize,
    Maximize,
    Restore,
    Close,
}

pub fn prepare_top_bar(ui: &mut egui::Ui) {
    ui.style_mut().interaction.selectable_labels = false;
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
        let id = Id::unique(("studio-chrome-resize", direction_key(direction)));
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

pub fn resize_direction_at(window: Rect, pos: Pos2) -> Option<egui::ResizeDirection> {
    if !window.expand(0.5).contains(pos) {
        return None;
    }
    let left = pos.x - window.left() <= RESIZE_CORNER;
    let right = window.right() - pos.x <= RESIZE_CORNER;
    let top = pos.y - window.top() <= RESIZE_CORNER;
    let bottom = window.bottom() - pos.y <= RESIZE_CORNER;
    let on_left = pos.x - window.left() <= RESIZE_EDGE;
    let on_right = window.right() - pos.x <= RESIZE_EDGE;
    let on_top = pos.y - window.top() <= RESIZE_EDGE;
    let on_bottom = window.bottom() - pos.y <= RESIZE_EDGE;
    match (left && top, right && top, left && bottom, right && bottom) {
        (true, _, _, _) => Some(egui::ResizeDirection::NorthWest),
        (_, true, _, _) => Some(egui::ResizeDirection::NorthEast),
        (_, _, true, _) => Some(egui::ResizeDirection::SouthWest),
        (_, _, _, true) => Some(egui::ResizeDirection::SouthEast),
        _ if on_top => Some(egui::ResizeDirection::North),
        _ if on_bottom => Some(egui::ResizeDirection::South),
        _ if on_left => Some(egui::ResizeDirection::West),
        _ if on_right => Some(egui::ResizeDirection::East),
        _ => None,
    }
}

pub fn resize_handle_rects(window: Rect) -> [(egui::ResizeDirection, Rect); 8] {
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

pub fn cursor_for(direction: egui::ResizeDirection) -> CursorIcon {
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

pub fn press_hits_control(enabled: bool, senses_click: bool, widget: Rect, bar: Rect) -> bool {
    enabled
        && senses_click
        && widget.width() + 8.0 < bar.width()
        && widget.height() <= bar.height() + 1.0
}

fn paint_window_edge(ui: &egui::Ui, maximized: bool) {
    if maximized {
        return;
    }
    let rect = ui.ctx().viewport_rect();
    ui.ctx()
        .layer_painter(egui::LayerId::new(
            egui::Order::Foreground,
            Id::unique("studio-chrome-edge"),
        ))
        .rect_stroke(rect, 0.0, Stroke::new(1.0, RULE), egui::StrokeKind::Inside);
}

fn chrome_button(ui: &mut egui::Ui, button: ChromeButton) -> bool {
    let (rect, resp) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::click());
    let hovered = resp.hovered();
    let fill = if hovered {
        if button == ChromeButton::Close {
            TALLY
        } else {
            PANEL_RAISED
        }
    } else {
        Color32::TRANSPARENT
    };
    ui.painter().rect_filled(rect, 8.0, fill);
    let color = if hovered { BONE } else { MUTED };
    paint_chrome_icon(ui.painter(), rect.shrink(8.0), button, color);
    let tip = match button {
        ChromeButton::Minimize => "Minimize",
        ChromeButton::Maximize => "Maximize",
        ChromeButton::Restore => "Restore",
        ChromeButton::Close => "Close",
    };
    resp.on_hover_text(tip).clicked()
}

fn paint_chrome_icon(painter: &egui::Painter, rect: Rect, button: ChromeButton, color: Color32) {
    let stroke = Stroke::new(1.4, color);
    match button {
        ChromeButton::Minimize => {
            painter.line_segment([rect.left_center(), rect.right_center()], stroke);
        }
        ChromeButton::Maximize => {
            painter.rect_stroke(rect, 1.0, stroke, egui::StrokeKind::Inside);
        }
        ChromeButton::Restore => {
            let back = Rect::from_min_max(
                rect.left_top() + Vec2::new(3.0, 0.0),
                rect.right_bottom() - Vec2::new(0.0, 3.0),
            );
            let front = Rect::from_min_max(
                rect.left_top() + Vec2::new(0.0, 3.0),
                rect.right_bottom() - Vec2::new(3.0, 0.0),
            );
            painter.rect_stroke(back, 1.0, stroke, egui::StrokeKind::Inside);
            painter.rect_stroke(front, 1.0, stroke, egui::StrokeKind::Inside);
        }
        ChromeButton::Close => {
            painter.line_segment([rect.left_top(), rect.right_bottom()], stroke);
            painter.line_segment([rect.right_top(), rect.left_bottom()], stroke);
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn window() -> Rect {
        Rect::from_min_size(Pos2::ZERO, Vec2::new(1440.0, 900.0))
    }

    #[test]
    fn corners_win_over_edges() {
        let rect = window();
        assert_eq!(
            resize_direction_at(rect, Pos2::new(2.0, 2.0)),
            Some(egui::ResizeDirection::NorthWest)
        );
        assert_eq!(
            resize_direction_at(rect, Pos2::new(1438.0, 2.0)),
            Some(egui::ResizeDirection::NorthEast)
        );
        assert_eq!(
            resize_direction_at(rect, Pos2::new(2.0, 898.0)),
            Some(egui::ResizeDirection::SouthWest)
        );
        assert_eq!(
            resize_direction_at(rect, Pos2::new(1438.0, 898.0)),
            Some(egui::ResizeDirection::SouthEast)
        );
    }

    #[test]
    fn edges_map_to_cardinal_directions() {
        let rect = window();
        assert_eq!(
            resize_direction_at(rect, Pos2::new(720.0, 1.0)),
            Some(egui::ResizeDirection::North)
        );
        assert_eq!(
            resize_direction_at(rect, Pos2::new(720.0, 899.0)),
            Some(egui::ResizeDirection::South)
        );
        assert_eq!(
            resize_direction_at(rect, Pos2::new(1.0, 450.0)),
            Some(egui::ResizeDirection::West)
        );
        assert_eq!(
            resize_direction_at(rect, Pos2::new(1439.0, 450.0)),
            Some(egui::ResizeDirection::East)
        );
        assert_eq!(resize_direction_at(rect, Pos2::new(720.0, 450.0)), None);
    }

    #[test]
    fn handle_rects_cover_the_eight_resize_zones() {
        let rect = window();
        let handles = resize_handle_rects(rect);
        assert_eq!(handles.len(), 8);
        for (direction, handle) in handles {
            let sample = handle.center();
            assert_eq!(resize_direction_at(rect, sample), Some(direction));
            assert_eq!(cursor_for(direction), cursor_for(direction));
        }
        assert_eq!(
            cursor_for(egui::ResizeDirection::North),
            CursorIcon::ResizeNorth
        );
        assert_eq!(
            cursor_for(egui::ResizeDirection::SouthEast),
            CursorIcon::ResizeSouthEast
        );
    }

    #[test]
    fn full_width_bar_hits_are_not_controls() {
        let bar = Rect::from_min_size(Pos2::ZERO, Vec2::new(1425.0, 56.0));
        let button = Rect::from_min_size(Pos2::new(1200.0, 12.0), Vec2::new(156.0, 32.0));
        assert!(!press_hits_control(true, true, bar, bar));
        assert!(press_hits_control(true, true, button, bar));
        assert!(!press_hits_control(true, false, button, bar));
    }
}
