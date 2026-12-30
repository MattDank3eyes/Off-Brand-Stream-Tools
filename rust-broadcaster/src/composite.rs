use std::cell::Cell;
use std::collections::HashMap;
use std::sync::Arc;

use crate::filters::{apply_chroma, apply_grade};
use crate::frames::{scale_rgba, Picture};
use crate::model::{Scene, Source, SourceKind, Studio};
use crate::{CANVAS_H, CANVAS_W};

pub struct Frame {
    pub rgba: Vec<u8>,
}

thread_local! {
    static CANVAS: Cell<(u32, u32)> = const { Cell::new((CANVAS_W, CANVAS_H)) };
}

pub fn canvas_w() -> u32 {
    CANVAS.with(|canvas| canvas.get().0)
}

pub fn canvas_h() -> u32 {
    CANVAS.with(|canvas| canvas.get().1)
}

fn set_canvas(w: u32, h: u32) {
    CANVAS.with(|canvas| canvas.set((w.max(1), h.max(1))));
}

impl Frame {
    pub fn black() -> Self {
        Self::sized(CANVAS_W, CANVAS_H)
    }

    pub fn sized(w: u32, h: u32) -> Self {
        Self {
            rgba: vec![0; (w * h * 4) as usize],
        }
    }
}

pub struct Sources<'a> {
    pub camera: Option<&'a Picture>,
    pub screen: Option<&'a Picture>,
    pub window: Option<&'a Picture>,
    pub game: Option<&'a Picture>,
    pub cutout: Option<&'a dyn Fn(&[u8], u32, u32, f32, f32) -> Option<Vec<u8>>>,
    pub files: Option<&'a HashMap<String, Arc<Picture>>>,
}

pub fn render(
    studio: &Studio,
    tick: u64,
    camera: Option<&Picture>,
    screen: Option<&Picture>,
) -> Frame {
    render_sources(
        studio,
        tick,
        Sources {
            camera,
            screen,
            window: None,
            game: None,
            cutout: None,
            files: None,
        },
    )
}

pub fn render_sources(studio: &Studio, tick: u64, sources: Sources<'_>) -> Frame {
    render_scene(studio, studio.program(), tick, sources)
}

pub fn bench_browser_composite(frames: u32) -> f32 {
    let mut studio = Studio::default();
    studio.output_size = "1080p".into();
    let index = studio.add_source(SourceKind::Browser);
    if let Some(src) = studio.scenes[0].sources.get_mut(index) {
        src.w = 1280.0;
        src.h = 720.0;
        src.x = 0.0;
        src.y = 0.0;
    }
    let id = studio.scenes[0].sources[index].id.clone();
    let mut rgba = vec![0u8; 1280 * 720 * 4];
    for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
        px[0] = (i % 251) as u8;
        px[1] = 40;
        px[2] = 180;
        px[3] = if i % 7 == 0 { 0 } else { 180 };
    }
    let picture = Arc::new(crate::frames::Picture::new(1280, 720, rgba));
    let mut files = HashMap::new();
    files.insert(id, picture);
    let start = std::time::Instant::now();
    for tick in 0..frames {
        let sources = Sources {
            camera: None,
            screen: None,
            window: None,
            game: None,
            cutout: None,
            files: Some(&files),
        };
        let _ = render_scene(&studio, studio.program(), tick as u64, sources);
    }
    start.elapsed().as_secs_f32() * 1000.0 / frames.max(1) as f32
}

pub fn render_scene(studio: &Studio, scene: &Scene, tick: u64, sources: Sources<'_>) -> Frame {
    let (cw, ch) = crate::encode::output_pixels(&studio.output_size);
    let previous = (canvas_w(), canvas_h());
    set_canvas(cw, ch);
    let scene = scaled_scene(scene, cw, ch);
    let mut frame = Frame::sized(cw, ch);
    fill(&mut frame.rgba, [12, 10, 8, 255]);
    if scene.sources.iter().all(|s| !s.visible) {
        draw_empty(&mut frame.rgba);
    } else {
        paint_scene(&mut frame.rgba, &scene, tick, &sources);
    }
    if !studio.dash_paint.hidden {
        if studio.widgets.iter().any(|w| w.id == "alerts" && w.on) && !studio.alert_banner.is_empty() {
            draw_banner(&mut frame.rgba, studio);
        }
        if studio.widgets.iter().any(|w| w.id == "chat" && w.on) && !studio.chat.is_empty() {
            draw_chat(&mut frame.rgba, studio);
        }
        if studio.widgets.iter().any(|w| w.id == "goal" && w.on)
            && (!studio.dash_paint.goal_line.is_empty()
                || !studio.dash_paint.follow_line.is_empty()
                || studio.dash_paint.tip_pct > 0.0
                || studio.dash_paint.follow_pct > 0.0)
        {
            draw_goal(&mut frame.rgba, studio);
        }
        if studio.widgets.iter().any(|w| w.id == "media" && w.on) && !studio.dash_paint.media_line.is_empty() {
            draw_media(&mut frame.rgba, studio);
        }
        if studio.widgets.iter().any(|w| w.id == "recent" && w.on) && !studio.dash_paint.recent.is_empty() {
            draw_recent(&mut frame.rgba, studio);
        }
    }
    set_canvas(previous.0, previous.1);
    frame
}

