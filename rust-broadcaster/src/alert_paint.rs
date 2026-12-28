use std::cell::Cell;

use crate::alert_style::{enter_ms, EXIT_MS};
use crate::model::AlertPaint;
use crate::{CANVAS_H, CANVAS_W};

thread_local! {
    static CANVAS: Cell<(u32, u32)> = const { Cell::new((CANVAS_W, CANVAS_H)) };
}

fn canvas_w() -> u32 {
    CANVAS.with(|canvas| canvas.get().0)
}

fn canvas_h() -> u32 {
    CANVAS.with(|canvas| canvas.get().1)
}

pub fn draw(dst: &mut [u8], origin: (u32, u32), paint: &AlertPaint) {
    draw_on(dst, origin, paint, CANVAS_W, CANVAS_H);
}

pub fn draw_on(dst: &mut [u8], origin: (u32, u32), paint: &AlertPaint, canvas_w: u32, canvas_h: u32) {
    CANVAS.with(|canvas| canvas.set((canvas_w, canvas_h)));
    draw_inner(dst, origin, paint);
    CANVAS.with(|canvas| canvas.set((CANVAS_W, CANVAS_H)));
}

fn draw_inner(dst: &mut [u8], origin: (u32, u32), paint: &AlertPaint) {
    if paint.banner.is_empty() {
        return;
    }
    let motion = motion(paint);
    if motion.opacity <= 0.01 {
        return;
    }
    let (card_w, card_h, pad, head) = size_metrics(&paint.size);
    let cx = origin.0 as f32 + 360.0;
    let cy = origin.1 as f32 + 84.0;
    let w = card_w * motion.scale;
    let h = card_h * motion.scale;
    let x = cx - w * 0.5;
    let y = cy - h * 0.5 + motion.dy;
    draw_visual(dst, paint, origin, motion.opacity);
    draw_theme(dst, paint, x, y, w, h, pad, head, motion.opacity);
}

struct Motion {
    opacity: f32,
    dy: f32,
    scale: f32,
}

fn motion(paint: &AlertPaint) -> Motion {
    let enter = enter_ms(&paint.animation) as f32;
    let hold = paint.duration_ms as f32;
    let exit = EXIT_MS as f32;
    let t = paint.elapsed_ms as f32;
    if t < enter {
        enter_motion(&paint.animation, (t / enter).clamp(0.0, 1.0))
    } else if t < enter + hold {
        Motion {
            opacity: 1.0,
            dy: 0.0,
            scale: 1.0,
        }
    } else {
        let u = ((t - enter - hold) / exit).clamp(0.0, 1.0);
        let e = ease_in(u);
        Motion {
            opacity: 1.0 - e,
            dy: -20.0 * e,
            scale: 1.0 - 0.03 * e,
        }
    }
}

fn enter_motion(animation: &str, u: f32) -> Motion {
    match animation {
        "slide" => {
            let e = ease_css(u);
            Motion {
                opacity: e,
                dy: -160.0 * (1.0 - e),
                scale: 1.0,
            }
        }
        "rise" => {
            let e = ease_css(u);
            Motion {
                opacity: e,
                dy: 160.0 * (1.0 - e),
                scale: 1.0,
            }
        }
        "pop" => {
            if u < 0.7 {
                let e = ease_css(u / 0.7);
                Motion {
                    opacity: e,
                    dy: 0.0,
                    scale: 0.3 + 0.78 * e,
                }
            } else {
                let e = (u - 0.7) / 0.3;
                Motion {
                    opacity: 1.0,
                    dy: 0.0,
                    scale: 1.08 - 0.08 * e,
                }
            }
        }
        "fade" => Motion {
            opacity: u,
            dy: 0.0,
            scale: 1.0,
        },
        "bounce" => bounce(u),
        "zoom" => {
            let e = ease_css(u);
            Motion {
                opacity: e,
                dy: 0.0,
                scale: 2.2 - 1.2 * e,
            }
        }
        _ => enter_motion("slide", u),
    }
}

