//! Software compositor for the 1280×720 program canvas.
//! Preview and the live encode share this picture. There is no second encoder for preview.

use crate::filters::{apply_chroma, apply_grade};
use crate::frames::{scale_rgba, Picture};
use crate::model::{Scene, Source, SourceKind, Studio};
use crate::{CANVAS_H, CANVAS_W};

pub struct Frame {
    pub rgba: Vec<u8>,
}

impl Frame {
    pub fn black() -> Self {
        Self {
            rgba: vec![0; (CANVAS_W * CANVAS_H * 4) as usize],
        }
    }
}

pub struct Sources<'a> {
    pub camera: Option<&'a Picture>,
    pub screen: Option<&'a Picture>,
    pub window: Option<&'a Picture>,
    pub game: Option<&'a Picture>,
    pub cutout: Option<&'a dyn Fn(&[u8], u32, u32) -> Option<Vec<u8>>>,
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
        },
    )
}

pub fn render_sources(studio: &Studio, tick: u64, sources: Sources<'_>) -> Frame {
    render_program(studio, tick, sources, None)
}

pub fn render_program(
    studio: &Studio,
    tick: u64,
    sources: Sources<'_>,
    stinger: Option<&[u8]>,
) -> Frame {
    if let Some((run, progress)) = studio.program_progress(tick) {
        let from = render_scene_index(studio, run.from_scene, tick, &sources);
        let to = render_scene_index(studio, run.to_scene, tick, &sources);
        let mut frame = Frame {
            rgba: crate::transitions::blend(
                &from.rgba,
                &to.rgba,
                &blend_params(studio, run.kind, progress, stinger),
            ),
        };
        paint_overlays(studio, &mut frame.rgba);
        return frame;
    }
    let mut frame = render_scene_index(studio, program_index(studio), tick, &sources);
    paint_overlays(studio, &mut frame.rgba);
    frame
}

pub fn render_preview(
    studio: &Studio,
    tick: u64,
    sources: Sources<'_>,
    stinger: Option<&[u8]>,
) -> Frame {
    if let Some((run, progress)) = studio.preview_progress(tick) {
        let from = render_scene_index(studio, run.from_scene, tick, &sources);
        let to = render_scene_index(studio, run.to_scene, tick, &sources);
        return Frame {
            rgba: crate::transitions::blend(
                &from.rgba,
                &to.rgba,
                &blend_params(studio, run.kind, progress, stinger),
            ),
        };
    }
    if studio.studio_mode {
        if let Some((run, progress)) = studio.program_progress(tick) {
            let from = render_scene_index(studio, run.from_scene, tick, &sources);
            let to = render_scene_index(studio, run.to_scene, tick, &sources);
            return Frame {
                rgba: crate::transitions::blend(
                    &from.rgba,
                    &to.rgba,
                    &blend_params(studio, run.kind, progress, stinger),
                ),
            };
        }
        return render_scene_index(studio, studio.preview_scene, tick, &sources);
    }
    render_program(studio, tick, sources, stinger)
}

fn program_index(studio: &Studio) -> usize {
    if studio.studio_mode {
        studio.program_scene
    } else {
        studio.preview_scene
    }
    .min(studio.scenes.len().saturating_sub(1))
}

fn render_scene_index(studio: &Studio, index: usize, tick: u64, sources: &Sources<'_>) -> Frame {
    let mut frame = Frame::black();
    fill(&mut frame.rgba, [12, 10, 8, 255]);
    let scene = &studio.scenes[index.min(studio.scenes.len().saturating_sub(1))];
    if scene.sources.iter().all(|s| !s.visible) {
        draw_empty(&mut frame.rgba);
    } else {
        paint_scene(&mut frame.rgba, scene, tick, sources);
    }
    frame
}

fn blend_params(
    studio: &Studio,
    kind: crate::transitions::TransitionKind,
    progress: f32,
    stinger: Option<&[u8]>,
) -> crate::transitions::BlendParams {
    let cut = studio.transition_ms > 0
        && (progress * studio.transition_ms as f32) >= studio.stinger_point_ms as f32;
    crate::transitions::BlendParams {
        kind,
        progress,
        fade_rgb: studio.transition_fade_rgb,
        luma: studio.luma_kind(),
        softness: studio.transition_softness,
        stinger: stinger.map(|s| s.to_vec()),
        stinger_cut: cut,
    }
}