fn scaled_scene(scene: &Scene, cw: u32, ch: u32) -> Scene {
    let mut scene = scene.clone();
    let sx = cw as f32 / CANVAS_W as f32;
    let sy = ch as f32 / CANVAS_H as f32;
    for src in &mut scene.sources {
        src.x *= sx;
        src.y *= sy;
        src.w *= sx;
        src.h *= sy;
    }
    scene
}

fn scale_x(x: u32) -> u32 {
    x.saturating_mul(canvas_w()) / CANVAS_W
}

fn scale_y(y: u32) -> u32 {
    y.saturating_mul(canvas_h()) / CANVAS_H
}

fn grade_is_plain(src: &Source) -> bool {
    let color = &src.color;
    color.brightness.abs() < 0.001
        && (color.contrast - 1.0).abs() < 0.001
        && (color.saturation - 1.0).abs() < 0.001
}

fn live_picture<'a>(src: &Source, sources: &Sources<'a>) -> Option<&'a Picture> {
    match src.kind {
        SourceKind::Camera | SourceKind::Capture => sources.camera,
        SourceKind::Game => sources.game.or(sources.window).or(sources.screen),
        SourceKind::Screen => sources.screen,
        SourceKind::Window => sources.window,
        SourceKind::Image | SourceKind::Media | SourceKind::Browser | SourceKind::Cohost => sources
            .files
            .and_then(|files| files.get(&src.id))
            .map(|picture| picture.as_ref()),
        _ => None,
    }
}

fn paint_scene(dst: &mut [u8], scene: &Scene, tick: u64, sources: &Sources<'_>) {
    for src in &scene.sources {
        if !src.visible {
            continue;
        }
        let filtered = src.chroma
            || (src.cutout && matches!(src.kind, SourceKind::Camera))
            || !grade_is_plain(src);
        if !filtered {
            if let Some(pic) = live_picture(src, sources) {
                blit_picture(dst, pic, src);
                continue;
            }
        }
        let mut layer = source_pixels(src, tick, sources);
        if src.chroma {
            apply_chroma(&mut layer, src.chroma_rgb, 48);
        }
        if src.cutout && matches!(src.kind, SourceKind::Camera) {
            let w = src.w.max(1.0) as u32;
            let h = src.h.max(1.0) as u32;
            if let Some(run) = sources.cutout {
                if let Some(masked) = run(&layer, w, h, src.edge_tightness, src.smoothing) {
                    layer = masked;
                }
            }
        }
        if !grade_is_plain(src) {
            apply_grade(
                &mut layer,
                src.color.brightness,
                src.color.contrast,
                src.color.saturation,
            );
        }
        blit(dst, &layer, src);
    }
}

fn source_pixels(src: &Source, tick: u64, sources: &Sources<'_>) -> Vec<u8> {
    let w = src.w.max(1.0) as u32;
    let h = src.h.max(1.0) as u32;
    match src.kind {
        SourceKind::Test => test_pattern(w, h, tick),
        SourceKind::Color => solid(w, h, src.fill),
        SourceKind::Text => text_card(w, h, &src.text, src.fill),
        SourceKind::Cohost => cohost_layer(w, h, src, sources),
        SourceKind::Camera | SourceKind::Capture => {
            if let Some(pic) = sources.camera {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                missing(w, h, "No camera frame")
            }
        }
        SourceKind::Game => {
            if let Some(pic) = sources.game.or(sources.window).or(sources.screen) {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                missing(w, h, "No game frame")
            }
        }
        SourceKind::Screen => {
            if let Some(pic) = sources.screen {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                missing(w, h, "No screen frame")
            }
        }
        SourceKind::Window => {
            if let Some(pic) = sources.window {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                missing(w, h, "No window frame")
            }
        }
        SourceKind::Image | SourceKind::Media => {
            if let Some(pic) = live_picture(src, sources) {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                missing(w, h, src.kind.label())
            }
        }
        SourceKind::Browser => {
            if let Some(pic) = live_picture(src, sources) {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                text_card(w, h, &src.url, [28, 24, 20])
            }
        }
    }
}

fn missing(w: u32, h: u32, _label: &str) -> Vec<u8> {
    solid(w, h, [22, 18, 14])
}

fn draw_empty(dst: &mut [u8]) {
    fill(dst, [16, 13, 10, 255]);
    for x in scale_x(80)..canvas_w().saturating_sub(scale_x(80)) {
        put(dst, canvas_w(), x, scale_y(80), [58, 50, 40, 255]);
        put(
            dst,
            canvas_w(),
            x,
            canvas_h().saturating_sub(scale_y(80)),
            [58, 50, 40, 255],
        );
    }
}