fn bounce(u: f32) -> Motion {
    let (dy, opacity) = if u < 0.5 {
        let e = ease_out(u / 0.5);
        (-300.0 * (1.0 - e), e)
    } else if u < 0.65 {
        let e = (u - 0.5) / 0.15;
        (-36.0 * e, 1.0)
    } else if u < 0.8 {
        let e = (u - 0.65) / 0.15;
        (-36.0 * (1.0 - e), 1.0)
    } else if u < 0.9 {
        let e = (u - 0.8) / 0.1;
        (-10.0 * e, 1.0)
    } else {
        let e = (u - 0.9) / 0.1;
        (-10.0 * (1.0 - e), 1.0)
    };
    Motion {
        opacity,
        dy,
        scale: 1.0,
    }
}

fn ease_css(t: f32) -> f32 {
    cubic_bezier(t, 0.2, 1.1, 0.3, 1.0)
}

fn ease_out(t: f32) -> f32 {
    1.0 - (1.0 - t) * (1.0 - t)
}

fn ease_in(t: f32) -> f32 {
    t * t
}

fn cubic_bezier(t: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
    let mut guess = t;
    for _ in 0..6 {
        let x = bezier(guess, x1, x2);
        let dx = bezier_dx(guess, x1, x2);
        if dx.abs() < 1e-5 {
            break;
        }
        guess = (guess - (x - t) / dx).clamp(0.0, 1.0);
    }
    bezier(guess, y1, y2)
}

fn bezier(t: f32, a: f32, b: f32) -> f32 {
    let u = 1.0 - t;
    3.0 * u * u * t * a + 3.0 * u * t * t * b + t * t * t
}

fn bezier_dx(t: f32, a: f32, b: f32) -> f32 {
    let u = 1.0 - t;
    3.0 * u * u * a + 6.0 * u * t * (b - a) + 3.0 * t * t * (1.0 - b)
}

fn size_metrics(size: &str) -> (f32, f32, f32, f32) {
    match size {
        "big" => (460.0, 132.0, 24.0, 38.0),
        "huge" => (560.0, 156.0, 30.0, 50.0),
        _ => (380.0, 112.0, 18.0, 28.0),
    }
}

struct ThemeLook {
    fill_a: [u8; 4],
    fill_b: [u8; 4],
    border: [u8; 4],
    text: [u8; 4],
    accent: [u8; 4],
    highlight: [u8; 4],
    radius: i32,
    border_w: i32,
    glow: [u8; 4],
    glow_r: i32,
    shadow: Option<([u8; 4], i32, i32)>,
}

fn theme_look(theme: &str) -> ThemeLook {
    match theme {
        "glass" => ThemeLook {
            fill_a: [255, 255, 255, 56],
            fill_b: [255, 255, 255, 16],
            border: [255, 255, 255, 115],
            text: [255, 255, 255, 255],
            accent: [255, 255, 255, 255],
            highlight: [159, 232, 255, 255],
            radius: 18,
            border_w: 1,
            glow: [0, 0, 0, 0],
            glow_r: 0,
            shadow: None,
        },
        "sunset" => ThemeLook {
            fill_a: [255, 95, 109, 255],
            fill_b: [255, 195, 113, 255],
            border: [0, 0, 0, 0],
            text: [42, 15, 10, 255],
            accent: [255, 255, 255, 255],
            highlight: [58, 11, 6, 255],
            radius: 18,
            border_w: 0,
            glow: [255, 95, 109, 115],
            glow_r: 18,
            shadow: None,
        },
        "cyber" => ThemeLook {
            fill_a: [10, 4, 26, 242],
            fill_b: [26, 6, 44, 242],
            border: [255, 43, 214, 255],
            text: [255, 255, 255, 255],
            accent: [0, 240, 255, 255],
            highlight: [255, 43, 214, 255],
            radius: 4,
            border_w: 2,
            glow: [255, 43, 214, 115],
            glow_r: 14,
            shadow: Some(([0, 240, 255, 255], 6, 6)),
        },
        "royal" => ThemeLook {
            fill_a: [74, 42, 138, 255],
            fill_b: [28, 15, 58, 255],
            border: [255, 213, 74, 255],
            text: [255, 255, 255, 255],
            accent: [255, 213, 74, 255],
            highlight: [255, 233, 163, 255],
            radius: 18,
            border_w: 2,
            glow: [255, 213, 74, 46],
            glow_r: 8,
            shadow: None,
        },
        "fire" => ThemeLook {
            fill_a: [58, 10, 0, 255],
            fill_b: [194, 65, 12, 255],
            border: [255, 122, 26, 255],
            text: [255, 255, 255, 255],
            accent: [255, 209, 102, 255],
            highlight: [255, 255, 255, 255],
            radius: 18,
            border_w: 2,
            glow: [255, 90, 0, 140],
            glow_r: 18,
            shadow: None,
        },
        "minimal" => ThemeLook {
            fill_a: [255, 255, 255, 255],
            fill_b: [255, 255, 255, 255],
            border: [0, 0, 0, 0],
            text: [17, 17, 17, 255],
            accent: [17, 17, 17, 255],
            highlight: [17, 17, 17, 255],
            radius: 14,
            border_w: 0,
            glow: [0, 0, 0, 90],
            glow_r: 12,
            shadow: None,
        },
        _ => ThemeLook {
            fill_a: [12, 16, 12, 235],
            fill_b: [12, 16, 12, 235],
            border: [139, 92, 246, 255],
            text: [255, 255, 255, 255],
            accent: [139, 92, 246, 255],
            highlight: [255, 213, 74, 255],
            radius: 18,
            border_w: 2,
            glow: [139, 92, 246, 90],
            glow_r: 16,
            shadow: None,
        },
    }
}

