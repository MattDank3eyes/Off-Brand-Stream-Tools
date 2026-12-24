use crate::model::Source;
use crate::{CANVAS_H, CANVAS_W};

pub const SNAP: f32 = 12.0;
pub const MIN_SIZE: f32 = 16.0;

pub fn fit_preview(avail_w: f32, avail_h: f32) -> (f32, f32) {
    let max_w = avail_w.max(1.0);
    let max_h = (avail_h - 8.0).max(1.0);
    let mut w = max_w;
    let mut h = w * 9.0 / 16.0;
    if h > max_h {
        h = max_h;
        w = h * 16.0 / 9.0;
    }
    if w > max_w {
        w = max_w;
        h = w * 9.0 / 16.0;
    }
    (w.max(1.0), h.max(1.0))
}

pub fn center_preview(dock_x: f32, dock_y: f32, dock_w: f32, dock_h: f32, w: f32, h: f32) -> (f32, f32) {
    (
        dock_x + (dock_w - w).max(0.0) * 0.5,
        dock_y + (dock_h - h).max(0.0) * 0.5,
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handle {
    Move,
    N,
    S,
    E,
    W,
    Ne,
    Nw,
    Se,
    Sw,
}

impl Handle {
    pub fn keeps_aspect(self) -> bool {
        matches!(self, Self::Ne | Self::Nw | Self::Se | Self::Sw)
    }
}

pub fn view_to_canvas(
    view_x: f32,
    view_y: f32,
    view_w: f32,
    view_h: f32,
    px: f32,
    py: f32,
) -> (f32, f32) {
    let sx = CANVAS_W as f32 / view_w.max(1.0);
    let sy = CANVAS_H as f32 / view_h.max(1.0);
    ((px - view_x) * sx, (py - view_y) * sy)
}

pub fn canvas_to_view(
    view_x: f32,
    view_y: f32,
    view_w: f32,
    view_h: f32,
    cx: f32,
    cy: f32,
) -> (f32, f32) {
    let sx = view_w / CANVAS_W as f32;
    let sy = view_h / CANVAS_H as f32;
    (view_x + cx * sx, view_y + cy * sy)
}

pub fn hit_handle(src: &Source, cx: f32, cy: f32, handle_canvas: f32) -> Option<Handle> {
    if src.locked || !src.visible {
        return None;
    }
    let points = [
        (Handle::Nw, src.x, src.y),
        (Handle::N, src.x + src.w * 0.5, src.y),
        (Handle::Ne, src.x + src.w, src.y),
        (Handle::E, src.x + src.w, src.y + src.h * 0.5),
        (Handle::Se, src.x + src.w, src.y + src.h),
        (Handle::S, src.x + src.w * 0.5, src.y + src.h),
        (Handle::Sw, src.x, src.y + src.h),
        (Handle::W, src.x, src.y + src.h * 0.5),
    ];
    for (handle, hx, hy) in points {
        if (cx - hx).abs() <= handle_canvas && (cy - hy).abs() <= handle_canvas {
            return Some(handle);
        }
    }
    None
}

pub fn hit_source(src: &Source, cx: f32, cy: f32) -> bool {
    src.visible && cx >= src.x && cy >= src.y && cx <= src.x + src.w && cy <= src.y + src.h
}

pub fn pick_source(
    sources: &[Source],
    cx: f32,
    cy: f32,
    handle_canvas: f32,
) -> Option<(usize, Handle)> {
    for (index, src) in sources.iter().enumerate().rev() {
        if !src.visible {
            continue;
        }
        if let Some(handle) = hit_handle(src, cx, cy, handle_canvas) {
            return Some((index, handle));
        }
        if hit_source(src, cx, cy) {
            return Some((index, Handle::Move));
        }
    }
    None
}

pub fn apply_drag(
    src: &mut Source,
    handle: Handle,
    origin: (f32, f32, f32, f32),
    dx: f32,
    dy: f32,
    free_resize: bool,
) {
    if src.locked {
        return;
    }
    let (ox, oy, ow, oh) = origin;
    if handle == Handle::Move {
        src.x = ox + dx;
        src.y = oy + dy;
        snap_move(src);
        clamp(src);
        return;
    }
    let mut x = ox;
    let mut y = oy;
    let mut w = ow;
    let mut h = oh;
    let left = matches!(handle, Handle::W | Handle::Nw | Handle::Sw);
    let right = matches!(handle, Handle::E | Handle::Ne | Handle::Se);
    let top = matches!(handle, Handle::N | Handle::Nw | Handle::Ne);
    let bottom = matches!(handle, Handle::S | Handle::Sw | Handle::Se);
    if left {
        x += dx;
        w -= dx;
    }
    if right {
        w += dx;
    }
    if top {
        y += dy;
        h -= dy;
    }
    if bottom {
        h += dy;
    }
    if handle.keeps_aspect() && !free_resize && ow > 0.0 && oh > 0.0 {
        let aspect = ow / oh;
        if (w / ow - 1.0).abs() > (h / oh - 1.0).abs() {
            h = w / aspect;
        } else {
            w = h * aspect;
        }
        if top && !bottom {
            y = oy + oh - h;
        }
        if left && !right {
            x = ox + ow - w;
        }
    }
    src.x = x;
    src.y = y;
    src.w = w.max(MIN_SIZE);
    src.h = h.max(MIN_SIZE);
    snap_resize(src, handle);
    clamp(src);
}

pub fn drag_should_apply(view_dx: f32, view_dy: f32) -> bool {
    view_dx.hypot(view_dy) >= 4.0
}

pub fn nudge(src: &mut Source, dx: f32, dy: f32) {
    if src.locked {
        return;
    }
    src.x += dx;
    src.y += dy;
    clamp(src);
}

fn snap_value(value: f32, targets: &[f32]) -> f32 {
    let mut best = value;
    let mut dist = SNAP + 1.0;
    for target in targets {
        let d = (value - target).abs();
        if d <= SNAP && d < dist {
            best = *target;
            dist = d;
        }
    }
    best
}

fn snap_move(src: &mut Source) {
    let cw = CANVAS_W as f32;
    let ch = CANVAS_H as f32;
    let xs = [0.0, cw, cw * 0.5, cw - src.w, (cw - src.w) * 0.5];
    let ys = [0.0, ch, ch * 0.5, ch - src.h, (ch - src.h) * 0.5];
    let dx = snap_value(src.x, &xs) - src.x;
    let dy = snap_value(src.y, &ys) - src.y;
    let right = snap_value(src.x + src.w, &[0.0, cw, cw * 0.5]) - (src.x + src.w);
    let bottom = snap_value(src.y + src.h, &[0.0, ch, ch * 0.5]) - (src.y + src.h);
    if right != 0.0 && (dx == 0.0 || right.abs() < dx.abs()) {
        src.x += right;
    } else {
        src.x += dx;
    }
    if bottom != 0.0 && (dy == 0.0 || bottom.abs() < dy.abs()) {
        src.y += bottom;
    } else {
        src.y += dy;
    }
}

fn snap_resize(src: &mut Source, handle: Handle) {
    let cw = CANVAS_W as f32;
    let ch = CANVAS_H as f32;
    if matches!(handle, Handle::W | Handle::Nw | Handle::Sw) {
        let snapped = snap_value(src.x, &[0.0, cw * 0.5]);
        let delta = snapped - src.x;
        src.x = snapped;
        src.w -= delta;
    }
    if matches!(handle, Handle::E | Handle::Ne | Handle::Se) {
        let right = snap_value(src.x + src.w, &[cw, cw * 0.5]);
        src.w = right - src.x;
    }
    if matches!(handle, Handle::N | Handle::Nw | Handle::Ne) {
        let snapped = snap_value(src.y, &[0.0, ch * 0.5]);
        let delta = snapped - src.y;
        src.y = snapped;
        src.h -= delta;
    }
    if matches!(handle, Handle::S | Handle::Sw | Handle::Se) {
        let bottom = snap_value(src.y + src.h, &[ch, ch * 0.5]);
        src.h = bottom - src.y;
    }
}

fn clamp(src: &mut Source) {
    src.w = src.w.clamp(MIN_SIZE, CANVAS_W as f32);
    src.h = src.h.clamp(MIN_SIZE, CANVAS_H as f32);
    src.x = src.x.clamp(0.0, CANVAS_W as f32 - src.w);
    src.y = src.y.clamp(0.0, CANVAS_H as f32 - src.h);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SourceKind;

    fn camera() -> Source {
        Source::new(SourceKind::Camera, "Camera")
    }

    #[test]
    fn preview_stays_inside_a_short_or_narrow_dock() {
        let (w, h) = fit_preview(900.0, 200.0);
        assert!(w <= 900.0, "width {w}");
        assert!(h <= 192.0, "height {h}");
        assert!((w / h - 16.0 / 9.0).abs() < 0.02);
        let (w, h) = fit_preview(180.0, 800.0);
        assert!(w <= 180.0, "width {w}");
        assert!(h <= 792.0, "height {h}");
        let (w, h) = fit_preview(40.0, 30.0);
        assert!(w <= 40.0 && h <= 22.0);
    }

    #[test]
    fn scaled_preview_maps_back_to_canvas_pixels() {
        let (x, y) = view_to_canvas(10.0, 20.0, 640.0, 360.0, 10.0 + 320.0, 20.0 + 180.0);
        assert!((x - 640.0).abs() < 0.01);
        assert!((y - 360.0).abs() < 0.01);
    }

    #[test]
    fn corner_resize_keeps_aspect_and_shift_frees_it() {
        let mut src = camera();
        let origin = (src.x, src.y, src.w, src.h);
        apply_drag(&mut src, Handle::Se, origin, 48.0, 0.0, false);
        assert!((src.w / src.h - 480.0 / 270.0).abs() < 0.02);
        let mut free = camera();
        free.h = 200.0;
        let free_origin = (free.x, free.y, free.w, free.h);
        apply_drag(&mut free, Handle::Se, free_origin, 48.0, 0.0, true);
        assert!((free.h - 200.0).abs() < 0.01);
        assert!(free.w > 480.0);
    }

    #[test]
    fn locked_source_does_not_move_or_nudge() {
        let mut src = camera();
        src.locked = true;
        let origin = (src.x, src.y, src.w, src.h);
        apply_drag(&mut src, Handle::Move, origin, 40.0, 20.0, false);
        nudge(&mut src, 5.0, 5.0);
        assert_eq!((src.x, src.y), (80.0, 80.0));
    }

    #[test]
    fn preview_canvas_centers_inside_the_dock() {
        let (w, h) = fit_preview(800.0, 500.0);
        let (x, y) = center_preview(10.0, 20.0, 800.0, 500.0, w, h);
        assert!((x - (10.0 + (800.0 - w) * 0.5)).abs() < 0.01);
        assert!((y - (20.0 + (500.0 - h) * 0.5)).abs() < 0.01);
        assert!(x > 10.0 || (w - 800.0).abs() < 0.01);
        assert!(y > 20.0 || (h - 500.0).abs() < 0.01);
    }

    #[test]
    fn a_click_does_not_start_a_resize() {
        assert!(!drag_should_apply(0.0, 0.0));
        assert!(!drag_should_apply(1.0, 0.0));
        assert!(!drag_should_apply(3.9, 0.0));
        assert!(drag_should_apply(5.0, 0.0));
    }

    #[test]
    fn the_top_visible_source_gets_the_pointer() {
        let mut screen = Source::new(SourceKind::Screen, "Screen");
        screen.x = 0.0;
        screen.y = 0.0;
        screen.w = CANVAS_W as f32;
        screen.h = CANVAS_H as f32;
        let camera = camera();
        let sources = vec![screen.clone(), camera.clone()];
        let (index, handle) = pick_source(&sources, camera.x + 20.0, camera.y + 20.0, 8.0).unwrap();
        assert_eq!(index, 1);
        assert_eq!(handle, Handle::Move);
        let (corner, handle) =
            pick_source(&sources, camera.x + camera.w, camera.y + camera.h, 10.0).unwrap();
        assert_eq!(corner, 1);
        assert_eq!(handle, Handle::Se);
        let mut covered = sources;
        covered.swap(0, 1);
        let (index, _) = pick_source(&covered, camera.x + 20.0, camera.y + 20.0, 8.0).unwrap();
        assert_eq!(index, 1);
        let mut hidden = covered;
        hidden[1].visible = false;
        let (index, _) = pick_source(&hidden, 100.0, 100.0, 8.0).unwrap();
        assert_eq!(index, 0);
    }

    #[test]
    fn move_snaps_to_the_canvas_edge() {
        let mut src = camera();
        let origin = (src.x, src.y, src.w, src.h);
        apply_drag(&mut src, Handle::Move, origin, -74.0, -74.0, false);
        assert_eq!(src.x, 0.0);
        assert_eq!(src.y, 0.0);
    }
}