pub fn test_pattern(w: u32, h: u32, tick: u64) -> Vec<u8> {
    let bars: [[u8; 3]; 8] = [
        [192, 192, 192],
        [192, 192, 0],
        [0, 192, 192],
        [0, 192, 0],
        [192, 0, 192],
        [192, 0, 0],
        [0, 0, 192],
        [18, 16, 14],
    ];
    let mut out = vec![0u8; (w * h * 4) as usize];
    let bar_w = (w / 8).max(1);
    for y in 0..h {
        for x in 0..w {
            let i = ((y * w + x) * 4) as usize;
            let c = bars[((x / bar_w) as usize).min(7)];
            out[i] = c[0];
            out[i + 1] = c[1];
            out[i + 2] = c[2];
            out[i + 3] = 255;
        }
    }
    let slate_x = ((tick * 6) % w.max(1) as u64) as u32;
    for y in (h * 3 / 4)..h {
        for x in slate_x..(slate_x + 48).min(w) {
            let i = ((y * w + x) * 4) as usize;
            out[i] = 212;
            out[i + 1] = 120;
            out[i + 2] = 58;
            out[i + 3] = 255;
        }
    }
    out
}

fn solid(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
    let mut out = vec![0u8; (w * h * 4) as usize];
    for px in out.chunks_exact_mut(4) {
        px[0] = rgb[0];
        px[1] = rgb[1];
        px[2] = rgb[2];
        px[3] = 255;
    }
    out
}

fn labeled(w: u32, h: u32, rgb: [u8; 3], _label: &str) -> Vec<u8> {
    let mut out = solid(w, h, rgb);
    for x in 0..w {
        put(&mut out, w, x, 0, [212, 120, 58, 255]);
        put(&mut out, w, x, h - 1, [212, 120, 58, 255]);
    }
    for y in 0..h {
        put(&mut out, w, 0, y, [212, 120, 58, 255]);
        put(&mut out, w, w - 1, y, [212, 120, 58, 255]);
    }
    out
}

fn cohost_layer(w: u32, h: u32, src: &Source, sources: &Sources<'_>) -> Vec<u8> {
    if !src.visible || src.url.trim().is_empty() {
        return vec![0; (w * h * 4) as usize];
    }
    if let Some(pic) = live_picture(src, sources) {
        return scale_rgba(&pic.rgba, pic.width, pic.height, w, h);
    }
    vec![0; (w * h * 4) as usize]
}

fn text_card(w: u32, h: u32, text: &str, rgb: [u8; 3]) -> Vec<u8> {
    let mut out = solid(w, h, rgb);
    let mark = if text.is_empty() { "TEXT" } else { text };
    let cols = mark.len().min(24) as u32;
    let cell = (w / (cols + 2).max(1)).clamp(4, 18);
    let ox = 8;
    let oy = h / 2 - cell;
    for (i, _) in mark.chars().take(24).enumerate() {
        let x0 = ox + i as u32 * (cell + 2);
        for y in oy..(oy + cell * 2).min(h) {
            for x in x0..(x0 + cell).min(w) {
                put(&mut out, w, x, y, [243, 234, 220, 255]);
            }
        }
    }
    out
}

fn overlay_origin(studio: &Studio, id: &str) -> (u32, u32) {
    let (w, h) = crate::model::overlay_box_size(id, studio.dash_paint.recent.len());
    let pos = crate::model::clamp_overlay_pos(
        studio.overlay_pos.get(id).x,
        studio.overlay_pos.get(id).y,
        w,
        h,
    );
    (pos.x.round() as u32, pos.y.round() as u32)
}

fn draw_banner(dst: &mut [u8], studio: &Studio) {
    let (x0, y0) = overlay_origin(studio, "alerts");
    let (x0, y0) = (scale_x(x0), scale_y(y0));
    let mut paint = studio.dash_paint.alert.clone();
    if paint.banner.is_empty() {
        paint.banner = studio.alert_banner.clone();
        paint.theme = studio.alert_style.theme.clone();
        paint.animation = studio.alert_style.animation.clone();
        paint.visual = studio.alert_style.visual.clone();
        paint.size = "normal".into();
        paint.duration_ms = studio.alert_style.duration_ms;
        paint.elapsed_ms = crate::alert_style::enter_ms(&paint.animation) + 16;
    }
    crate::alert_paint::draw_on(dst, (x0, y0), &paint, canvas_w(), canvas_h());
}