fn draw_theme(
    dst: &mut [u8],
    paint: &AlertPaint,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    pad: f32,
    head: f32,
    opacity: f32,
) {
    let look = theme_look(&paint.theme);
    if let Some((color, ox, oy)) = look.shadow {
        fill_round(
            dst,
            x + ox as f32,
            y + oy as f32,
            w,
            h,
            look.radius,
            fade(color, opacity),
        );
    }
    if look.glow_r > 0 {
        fill_round(
            dst,
            x - look.glow_r as f32,
            y - look.glow_r as f32,
            w + look.glow_r as f32 * 2.0,
            h + look.glow_r as f32 * 2.0,
            look.radius + look.glow_r,
            fade(look.glow, opacity * 0.7),
        );
    }
    fill_round_gradient(dst, x, y, w, h, look.radius, look.fill_a, look.fill_b, opacity);
    if look.border_w > 0 {
        stroke_round(
            dst,
            x,
            y,
            w,
            h,
            look.radius,
            look.border_w,
            fade(look.border, opacity),
        );
    }
    let scale = if paint.size == "huge" {
        3
    } else if paint.size == "big" {
        2
    } else {
        2
    };
    let text = fade(look.text, opacity);
    let accent = fade(look.accent, opacity);
    let highlight = fade(look.highlight, opacity);
    let tx = (x + pad) as i32;
    let ty = (y + pad) as i32;
    draw_text(dst, tx, ty, &paint.banner, scale, text, accent, highlight);
    if !paint.message.is_empty() {
        draw_text(
            dst,
            tx,
            ty + (head as i32) + 10,
            &paint.message,
            (scale - 1).max(1),
            text,
            text,
            text,
        );
    }
}