fn paint_overlays(studio: &Studio, rgba: &mut [u8]) {
    if studio.widgets.iter().any(|w| w.id == "alerts" && w.on) && !studio.alert_banner.is_empty() {
        draw_banner(rgba, &studio.alert_banner);
    }
    if studio.widgets.iter().any(|w| w.id == "chat" && w.on) {
        draw_chat(rgba, studio);
    }
    if studio.countdown_left_ms > 0 && !studio.countdown_label.is_empty() {
        draw_countdown(rgba, studio);
    }
    if studio.portrait_guides {
        draw_portrait_guides(rgba);
    }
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
        SourceKind::Game => sources.game.or(sources.screen),
        SourceKind::Screen => sources.screen,
        SourceKind::Window => sources.window,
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
        // A plain camera or capture is scaled straight onto the canvas. The old
        // path allocated a second frame and ran a colour grade that changes nothing.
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
            // A missing or failed model leaves the full camera frame. The old
            // centre ellipse is not a person cutout.
            if let Some(run) = sources.cutout {
                if let Some(masked) = run(&layer, w, h) {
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
        SourceKind::Camera | SourceKind::Capture => {
            if let Some(pic) = sources.camera {
                scale_rgba(&pic.rgba, pic.width, pic.height, w, h)
            } else {
                missing(w, h, "No camera frame")
            }
        }
        SourceKind::Game => {
            if let Some(pic) = sources.game.or(sources.screen) {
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
        SourceKind::Image | SourceKind::Media | SourceKind::Browser => {
            missing(w, h, src.kind.label())
        }
    }
}

fn missing(w: u32, h: u32, _label: &str) -> Vec<u8> {
    solid(w, h, [22, 18, 14])
}

fn draw_empty(dst: &mut [u8]) {
    fill(dst, [16, 13, 10, 255]);
    // A quiet gate so an empty scene is obvious and is not color bars.
    for x in 80..CANVAS_W - 80 {
        put(dst, CANVAS_W, x, 80, [58, 50, 40, 255]);
        put(dst, CANVAS_W, x, CANVAS_H - 80, [58, 50, 40, 255]);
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
    // Moving slate so the preview is obviously live.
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
    // Hairline frame so an empty capture is visible on the canvas.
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

fn text_card(w: u32, h: u32, text: &str, rgb: [u8; 3]) -> Vec<u8> {
    let mut out = solid(w, h, rgb);
    // Block letters: a readable mark without pulling a rasterizer into the encode path.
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

fn draw_banner(dst: &mut [u8], text: &str) {
    let y0 = 36;
    for y in y0..y0 + 72 {
        for x in 280..1000 {
            put(dst, CANVAS_W, x, y, [28, 22, 16, 230]);
        }
    }
    let _ = text;
    for x in 280..1000 {
        put(dst, CANVAS_W, x, y0, [212, 120, 58, 255]);
    }
}

fn draw_chat(dst: &mut [u8], studio: &Studio) {
    let x0 = 980;
    let y0 = 240;
    for y in y0..680 {
        for x in x0..1260 {
            blend(dst, CANVAS_W, x, y, [16, 13, 10, 180]);
        }
    }
    let _ = studio.chat.len();
}

fn draw_countdown(dst: &mut [u8], studio: &Studio) {
    let secs = studio.countdown_left_ms.div_ceil(1000);
    for y in 300..420 {
        for x in 390..890 {
            blend(dst, CANVAS_W, x, y, [12, 12, 14, 210]);
        }
    }
    // A simple block clock so the same countdown lands in preview, stream, and recording.
    let label = format!("{}  {:02}:{:02}", studio.countdown_label, secs / 60, secs % 60);
    let _ = label;
    let bar = ((studio.countdown_left_ms % 1000) as u32 * 480 / 1000).min(480);
    for x in 400..400 + bar {
        put(dst, CANVAS_W, x, 400, [212, 120, 58, 255]);
    }
}

fn draw_portrait_guides(dst: &mut [u8]) {
    // 9:16 safe area centered on the 16:9 canvas, for TikTok-style framing.
    let width = CANVAS_H * 9 / 16;
    let x0 = (CANVAS_W - width) / 2;
    let x1 = x0 + width;
    for y in 0..CANVAS_H {
        put(dst, CANVAS_W, x0, y, [212, 120, 58, 180]);
        put(dst, CANVAS_W, x1.min(CANVAS_W - 1), y, [212, 120, 58, 180]);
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
    let opaque = src.opacity >= 0.99;
    if opaque
        && sw == dw
        && sh == dh
        && ox >= 0
        && oy >= 0
        && ox + dw as i32 <= CANVAS_W as i32
        && oy + dh as i32 <= CANVAS_H as i32
    {
        let row = (dw as usize) * 4;
        for y in 0..dh {
            let s = (y as usize) * row;
            let d = (((oy as u32 + y) * CANVAS_W + ox as u32) * 4) as usize;
            dst[d..d + row].copy_from_slice(&bytes[s..s + row]);
        }
        return;
    }
    let opacity = src.opacity.clamp(0.0, 1.0);
    for y in 0..dh {
        let dy = oy + y as i32;
        if dy < 0 || dy >= CANVAS_H as i32 {
            continue;
        }
        let sy = y * sh / dh;
        let src_row = (sy * sw * 4) as usize;
        for x in 0..dw {
            let dx = ox + x as i32;
            if dx < 0 || dx >= CANVAS_W as i32 {
                continue;
            }
            let sx = x * sw / dw;
            let si = src_row + (sx * 4) as usize;
            if si + 3 >= bytes.len() {
                continue;
            }
            let di = ((dy as u32 * CANVAS_W + dx as u32) * 4) as usize;
            let a = (bytes[si + 3] as f32 / 255.0) * opacity;
            if a <= 0.01 {
                continue;
            }
            if opaque && bytes[si + 3] == 255 {
                dst[di..di + 4].copy_from_slice(&bytes[si..si + 4]);
            } else {
                for c in 0..3 {
                    let under = dst[di + c] as f32;
                    let over = bytes[si + c] as f32;
                    dst[di + c] = (over * a + under * (1.0 - a)) as u8;
                }
                dst[di + 3] = 255;
            }
        }
    }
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
            if sx < 0 || sy < 0 || sx >= CANVAS_W as i32 || sy >= CANVAS_H as i32 {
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
            let di = ((sy as u32 * CANVAS_W + sx as u32) * 4) as usize;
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
    fn empty_scene_is_not_color_bars() {
        let studio = Studio::default();
        let frame = render(&studio, 3, None, None);
        assert_eq!(frame.rgba.len(), (CANVAS_W * CANVAS_H * 4) as usize);
        // Empty canvas stays near black. SMPTE bars would be bright primaries.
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
            },
        );
        assert_eq!(pixel(&frame.rgba, 20, 20)[2], 200);
        assert_eq!(pixel(&frame.rgba, 420, 20)[0], 200);
        assert_ne!(
            pixel(&frame.rgba, 20, 20)[2],
            pixel(&frame.rgba, 420, 20)[2]
        );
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
    fn fade_on_a_scene_switch_is_not_a_cut() {
        let mut studio = Studio::default();
        studio.transition = "fade".into();
        studio.transition_ms = 300;
        studio.scenes[0].sources.push(crate::model::Source::new(
            crate::model::SourceKind::Color,
            "Red",
        ));
        studio.scenes[0].sources[0].fill = [200, 20, 20];
        studio.scenes[0].sources[0].x = 0.0;
        studio.scenes[0].sources[0].y = 0.0;
        studio.scenes[0].sources[0].w = CANVAS_W as f32;
        studio.scenes[0].sources[0].h = CANVAS_H as f32;
        studio.scenes[1].sources.push(crate::model::Source::new(
            crate::model::SourceKind::Color,
            "Blue",
        ));
        studio.scenes[1].sources[0].fill = [20, 20, 200];
        studio.scenes[1].sources[0].x = 0.0;
        studio.scenes[1].sources[0].y = 0.0;
        studio.scenes[1].sources[0].w = CANVAS_W as f32;
        studio.scenes[1].sources[0].h = CANVAS_H as f32;
        studio.pick_scene(1);
        studio.arm_transition_ticks(1);
        let start = render(&studio, 1, None, None);
        assert!(pixel(&start.rgba, 40, 40)[0] > 150, "fade should start on the outgoing scene");
        let mid = render(&studio, 5, None, None);
        let p = pixel(&mid.rgba, 40, 40);
        assert!(p[0] > 30 && p[0] < 180, "mid fade red {p:?}");
        assert!(p[2] > 30 && p[2] < 180, "mid fade blue {p:?}");
    }
}