fn draw_chat(dst: &mut [u8], studio: &Studio) {
    let (x0, y0) = overlay_origin(studio, "chat");
    let (x0, y0) = (scale_x(x0), scale_y(y0));
    for y in y0..y0 + scale_y(440) {
        for x in x0..x0 + scale_x(280) {
            blend(dst, canvas_w(), x, y, [0x07, 0x07, 0x08, 180]);
        }
    }
    let start = studio.chat.len().saturating_sub(18);
    let mut y = y0 + scale_y(8);
    for line in studio.chat.iter().skip(start) {
        if y + scale_y(16) > y0 + scale_y(432) {
            break;
        }
        let rgb = crate::chat::platform_rgb(&line.platform);
        for yy in y..y + scale_y(12) {
            for x in x0 + scale_x(6)..x0 + scale_x(10) {
                put(dst, canvas_w(), x, yy, [rgb[0], rgb[1], rgb[2], 255]);
            }
        }
        let badge = crate::chat::platform_label(&line.platform);
        draw_chat_text(dst, x0 + scale_x(14), y, badge, rgb);
        let name_rgb = parse_overlay_color(&line.color).unwrap_or(rgb);
        let mut x = x0 + scale_x(14) + scale_x((badge.len() as u32 + 1) * 6);
        draw_chat_text(dst, x, y, &line.user, name_rgb);
        x += scale_x((line.user.chars().count() as u32 + 2) * 6);
        draw_chat_text(dst, x, y, &line.text, [0xfa, 0xfa, 0xfa]);
        y += scale_y(16);
    }
}

fn parse_overlay_color(value: &str) -> Option<[u8; 3]> {
    let hex = value.trim().strip_prefix('#')?;
    if hex.len() == 6 {
        let n = u32::from_str_radix(hex, 16).ok()?;
        Some([((n >> 16) & 0xff) as u8, ((n >> 8) & 0xff) as u8, (n & 0xff) as u8])
    } else {
        None
    }
}

fn draw_chat_text(dst: &mut [u8], mut x: u32, y: u32, text: &str, rgb: [u8; 3]) {
    for ch in text.chars().take(42) {
        blit_glyph(dst, x, y, ch, rgb);
        x = x.saturating_add(scale_x(6).max(1));
        if x + scale_x(6) >= canvas_w() {
            break;
        }
    }
}

fn blit_glyph(dst: &mut [u8], x: u32, y: u32, ch: char, rgb: [u8; 3]) {
    let glyph = glyph5x7(ch);
    for row in 0..7 {
        let bits = glyph[row];
        for col in 0..5 {
            if bits & (1 << (4 - col)) != 0 {
                put(
                    dst,
                    canvas_w(),
                    x + scale_x(col).max(col),
                    y + scale_y(row as u32).max(row as u32),
                    [rgb[0], rgb[1], rgb[2], 255],
                );
            }
        }
    }
}

fn glyph5x7(ch: char) -> [u8; 7] {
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
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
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
        '3' => [0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x0E, 0x10, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x01, 0x0E],
        ':' => [0x00, 0x04, 0x00, 0x00, 0x04, 0x00, 0x00],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        '!' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
        '?' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        _ => [0x1F, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1F],
    }
}

fn draw_goal(dst: &mut [u8], studio: &Studio) {
    let (x0, y0) = overlay_origin(studio, "goal");
    let (x0, y0) = (scale_x(x0), scale_y(y0));
    for y in y0..y0 + scale_y(60) {
        for x in x0..x0 + scale_x(720) {
            put(dst, canvas_w(), x, y, [0x13, 0x13, 0x14, 230]);
        }
    }
    let fill_w = scale_x(((720.0 * studio.dash_paint.tip_pct.clamp(0.0, 1.0)) as u32).min(720));
    for y in y0 + scale_y(36)..y0 + scale_y(50) {
        for x in x0..x0 + fill_w {
            put(dst, canvas_w(), x, y, [0x3C, 0xC8, 0xD2, 255]);
        }
    }
    let follow_w = scale_x(((720.0 * studio.dash_paint.follow_pct.clamp(0.0, 1.0)) as u32).min(720));
    for y in y0 + scale_y(52)..y0 + scale_y(58) {
        for x in x0..x0 + follow_w {
            put(dst, canvas_w(), x, y, [0x71, 0x9D, 0xEF, 255]);
        }
    }
    let _ = (&studio.dash_paint.goal_line, &studio.dash_paint.follow_line);
}

fn draw_media(dst: &mut [u8], studio: &Studio) {
    let (x0, y0) = overlay_origin(studio, "media");
    let (x0, y0) = (scale_x(x0), scale_y(y0));
    for y in y0..y0 + scale_y(48) {
        for x in x0..x0 + scale_x(480) {
            put(dst, canvas_w(), x, y, [0x20, 0x20, 0x21, 230]);
        }
    }
    for x in x0..x0 + scale_x(480) {
        put(dst, canvas_w(), x, y0, [0x71, 0x9D, 0xEF, 255]);
    }
    let _ = studio.dash_paint.media_line.as_str();
}

fn draw_recent(dst: &mut [u8], studio: &Studio) {
    let (x0, y0) = overlay_origin(studio, "recent");
    let (x0, y0) = (scale_x(x0), scale_y(y0));
    let rows = studio.dash_paint.recent.len().max(1) as u32;
    let h = scale_y(28 + rows * 22);
    for y in y0..y0 + h {
        for x in x0..x0 + scale_x(320) {
            blend(dst, canvas_w(), x, y, [0x13, 0x13, 0x14, 200]);
        }
    }
}