fn draw_visual(dst: &mut [u8], paint: &AlertPaint, origin: (u32, u32), opacity: f32) {
    let kind = paint.visual.strip_prefix("lib:").unwrap_or("");
    if kind.is_empty() || paint.visual == "none" {
        return;
    }
    let t = paint.elapsed_ms as f32 / 1000.0;
    let ox = origin.0 as i32;
    let oy = origin.1 as i32;
    match kind {
        "confetti" => {
            let colors = [
                [139, 92, 246, 255],
                [244, 114, 182, 255],
                [239, 68, 68, 255],
                [34, 211, 238, 255],
                [245, 158, 11, 255],
                [163, 230, 53, 255],
            ];
            for i in 0..36 {
                let seed = i as f32 * 17.0;
                let x = ox + 40 + ((seed * 13.0) as i32 % 640);
                let y = oy - 20 + (((t * (80.0 + (i % 7) as f32 * 12.0) + seed) as i32) % 220);
                fill_rect(dst, x, y, 7, 12, fade(colors[i % colors.len()], opacity));
            }
        }
        "coins" => {
            for i in 0..16 {
                let x = ox + 50 + (i * 37) % 620;
                let y = oy - 16 + (((t * (70.0 + i as f32 * 4.0) + i as f32 * 20.0) as i32) % 220);
                fill_ellipse(dst, x, y, 11, 11, fade([245, 158, 11, 255], opacity));
            }
        }
        "money" => {
            for i in 0..14 {
                let x = ox + 30 + (i * 43) % 640;
                let y = oy - 24 + (((t * (90.0 + i as f32 * 5.0) + i as f32 * 18.0) as i32) % 230);
                fill_rect(dst, x, y, 40, 20, fade([22, 163, 74, 255], opacity));
            }
        }
        "hearts" => {
            let colors = [[244, 114, 182, 230], [239, 68, 68, 230], [139, 92, 246, 230]];
            for i in 0..14 {
                let x = ox + 40 + (i * 41) % 640;
                let y = oy + 200 - (((t * (60.0 + i as f32 * 6.0) + i as f32 * 16.0) as i32) % 230);
                fill_ellipse(dst, x, y, 8, 8, fade(colors[i as usize % 3], opacity));
            }
        }
        "sparkles" => {
            let colors = [
                [245, 158, 11, 255],
                [196, 181, 253, 255],
                [255, 255, 255, 255],
                [253, 230, 138, 255],
            ];
            for i in 0..22 {
                let phase = ((t * 1.4 + i as f32 * 0.17) % 1.0 - 0.5).abs();
                let a = ((1.0 - phase * 2.0).clamp(0.0, 1.0) * opacity * 255.0) as u8;
                let x = ox + 36 + (i * 29) % 650;
                let y = oy + 10 + (i * 19) % 180;
                put_star(dst, x, y, [colors[i as usize % 4][0], colors[i as usize % 4][1], colors[i as usize % 4][2], a]);
            }
        }
        "fireworks" => {
            let bursts = [(80, 70, [245, 158, 11, 255]), (230, 60, [139, 92, 246, 255]), (160, 110, [239, 68, 68, 255])];
            for (bx, by, color) in bursts {
                let local = (t + bx as f32 * 0.01) % 1.4;
                let r = (local / 1.4 * 48.0) as i32;
                let a = ((1.0 - local / 1.4) * opacity * 255.0) as u8;
                for k in 0..14 {
                    let ang = k as f32 * std::f32::consts::TAU / 14.0;
                    let x = ox + bx + (ang.cos() * r as f32) as i32;
                    let y = oy + by + (ang.sin() * r as f32) as i32;
                    fill_ellipse(dst, x, y, 3, 3, [color[0], color[1], color[2], a]);
                }
            }
        }
        _ => {}
    }
}

fn fade(mut c: [u8; 4], opacity: f32) -> [u8; 4] {
    c[3] = ((c[3] as f32) * opacity.clamp(0.0, 1.0)) as u8;
    c
}

fn fill_round(dst: &mut [u8], x: f32, y: f32, w: f32, h: f32, radius: i32, color: [u8; 4]) {
    fill_round_gradient(dst, x, y, w, h, radius, color, color, 1.0);
}

fn fill_round_gradient(
    dst: &mut [u8],
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    radius: i32,
    a: [u8; 4],
    b: [u8; 4],
    opacity: f32,
) {
    let x0 = x.floor() as i32;
    let y0 = y.floor() as i32;
    let x1 = (x + w).ceil() as i32;
    let y1 = (y + h).ceil() as i32;
    let r = radius.max(0);
    for py in y0..y1 {
        let v = if y1 == y0 {
            0.0
        } else {
            (py - y0) as f32 / (y1 - y0) as f32
        };
        let mut color = [
            lerp(a[0], b[0], v),
            lerp(a[1], b[1], v),
            lerp(a[2], b[2], v),
            lerp(a[3], b[3], v),
        ];
        color = fade(color, opacity);
        for px in x0..x1 {
            if inside_round(px, py, x0, y0, x1, y1, r) {
                blend(dst, px, py, color);
            }
        }
    }
}