fn blit_picture(dst: &mut [u8], pic: &Picture, src: &Source) {
    let dw = src.w.max(1.0) as u32;
    let dh = src.h.max(1.0) as u32;
    let sw = pic.width;
    let sh = pic.height;
    let bytes = pic.rgba.as_slice();
    if sw == 0 || sh == 0 || bytes.len() < (sw * sh * 4) as usize {
        return;
    }
    let ox = src.x as i32;
    let oy = src.y as i32;
    let scaled = scaled_picture(bytes, sw, sh, dw, dh);
    let pixels = scaled.as_deref().unwrap_or(bytes);
    let opaque = src.opacity >= 0.99 && picture_opaque(pixels);
    if opaque
        && ox >= 0
        && oy >= 0
        && ox + dw as i32 <= canvas_w() as i32
        && oy + dh as i32 <= canvas_h() as i32
    {
        let row = (dw as usize) * 4;
        for y in 0..dh {
            let s = (y as usize) * row;
            let d = (((oy as u32 + y) * canvas_w() + ox as u32) * 4) as usize;
            dst[d..d + row].copy_from_slice(&pixels[s..s + row]);
        }
        return;
    }
    let opacity = (src.opacity.clamp(0.0, 1.0) * 255.0) as u16;
    for y in 0..dh {
        let dy = oy + y as i32;
        if dy < 0 || dy >= canvas_h() as i32 {
            continue;
        }
        let src_row = (y * dw * 4) as usize;
        for x in 0..dw {
            let dx = ox + x as i32;
            if dx < 0 || dx >= canvas_w() as i32 {
                continue;
            }
            let si = src_row + (x * 4) as usize;
            if si + 3 >= pixels.len() {
                continue;
            }
            let di = ((dy as u32 * canvas_w() + dx as u32) * 4) as usize;
            let a = ((pixels[si + 3] as u16) * opacity / 255) as u16;
            if a == 0 {
                continue;
            }
            if a >= 255 {
                dst[di..di + 4].copy_from_slice(&pixels[si..si + 4]);
                dst[di + 3] = 255;
            } else {
                blend_pixel(&mut dst[di..di + 4], &pixels[si..si + 4], a);
            }
        }
    }
}

fn picture_opaque(pixels: &[u8]) -> bool {
    pixels.chunks_exact(4).all(|px| px[3] == 255)
}

thread_local! {
    static SCALE_CACHE: std::cell::RefCell<Option<(usize, u32, u32, u32, u32, Vec<u8>)>> = const { std::cell::RefCell::new(None) };
}

fn scaled_picture(bytes: &[u8], sw: u32, sh: u32, dw: u32, dh: u32) -> Option<Vec<u8>> {
    if sw == dw && sh == dh {
        return None;
    }
    let key = bytes.as_ptr() as usize;
    SCALE_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        if let Some((ptr, csw, csh, cdw, cdh, scaled)) = cache.as_ref() {
            if *ptr == key && *csw == sw && *csh == sh && *cdw == dw && *cdh == dh {
                return Some(scaled.clone());
            }
        }
        let scaled = crate::frames::scale_rgba(bytes, sw, sh, dw, dh);
        *cache = Some((key, sw, sh, dw, dh, scaled.clone()));
        Some(scaled)
    })
}

fn blend_pixel(dst: &mut [u8], src: &[u8], alpha: u16) {
    let inv = 255 - alpha;
    for c in 0..3 {
        dst[c] = ((src[c] as u16 * alpha + dst[c] as u16 * inv) / 255) as u8;
    }
    dst[3] = 255;
}

fn blit(dst: &mut [u8], layer: &[u8], src: &Source) {
    let lw = src.w.max(1.0) as u32;
    let lh = src.h.max(1.0) as u32;
    let dx = src.x as i32;
    let dy = src.y as i32;
    let opacity = src.opacity.clamp(0.0, 1.0);
    for y in 0..lh {
        for x in 0..lw {
            let sx = dx + x as i32;
            let sy = dy + y as i32;
            if sx < 0 || sy < 0 || sx >= canvas_w() as i32 || sy >= canvas_h() as i32 {
                continue;
            }
            let li = ((y * lw + x) * 4) as usize;
            if li + 3 >= layer.len() {
                continue;
            }
            let a = (layer[li + 3] as f32 / 255.0) * opacity;
            if a <= 0.01 {
                continue;
            }
            let di = ((sy as u32 * canvas_w() + sx as u32) * 4) as usize;
            for c in 0..3 {
                let under = dst[di + c] as f32;
                let over = layer[li + c] as f32;
                dst[di + c] = (over * a + under * (1.0 - a)) as u8;
            }
            dst[di + 3] = 255;
        }
    }
}

fn fill(dst: &mut [u8], c: [u8; 4]) {
    for px in dst.chunks_exact_mut(4) {
        px.copy_from_slice(&c);
    }
}

fn put(dst: &mut [u8], w: u32, x: u32, y: u32, c: [u8; 4]) {
    let i = ((y * w + x) * 4) as usize;
    if i + 3 < dst.len() {
        dst[i..i + 4].copy_from_slice(&c);
    }
}

fn blend(dst: &mut [u8], w: u32, x: u32, y: u32, c: [u8; 4]) {
    let i = ((y * w + x) * 4) as usize;
    if i + 3 >= dst.len() {
        return;
    }
    let a = c[3] as f32 / 255.0;
    for k in 0..3 {
        dst[i + k] = (c[k] as f32 * a + dst[i + k] as f32 * (1.0 - a)) as u8;
    }
}

pub fn non_black_ratio(rgba: &[u8]) -> f32 {
    let mut n = 0u32;
    let mut lit = 0u32;
    for px in rgba.chunks_exact(4).step_by(32) {
        n += 1;
        if px[0] > 8 || px[1] > 8 || px[2] > 8 {
            lit += 1;
        }
    }
    if n == 0 {
        0.0
    } else {
        lit as f32 / n as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Studio;

    #[test]
    fn output_1080p_composites_at_1920_by_1080() {
        let mut studio = Studio::default();
        studio.output_size = "1080p".into();
        studio.add_source(SourceKind::Color);
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = CANVAS_W as f32;
        studio.preview_mut().sources[0].h = CANVAS_H as f32;
        studio.preview_mut().sources[0].fill = [20, 180, 40];
        let frame = render(&studio, 1, None, None);
        assert_eq!(frame.rgba.len(), (1920 * 1080 * 4) as usize);
        let i = ((100 * 1920 + 100) * 4) as usize;
        assert_eq!(&frame.rgba[i..i + 3], &[20, 180, 40]);
    }

    #[test]
    fn empty_scene_is_not_color_bars() {
        let studio = Studio::default();
        let frame = render(&studio, 3, None, None);
        assert_eq!(frame.rgba.len(), (CANVAS_W * CANVAS_H * 4) as usize);
        assert!(frame.rgba[0] < 40 && frame.rgba[1] < 40 && frame.rgba[2] < 40);
    }

    #[test]
    fn test_pattern_source_is_not_black() {
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Test);
        let frame = render(&studio, 3, None, None);
        assert!(non_black_ratio(&frame.rgba) > 0.5);
    }

    #[test]
    fn camera_picture_is_painted_when_the_slot_has_a_frame() {
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Camera);
        let mut rgba = vec![0u8; (64 * 36 * 4) as usize];
        for px in rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&[180, 90, 40, 255]);
        }
        let pic = crate::frames::Picture::new(64, 36, rgba);
        let frame = render(&studio, 1, Some(&pic), None);
        assert!(non_black_ratio(&frame.rgba) > 0.05);
    }

    #[test]
    fn full_camera_frame_fills_the_source_box() {
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Camera);
        let src = studio.preview().sources[0].clone();
        let mut rgba = vec![0u8; (CANVAS_W * CANVAS_H * 4) as usize];
        for px in rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&[20, 180, 40, 255]);
        }
        let pic = crate::frames::Picture::new(CANVAS_W, CANVAS_H, rgba);
        let frame = render(&studio, 1, Some(&pic), None);
        let x = (src.x + src.w - 4.0) as u32;
        let y = (src.y + src.h - 4.0) as u32;
        let i = ((y * CANVAS_W + x) * 4) as usize;
        assert!(
            frame.rgba[i + 1] > 150,
            "camera box right edge stayed empty: {:?}",
            &frame.rgba[i..i + 4]
        );
    }

    #[test]
    fn a_screen_behind_the_camera_shows_around_it() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Camera);
        studio.add_source(SourceKind::Screen);
        let pixels = (CANVAS_W * CANVAS_H * 4) as usize;
        let screen_px = vec![40u8, 40, 40, 255].repeat(pixels / 4);
        let camera_px = vec![180u8, 20, 20, 255].repeat(pixels / 4);
        let screen = crate::frames::Picture::new(CANVAS_W, CANVAS_H, screen_px);
        let camera = crate::frames::Picture::new(CANVAS_W, CANVAS_H, camera_px);
        let frame = render_sources(
            &studio,
            1,
            Sources {
                camera: Some(&camera),
                screen: Some(&screen),
                window: None,
                game: None,
                cutout: None,
                files: None,
            },
        );
        assert_eq!(
            pixel(&frame.rgba, 10, 10)[0],
            40,
            "screen should show outside the camera"
        );
        assert_eq!(
            pixel(&frame.rgba, 100, 100)[0],
            180,
            "camera stays in front of the screen"
        );
    }

    #[test]
    fn screen_and_window_sources_use_different_pictures() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Screen);
        studio.add_source(SourceKind::Window);
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = 200.0;
        studio.preview_mut().sources[0].h = 200.0;
        studio.preview_mut().sources[1].x = 400.0;
        studio.preview_mut().sources[1].y = 0.0;
        studio.preview_mut().sources[1].w = 200.0;
        studio.preview_mut().sources[1].h = 200.0;
        let screen = solid_picture([10, 20, 200, 255]);
        let window = solid_picture([200, 30, 10, 255]);
        let frame = render_sources(
            &studio,
            1,
            Sources {
                camera: None,
                screen: Some(&screen),
                window: Some(&window),
                game: None,
                cutout: None,
                files: None,
            },
        );
        assert_eq!(pixel(&frame.rgba, 20, 20)[2], 200);
        assert_eq!(pixel(&frame.rgba, 420, 20)[0], 200);
        assert_ne!(
            pixel(&frame.rgba, 20, 20)[2],
            pixel(&frame.rgba, 420, 20)[2]
        );
    }

    #[test]
    fn browser_source_alpha_blends_over_the_layer_below() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Screen);
        let browser = studio.add_source(SourceKind::Browser);
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = CANVAS_W as f32;
        studio.preview_mut().sources[0].h = CANVAS_H as f32;
        studio.preview_mut().sources[1].x = 0.0;
        studio.preview_mut().sources[1].y = 0.0;
        studio.preview_mut().sources[1].w = CANVAS_W as f32;
        studio.preview_mut().sources[1].h = CANVAS_H as f32;
        studio.preview_mut().sources[1].opacity = 1.0;
        let screen = crate::frames::Picture::new(
            CANVAS_W,
            CANVAS_H,
            vec![40u8, 180, 40, 255].repeat((CANVAS_W * CANVAS_H) as usize),
        );
        let overlay = crate::frames::Picture::new(
            CANVAS_W,
            CANVAS_H,
            vec![0u8, 0, 0, 0].repeat((CANVAS_W * CANVAS_H) as usize),
        );
        let id = studio.preview().sources[browser].id.clone();
        let mut files = HashMap::new();
        files.insert(id, Arc::new(overlay));
        let frame = render_sources(
            &studio,
            1,
            Sources {
                camera: None,
                screen: Some(&screen),
                window: None,
                game: None,
                cutout: None,
                files: Some(&files),
            },
        );
        assert_eq!(pixel(&frame.rgba, 40, 40), [40, 180, 40, 255]);
    }

    #[test]
    fn a_cohost_source_without_an_avatar_renders_fully_transparent() {
        let src = Source::new(SourceKind::Cohost, "Co-host");
        let pixels = source_pixels(
            &src,
            1,
            &Sources {
                camera: None,
                screen: None,
                window: None,
                game: None,
                cutout: None,
                files: None,
            },
        );
        assert!(!pixels.is_empty());
        assert!(pixels.chunks_exact(4).all(|px| px[3] == 0));
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Cohost);
        let cohost = studio.preview().sources[0].clone();
        let frame = render(&studio, 1, None, None);
        let x = (cohost.x + 8.0) as u32;
        let y = (cohost.y + 8.0) as u32;
        assert_eq!(pixel(&frame.rgba, x, y), [12, 10, 8, 255]);
    }

    #[test]
    fn a_cohost_source_paints_a_loaded_avatar() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Cohost);
        studio.preview_mut().sources[0].url = "avatar.png".into();
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = 80.0;
        studio.preview_mut().sources[0].h = 80.0;
        let id = studio.preview().sources[0].id.clone();
        let picture = Arc::new(solid_picture([20, 180, 40, 255]));
        let mut files = HashMap::new();
        files.insert(id, picture);
        let frame = render_sources(
            &studio,
            1,
            Sources {
                camera: None,
                screen: None,
                window: None,
                game: None,
                cutout: None,
                files: Some(&files),
            },
        );
        assert_eq!(pixel(&frame.rgba, 10, 10)[1], 180);
    }

    #[test]
    fn an_image_source_paints_its_decoded_picture() {
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Image);
        let id = studio.preview().sources[0].id.clone();
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = 80.0;
        studio.preview_mut().sources[0].h = 80.0;
        let picture = Arc::new(solid_picture([20, 180, 40, 255]));
        let mut files = HashMap::new();
        files.insert(id, picture);
        let frame = render_sources(
            &studio,
            1,
            Sources {
                camera: None,
                screen: None,
                window: None,
                game: None,
                cutout: None,
                files: Some(&files),
            },
        );
        assert_eq!(pixel(&frame.rgba, 10, 10)[1], 180);
    }

    fn solid_picture(rgba: [u8; 4]) -> crate::frames::Picture {
        let mut buf = vec![0u8; 16 * 16 * 4];
        for px in buf.chunks_exact_mut(4) {
            px.copy_from_slice(&rgba);
        }
        crate::frames::Picture::new(16, 16, buf)
    }

    fn pixel(rgba: &[u8], x: u32, y: u32) -> [u8; 4] {
        let i = ((y * CANVAS_W + x) * 4) as usize;
        [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
    }

    #[test]
    fn empty_goal_chat_and_recent_do_not_paint_the_bottom_bar() {
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Color);
        studio.preview_mut().sources[0].fill = [40, 180, 40];
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = CANVAS_W as f32;
        studio.preview_mut().sources[0].h = CANVAS_H as f32;
        for widget in &mut studio.widgets {
            if matches!(widget.id.as_str(), "goal" | "chat" | "recent") {
                widget.on = true;
            }
        }
        studio.dash_paint.goal_line.clear();
        studio.dash_paint.follow_line.clear();
        studio.dash_paint.tip_pct = 0.0;
        studio.dash_paint.follow_pct = 0.0;
        studio.chat.clear();
        studio.dash_paint.recent.clear();
        let frame = render(&studio, 1, None, None);
        let sample = pixel(&frame.rgba, 640, 670);
        assert_eq!(
            sample,
            [40, 180, 40, 255],
            "empty overlays painted a dark bar: {sample:?}"
        );
        for y in 640..700 {
            for x in (280..1000).step_by(40) {
                let px = pixel(&frame.rgba, x, y);
                assert_eq!(px, [40, 180, 40, 255], "dark overlay at {x},{y}: {px:?}");
            }
        }
    }

    #[test]
    fn moved_goal_overlay_paints_at_the_saved_origin() {
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Color);
        studio.preview_mut().sources[0].fill = [40, 180, 40];
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = CANVAS_W as f32;
        studio.preview_mut().sources[0].h = CANVAS_H as f32;
        for widget in &mut studio.widgets {
            if widget.id == "goal" {
                widget.on = true;
            }
        }
        studio.dash_paint.goal_line = "Tip goal".into();
        studio.dash_paint.tip_pct = 0.5;
        studio.overlay_pos.goal = crate::model::OverlayPos::new(100.0, 200.0);
        let frame = render(&studio, 1, None, None);
        let painted = pixel(&frame.rgba, 110, 210);
        assert_eq!(&painted[..3], &[0x13, 0x13, 0x14]);
        assert_eq!(pixel(&frame.rgba, 640, 670), [40, 180, 40, 255]);
    }

    fn alert_studio(theme: &str, animation: &str, elapsed_ms: u32) -> Studio {
        let mut studio = Studio::default();
        studio.add_source(crate::model::SourceKind::Color);
        studio.preview_mut().sources[0].fill = [40, 180, 40];
        studio.preview_mut().sources[0].x = 0.0;
        studio.preview_mut().sources[0].y = 0.0;
        studio.preview_mut().sources[0].w = CANVAS_W as f32;
        studio.preview_mut().sources[0].h = CANVAS_H as f32;
        for widget in &mut studio.widgets {
            if widget.id == "alerts" {
                widget.on = true;
            }
        }
        studio.alert_banner = "Ada tipped $5.00".into();
        studio.dash_paint.alert = crate::model::AlertPaint {
            theme: theme.into(),
            animation: animation.into(),
            visual: "none".into(),
            size: "normal".into(),
            banner: studio.alert_banner.clone(),
            message: "hi".into(),
            elapsed_ms,
            duration_ms: 6000,
        };
        studio
    }

    fn alert_lit(frame: &Frame) -> u32 {
        let mut n = 0;
        for y in 20..200 {
            for x in 280..1000 {
                if pixel(&frame.rgba, x, y) != [40, 180, 40, 255] {
                    n += 1;
                }
            }
        }
        n
    }

    #[test]
    fn each_alert_theme_paints_a_distinct_card() {
        let mut samples = Vec::new();
        for theme in crate::alert_style::THEMES {
            let studio = alert_studio(theme, "fade", 700);
            let frame = render(&studio, 1, None, None);
            assert!(alert_lit(&frame) > 200, "{theme} card missing");
            samples.push((theme, pixel(&frame.rgba, 640, 120)));
        }
        for i in 0..samples.len() {
            for j in i + 1..samples.len() {
                assert_ne!(
                    samples[i].1, samples[j].1,
                    "{} and {} painted the same center pixel",
                    samples[i].0, samples[j].0
                );
            }
        }
    }

    #[test]
    fn each_alert_animation_moves_the_card_by_elapsed_ms() {
        for animation in crate::alert_style::ANIMATIONS {
            let start = render(&alert_studio("neon", animation, 0), 1, None, None);
            let mid = render(&alert_studio("neon", animation, 180), 1, None, None);
            let hold = render(&alert_studio("neon", animation, 1200), 1, None, None);
            let exit = render(
                &alert_studio(
                    "neon",
                    animation,
                    crate::alert_style::enter_ms(animation) + 6000 + 200,
                ),
                1,
                None,
                None,
            );
            assert!(alert_lit(&hold) > 200, "{animation} hold frame empty");
            assert_ne!(start.rgba, hold.rgba, "{animation} enter matched hold");
            assert_ne!(mid.rgba, hold.rgba, "{animation} mid matched hold");
            assert_ne!(exit.rgba, hold.rgba, "{animation} exit matched hold");
        }
    }
}