fn stroke_round(
    dst: &mut [u8],
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    radius: i32,
    width: i32,
    color: [u8; 4],
) {
    let x0 = x.floor() as i32;
    let y0 = y.floor() as i32;
    let x1 = (x + w).ceil() as i32;
    let y1 = (y + h).ceil() as i32;
    for py in y0..y1 {
        for px in x0..x1 {
            let outer = inside_round(px, py, x0, y0, x1, y1, radius);
            let inner = inside_round(
                px,
                py,
                x0 + width,
                y0 + width,
                x1 - width,
                y1 - width,
                (radius - width).max(0),
            );
            if outer && !inner {
                blend(dst, px, py, color);
            }
        }
    }
}

fn inside_round(px: i32, py: i32, x0: i32, y0: i32, x1: i32, y1: i32, r: i32) -> bool {
    if px < x0 || py < y0 || px >= x1 || py >= y1 {
        return false;
    }
    let r = r.max(0);
    let cx = if px < x0 + r {
        x0 + r
    } else if px >= x1 - r {
        x1 - r - 1
    } else {
        return true;
    };
    let cy = if py < y0 + r {
        y0 + r
    } else if py >= y1 - r {
        y1 - r - 1
    } else {
        return true;
    };
    let dx = px - cx;
    let dy = py - cy;
    dx * dx + dy * dy <= r * r
}

fn fill_rect(dst: &mut [u8], x: i32, y: i32, w: i32, h: i32, color: [u8; 4]) {
    for py in y..y + h {
        for px in x..x + w {
            blend(dst, px, py, color);
        }
    }
}

fn fill_ellipse(dst: &mut [u8], cx: i32, cy: i32, rx: i32, ry: i32, color: [u8; 4]) {
    for py in cy - ry..=cy + ry {
        for px in cx - rx..=cx + rx {
            let dx = (px - cx) as f32 / rx.max(1) as f32;
            let dy = (py - cy) as f32 / ry.max(1) as f32;
            if dx * dx + dy * dy <= 1.0 {
                blend(dst, px, py, color);
            }
        }
    }
}

fn put_star(dst: &mut [u8], x: i32, y: i32, color: [u8; 4]) {
    for d in -3..=3 {
        blend(dst, x + d, y, color);
        blend(dst, x, y + d, color);
    }
}

fn lerp(a: u8, b: u8, t: f32) -> u8 {
    (a as f32 + (b as f32 - a as f32) * t).round() as u8
}

fn blend(dst: &mut [u8], x: i32, y: i32, c: [u8; 4]) {
    if x < 0 || y < 0 || x >= canvas_w() as i32 || y >= canvas_h() as i32 {
        return;
    }
    let i = ((y as u32 * canvas_w() + x as u32) * 4) as usize;
    if i + 3 >= dst.len() {
        return;
    }
    let a = c[3] as f32 / 255.0;
    if a <= 0.01 {
        return;
    }
    for k in 0..3 {
        dst[i + k] = (c[k] as f32 * a + dst[i + k] as f32 * (1.0 - a)) as u8;
    }
    dst[i + 3] = 255;
}

fn draw_text(
    dst: &mut [u8],
    x: i32,
    y: i32,
    text: &str,
    scale: i32,
    color: [u8; 4],
    _accent: [u8; 4],
    _highlight: [u8; 4],
) {
    let mut cx = x;
    for ch in text.chars().take(48) {
        draw_glyph(dst, cx, y, ch, scale, color);
        cx += 6 * scale;
    }
}

fn draw_glyph(dst: &mut [u8], x: i32, y: i32, ch: char, scale: i32, color: [u8; 4]) {
    let bits = glyph(ch);
    for row in 0..7 {
        for col in 0..5 {
            if bits[row] & (1 << (4 - col)) != 0 {
                fill_rect(dst, x + col as i32 * scale, y + row as i32 * scale, scale, scale, color);
            }
        }
    }
}

fn glyph(ch: char) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1E],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0E],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x01, 0x01, 0x01, 0x01, 0x11, 0x11, 0x0E],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0E, 0x11, 0x10, 0x0E, 0x01, 0x11, 0x0E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],
        '3' => [0x0E, 0x11, 0x01, 0x06, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        '$' => [0x04, 0x0F, 0x14, 0x0E, 0x05, 0x1E, 0x04],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        ',' => [0x00, 0x00, 0x00, 0x00, 0x0C, 0x04, 0x08],
        '!' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        ':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        _ => [0x1F, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1F],
    }
}
