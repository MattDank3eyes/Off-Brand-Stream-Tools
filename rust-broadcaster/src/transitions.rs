//! Scene transitions shared by preview, stream, and recording.
//! Blends two 1280×720 RGBA pictures. The encode reads the same frames.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::encode::ffmpeg_bin;
use crate::{CANVAS_H, CANVAS_W};

pub const KINDS: &[TransitionKind] = &[
    TransitionKind::Cut,
    TransitionKind::Fade,
    TransitionKind::FadeToColor,
    TransitionKind::SwipeLeft,
    TransitionKind::SwipeRight,
    TransitionKind::SwipeUp,
    TransitionKind::SwipeDown,
    TransitionKind::SlideLeft,
    TransitionKind::SlideRight,
    TransitionKind::SlideUp,
    TransitionKind::SlideDown,
    TransitionKind::WipeLeft,
    TransitionKind::WipeRight,
    TransitionKind::WipeUp,
    TransitionKind::WipeDown,
    TransitionKind::WipeDiagonal,
    TransitionKind::LumaWipe,
    TransitionKind::Zoom,
    TransitionKind::Push,
    TransitionKind::BlurFade,
    TransitionKind::Stinger,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TransitionKind {
    Cut,
    Fade,
    FadeToColor,
    SwipeLeft,
    SwipeRight,
    SwipeUp,
    SwipeDown,
    SlideLeft,
    SlideRight,
    SlideUp,
    SlideDown,
    WipeLeft,
    WipeRight,
    WipeUp,
    WipeDown,
    WipeDiagonal,
    LumaWipe,
    Zoom,
    Push,
    BlurFade,
    Stinger,
}

impl TransitionKind {
    pub fn parse(name: &str) -> Self {
        match name {
            "fade" => Self::Fade,
            "fade-to-color" | "fade_to_color" => Self::FadeToColor,
            "swipe-left" => Self::SwipeLeft,
            "swipe-right" => Self::SwipeRight,
            "swipe-up" => Self::SwipeUp,
            "swipe-down" => Self::SwipeDown,
            "slide-left" => Self::SlideLeft,
            "slide-right" => Self::SlideRight,
            "slide-up" => Self::SlideUp,
            "slide-down" => Self::SlideDown,
            "wipe-left" => Self::WipeLeft,
            "wipe-right" => Self::WipeRight,
            "wipe-up" => Self::WipeUp,
            "wipe-down" => Self::WipeDown,
            "wipe-diagonal" | "wipe" => Self::WipeDiagonal,
            "luma-wipe" | "luma" => Self::LumaWipe,
            "zoom" => Self::Zoom,
            "push" => Self::Push,
            "blur-fade" | "blur" => Self::BlurFade,
            "stinger" => Self::Stinger,
            _ => Self::Cut,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Cut => "cut",
            Self::Fade => "fade",
            Self::FadeToColor => "fade-to-color",
            Self::SwipeLeft => "swipe-left",
            Self::SwipeRight => "swipe-right",
            Self::SwipeUp => "swipe-up",
            Self::SwipeDown => "swipe-down",
            Self::SlideLeft => "slide-left",
            Self::SlideRight => "slide-right",
            Self::SlideUp => "slide-up",
            Self::SlideDown => "slide-down",
            Self::WipeLeft => "wipe-left",
            Self::WipeRight => "wipe-right",
            Self::WipeUp => "wipe-up",
            Self::WipeDown => "wipe-down",
            Self::WipeDiagonal => "wipe-diagonal",
            Self::LumaWipe => "luma-wipe",
            Self::Zoom => "zoom",
            Self::Push => "push",
            Self::BlurFade => "blur-fade",
            Self::Stinger => "stinger",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Cut => "Cut",
            Self::Fade => "Fade",
            Self::FadeToColor => "Fade to Color",
            Self::SwipeLeft => "Swipe Left",
            Self::SwipeRight => "Swipe Right",
            Self::SwipeUp => "Swipe Up",
            Self::SwipeDown => "Swipe Down",
            Self::SlideLeft => "Slide Left",
            Self::SlideRight => "Slide Right",
            Self::SlideUp => "Slide Up",
            Self::SlideDown => "Slide Down",
            Self::WipeLeft => "Wipe Left",
            Self::WipeRight => "Wipe Right",
            Self::WipeUp => "Wipe Up",
            Self::WipeDown => "Wipe Down",
            Self::WipeDiagonal => "Wipe Diagonal",
            Self::LumaWipe => "Luma Wipe",
            Self::Zoom => "Zoom",
            Self::Push => "Push",
            Self::BlurFade => "Blur Fade",
            Self::Stinger => "Stinger",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum LumaKind {
    #[default]
    Linear,
    Radial,
    Clock,
    BarnDoor,
}

impl LumaKind {
    pub fn parse(name: &str) -> Self {
        match name {
            "radial" => Self::Radial,
            "clock" => Self::Clock,
            "barn-door" | "barndoor" => Self::BarnDoor,
            _ => Self::Linear,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Linear => "linear",
            Self::Radial => "radial",
            Self::Clock => "clock",
            Self::BarnDoor => "barn-door",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Linear => "Linear",
            Self::Radial => "Radial",
            Self::Clock => "Clock",
            Self::BarnDoor => "Barn door",
        }
    }
}

#[derive(Clone, Debug)]
pub struct BlendParams {
    pub kind: TransitionKind,
    pub progress: f32,
    pub fade_rgb: [u8; 3],
    pub luma: LumaKind,
    pub softness: f32,
    pub stinger: Option<Vec<u8>>,
    pub stinger_cut: bool,
}

impl Default for BlendParams {
    fn default() -> Self {
        Self {
            kind: TransitionKind::Fade,
            progress: 0.0,
            fade_rgb: [8, 8, 10],
            luma: LumaKind::Linear,
            softness: 0.08,
            stinger: None,
            stinger_cut: false,
        }
    }
}

/// Smooth cubic ease-in-out. 0 and 1 stay put.
pub fn ease_in_out(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    if t < 0.5 {
        4.0 * t * t * t
    } else {
        1.0 - (-2.0 * t + 2.0).powi(3) / 2.0
    }
}

pub fn duration_frames(ms: u32, fps: u32) -> u32 {
    let fps = fps.max(1);
    ((ms as u64 * fps as u64 + 500) / 1000).max(1) as u32
}

pub fn progress_at(frame: u32, total: u32) -> f32 {
    if total == 0 {
        1.0
    } else {
        (frame as f32 / total as f32).clamp(0.0, 1.0)
    }
}

pub fn blend(from: &[u8], to: &[u8], params: &BlendParams) -> Vec<u8> {
    let n = (CANVAS_W * CANVAS_H * 4) as usize;
    let mut out = vec![0u8; n];
    if from.len() < n || to.len() < n {
        out.copy_from_slice(&to[..n.min(to.len())]);
        return out;
    }
    let t = ease_in_out(params.progress);
    match params.kind {
        TransitionKind::Cut => out.copy_from_slice(if params.progress >= 1.0 { to } else { from }),
        TransitionKind::Fade => fade(&mut out, from, to, t),
        TransitionKind::FadeToColor => fade_to_color(&mut out, from, to, t, params.fade_rgb),
        TransitionKind::SwipeLeft => swipe(&mut out, from, to, t, Dir::Left, params.softness, false),
        TransitionKind::SwipeRight => swipe(&mut out, from, to, t, Dir::Right, params.softness, false),
        TransitionKind::SwipeUp => swipe(&mut out, from, to, t, Dir::Up, params.softness, false),
        TransitionKind::SwipeDown => swipe(&mut out, from, to, t, Dir::Down, params.softness, false),
        TransitionKind::SlideLeft => swipe(&mut out, from, to, t, Dir::Left, params.softness, true),
        TransitionKind::SlideRight => swipe(&mut out, from, to, t, Dir::Right, params.softness, true),
        TransitionKind::SlideUp => swipe(&mut out, from, to, t, Dir::Up, params.softness, true),
        TransitionKind::SlideDown => swipe(&mut out, from, to, t, Dir::Down, params.softness, true),
        TransitionKind::WipeLeft => wipe(&mut out, from, to, t, WipeDir::Left, params.softness),
        TransitionKind::WipeRight => wipe(&mut out, from, to, t, WipeDir::Right, params.softness),
        TransitionKind::WipeUp => wipe(&mut out, from, to, t, WipeDir::Up, params.softness),
        TransitionKind::WipeDown => wipe(&mut out, from, to, t, WipeDir::Down, params.softness),
        TransitionKind::WipeDiagonal => wipe(&mut out, from, to, t, WipeDir::Diagonal, params.softness),
        TransitionKind::LumaWipe => luma_wipe(&mut out, from, to, t, params.luma, params.softness),
        TransitionKind::Zoom => zoom(&mut out, from, to, t),
        TransitionKind::Push => swipe(&mut out, from, to, t, Dir::Left, params.softness, true),
        TransitionKind::BlurFade => blur_fade(&mut out, from, to, t),
        TransitionKind::Stinger => stinger(&mut out, from, to, params),
    }
    out
}

#[derive(Clone, Copy)]
enum Dir {
    Left,
    Right,
    Up,
    Down,
}

#[derive(Clone, Copy)]
enum WipeDir {
    Left,
    Right,
    Up,
    Down,
    Diagonal,
}

fn fade(out: &mut [u8], from: &[u8], to: &[u8], t: f32) {
    let inv = 1.0 - t;
    for i in (0..out.len()).step_by(4) {
        for k in 0..4 {
            out[i + k] = (from[i + k] as f32 * inv + to[i + k] as f32 * t).round() as u8;
        }
    }
}

fn fade_to_color(out: &mut [u8], from: &[u8], to: &[u8], t: f32, rgb: [u8; 3]) {
    if t < 0.5 {
        let u = t * 2.0;
        let inv = 1.0 - u;
        for i in (0..out.len()).step_by(4) {
            out[i] = (from[i] as f32 * inv + rgb[0] as f32 * u).round() as u8;
            out[i + 1] = (from[i + 1] as f32 * inv + rgb[1] as f32 * u).round() as u8;
            out[i + 2] = (from[i + 2] as f32 * inv + rgb[2] as f32 * u).round() as u8;
            out[i + 3] = 255;
        }
    } else {
        let u = (t - 0.5) * 2.0;
        let inv = 1.0 - u;
        for i in (0..out.len()).step_by(4) {
            out[i] = (rgb[0] as f32 * inv + to[i] as f32 * u).round() as u8;
            out[i + 1] = (rgb[1] as f32 * inv + to[i + 1] as f32 * u).round() as u8;
            out[i + 2] = (rgb[2] as f32 * inv + to[i + 2] as f32 * u).round() as u8;
            out[i + 3] = 255;
        }
    }
}

fn swipe(out: &mut [u8], from: &[u8], to: &[u8], t: f32, dir: Dir, softness: f32, slide: bool) {
    let w = CANVAS_W as i32;
    let h = CANVAS_H as i32;
    let soft = (softness.clamp(0.01, 0.4) * w as f32).max(8.0);
    let travel = match dir {
        Dir::Left | Dir::Right => w as f32,
        Dir::Up | Dir::Down => h as f32,
    };
    let shift = t * travel;
    for y in 0..h {
        for x in 0..w {
            let xf = x as f32;
            let yf = y as f32;
            // Incoming travels in the named direction. Swipe keeps the outgoing
            // scene still; Slide and Push move both scenes together.
            let (from_x, from_y, to_x, to_y, edge) = match dir {
                Dir::Left => (
                    if slide { xf + shift } else { xf },
                    yf,
                    xf - travel + shift,
                    yf,
                    xf - (w as f32 - shift),
                ),
                Dir::Right => (
                    if slide { xf - shift } else { xf },
                    yf,
                    xf + travel - shift,
                    yf,
                    shift - xf,
                ),
                Dir::Up => (
                    xf,
                    if slide { yf + shift } else { yf },
                    xf,
                    yf - travel + shift,
                    yf - (h as f32 - shift),
                ),
                Dir::Down => (
                    xf,
                    if slide { yf - shift } else { yf },
                    xf,
                    yf + travel - shift,
                    shift - yf,
                ),
            };
            let outgoing = sample(from, from_x, from_y);
            let incoming = sample(to, to_x, to_y);
            let a = smoothstep(-soft, soft, edge);
            write_mix(out, x, y, outgoing, incoming, a);
        }
    }
}

fn wipe(out: &mut [u8], from: &[u8], to: &[u8], t: f32, dir: WipeDir, softness: f32) {
    let w = CANVAS_W as f32;
    let h = CANVAS_H as f32;
    let soft = softness.clamp(0.01, 0.4);
    for y in 0..CANVAS_H {
        for x in 0..CANVAS_W {
            let u = x as f32 / w;
            let v = y as f32 / h;
            let pos = match dir {
                WipeDir::Left => 1.0 - u,
                WipeDir::Right => u,
                WipeDir::Up => 1.0 - v,
                WipeDir::Down => v,
                WipeDir::Diagonal => (u + v) * 0.5,
            };
            let a = smoothstep(t - soft, t + soft, pos);
            let i = ((y * CANVAS_W + x) * 4) as usize;
            mix_px(out, i, from, to, 1.0 - a);
        }
    }
}

fn luma_wipe(out: &mut [u8], from: &[u8], to: &[u8], t: f32, kind: LumaKind, softness: f32) {
    let w = CANVAS_W as f32;
    let h = CANVAS_H as f32;
    let soft = softness.clamp(0.01, 0.4);
    let cx = w * 0.5;
    let cy = h * 0.5;
    let max_r = (cx * cx + cy * cy).sqrt();
    for y in 0..CANVAS_H {
        for x in 0..CANVAS_W {
            let luma = match kind {
                LumaKind::Linear => x as f32 / w,
                LumaKind::Radial => {
                    let dx = x as f32 - cx;
                    let dy = y as f32 - cy;
                    (dx * dx + dy * dy).sqrt() / max_r
                }
                LumaKind::Clock => {
                    let ang = (y as f32 - cy).atan2(x as f32 - cx);
                    (ang + std::f32::consts::PI) / (std::f32::consts::PI * 2.0)
                }
                LumaKind::BarnDoor => ((x as f32 - cx).abs() / cx).clamp(0.0, 1.0),
            };
            let a = smoothstep(t - soft, t + soft, luma);
            let i = ((y * CANVAS_W + x) * 4) as usize;
            mix_px(out, i, from, to, 1.0 - a);
        }
    }
}

fn zoom(out: &mut [u8], from: &[u8], to: &[u8], t: f32) {
    let w = CANVAS_W as f32;
    let h = CANVAS_H as f32;
    let cx = w * 0.5;
    let cy = h * 0.5;
    let from_scale = 1.0 + t * 0.35;
    let to_scale = 1.35 - t * 0.35;
    for y in 0..CANVAS_H {
        for x in 0..CANVAS_W {
            let fx = cx + (x as f32 - cx) / from_scale;
            let fy = cy + (y as f32 - cy) / from_scale;
            let tx = cx + (x as f32 - cx) / to_scale;
            let ty = cy + (y as f32 - cy) / to_scale;
            let outgoing = sample(from, fx, fy);
            let incoming = sample(to, tx, ty);
            write_mix(out, x as i32, y as i32, outgoing, incoming, t);
        }
    }
}

fn blur_fade(out: &mut [u8], from: &[u8], to: &[u8], t: f32) {
    let radius = ((1.0 - (t - 0.5).abs() * 2.0) * 8.0).round() as i32;
    let blurred_from = box_blur(from, radius);
    let blurred_to = box_blur(to, radius);
    fade(out, &blurred_from, &blurred_to, t);
}

fn stinger(out: &mut [u8], from: &[u8], to: &[u8], params: &BlendParams) {
    let base = if params.stinger_cut { to } else { from };
    out.copy_from_slice(base);
    let Some(overlay) = params.stinger.as_ref() else {
        if params.progress >= 0.5 {
            out.copy_from_slice(to);
        }
        return;
    };
    if overlay.len() < out.len() {
        return;
    }
    for i in (0..out.len()).step_by(4) {
        let a = overlay[i + 3] as f32 / 255.0;
        if a <= 0.0 {
            continue;
        }
        let inv = 1.0 - a;
        out[i] = (overlay[i] as f32 * a + out[i] as f32 * inv).round() as u8;
        out[i + 1] = (overlay[i + 1] as f32 * a + out[i + 1] as f32 * inv).round() as u8;
        out[i + 2] = (overlay[i + 2] as f32 * a + out[i + 2] as f32 * inv).round() as u8;
        out[i + 3] = 255;
    }
}

fn box_blur(src: &[u8], radius: i32) -> Vec<u8> {
    if radius <= 0 {
        return src.to_vec();
    }
    let w = CANVAS_W as i32;
    let h = CANVAS_H as i32;
    let mut tmp = vec![0u8; src.len()];
    let mut out = vec![0u8; src.len()];
    for y in 0..h {
        for x in 0..w {
            let mut acc = [0u32; 4];
            let mut n = 0u32;
            for dx in -radius..=radius {
                let sx = (x + dx).clamp(0, w - 1);
                let i = ((y * w + sx) * 4) as usize;
                for k in 0..4 {
                    acc[k] += src[i + k] as u32;
                }
                n += 1;
            }
            let i = ((y * w + x) * 4) as usize;
            for k in 0..4 {
                tmp[i + k] = (acc[k] / n) as u8;
            }
        }
    }
    for y in 0..h {
        for x in 0..w {
            let mut acc = [0u32; 4];
            let mut n = 0u32;
            for dy in -radius..=radius {
                let sy = (y + dy).clamp(0, h - 1);
                let i = ((sy * w + x) * 4) as usize;
                for k in 0..4 {
                    acc[k] += tmp[i + k] as u32;
                }
                n += 1;
            }
            let i = ((y * w + x) * 4) as usize;
            for k in 0..4 {
                out[i + k] = (acc[k] / n) as u8;
            }
        }
    }
    out
}

fn sample(src: &[u8], x: f32, y: f32) -> [u8; 4] {
    if x < 0.0 || y < 0.0 || x >= CANVAS_W as f32 || y >= CANVAS_H as f32 {
        return [0, 0, 0, 255];
    }
    let x0 = x.floor() as u32;
    let y0 = y.floor() as u32;
    let x1 = (x0 + 1).min(CANVAS_W - 1);
    let y1 = (y0 + 1).min(CANVAS_H - 1);
    let tx = x - x0 as f32;
    let ty = y - y0 as f32;
    let p00 = px(src, x0, y0);
    let p10 = px(src, x1, y0);
    let p01 = px(src, x0, y1);
    let p11 = px(src, x1, y1);
    let mut out = [0u8; 4];
    for k in 0..4 {
        let top = p00[k] as f32 * (1.0 - tx) + p10[k] as f32 * tx;
        let bot = p01[k] as f32 * (1.0 - tx) + p11[k] as f32 * tx;
        out[k] = (top * (1.0 - ty) + bot * ty).round() as u8;
    }
    out
}

fn px(src: &[u8], x: u32, y: u32) -> [u8; 4] {
    let i = ((y * CANVAS_W + x) * 4) as usize;
    [src[i], src[i + 1], src[i + 2], src[i + 3]]
}

fn write_mix(out: &mut [u8], x: i32, y: i32, a: [u8; 4], b: [u8; 4], t: f32) {
    if x < 0 || y < 0 || x >= CANVAS_W as i32 || y >= CANVAS_H as i32 {
        return;
    }
    let i = ((y as u32 * CANVAS_W + x as u32) * 4) as usize;
    let inv = 1.0 - t;
    for k in 0..4 {
        out[i + k] = (a[k] as f32 * inv + b[k] as f32 * t).round() as u8;
    }
}

fn mix_px(out: &mut [u8], i: usize, from: &[u8], to: &[u8], to_amount: f32) {
    let t = to_amount.clamp(0.0, 1.0);
    let inv = 1.0 - t;
    for k in 0..4 {
        out[i + k] = (from[i + k] as f32 * inv + to[i + k] as f32 * t).round() as u8;
    }
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0).max(0.0001)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Decode a short WebM (alpha if present) into canvas-sized RGBA frames.
pub fn decode_stinger(path: &Path) -> Result<Vec<Vec<u8>>, String> {
    if !path.is_file() {
        return Err("Stinger file is missing.".into());
    }
    let mut child = Command::new(ffmpeg_bin())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            path.to_str().unwrap_or(""),
            "-vf",
            &format!("scale={CANVAS_W}:{CANVAS_H}:force_original_aspect_ratio=decrease,pad={CANVAS_W}:{CANVAS_H}:(ow-iw)/2:(oh-ih)/2,format=rgba"),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Stinger decode failed: {e}"))?;
    let mut stdout = child.stdout.take().ok_or_else(|| "Stinger stdout missing.".to_string())?;
    let frame_len = (CANVAS_W * CANVAS_H * 4) as usize;
    let mut frames = Vec::new();
    let mut buf = vec![0u8; frame_len];
    while stdout.read_exact(&mut buf).is_ok() {
        frames.push(buf.clone());
        if frames.len() > 180 {
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    if frames.is_empty() {
        Err("Stinger file produced no frames. Use a short WebM with alpha.".into())
    } else {
        Ok(frames)
    }
}

pub fn solid_frame(rgb: [u8; 3]) -> Vec<u8> {
    let mut out = vec![0u8; (CANVAS_W * CANVAS_H * 4) as usize];
    for px in out.chunks_exact_mut(4) {
        px[0] = rgb[0];
        px[1] = rgb[1];
        px[2] = rgb[2];
        px[3] = 255;
    }
    out
}

pub fn pixel(rgba: &[u8], x: u32, y: u32) -> [u8; 4] {
    let i = ((y * CANVAS_W + x) * 4) as usize;
    [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (Vec<u8>, Vec<u8>) {
        (solid_frame([200, 20, 20]), solid_frame([20, 20, 200]))
    }

    #[test]
    fn fade_midway_is_neither_scene() {
        let (from, to) = pair();
        let mid = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::Fade,
                progress: 0.5,
                ..BlendParams::default()
            },
        );
        let p = pixel(&mid, 40, 40);
        assert!(p[0] > 40 && p[0] < 180, "red channel {p:?}");
        assert!(p[2] > 40 && p[2] < 180, "blue channel {p:?}");
        assert_ne!(p[0], 200);
        assert_ne!(p[2], 200);
    }

    #[test]
    fn fade_to_color_hits_the_chosen_color_in_the_middle() {
        let (from, to) = pair();
        let mid = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::FadeToColor,
                progress: 0.5,
                fade_rgb: [12, 180, 40],
                ..BlendParams::default()
            },
        );
        let p = pixel(&mid, 10, 10);
        assert!(p[1] > 150, "expected fade color, got {p:?}");
    }

    #[test]
    fn swipe_left_midway_shows_both_scenes() {
        let (from, to) = pair();
        let mid = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::SwipeLeft,
                progress: 0.5,
                softness: 0.04,
                ..BlendParams::default()
            },
        );
        let left = pixel(&mid, 80, 360);
        let right = pixel(&mid, 1200, 360);
        assert!(left[0] > 150, "outgoing scene should remain on the left, got {left:?}");
        assert!(right[2] > 150, "incoming scene should enter from the right, got {right:?}");
    }

    #[test]
    fn wipe_diagonal_midway_splits_the_canvas() {
        let (from, to) = pair();
        let mid = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::WipeDiagonal,
                progress: 0.5,
                softness: 0.02,
                ..BlendParams::default()
            },
        );
        let top_left = pixel(&mid, 40, 40);
        let bot_right = pixel(&mid, 1200, 680);
        assert_ne!(top_left[0] > 150, bot_right[0] > 150);
    }

    #[test]
    fn luma_radial_midway_is_not_a_cut() {
        let (from, to) = pair();
        let mid = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::LumaWipe,
                progress: 0.5,
                luma: LumaKind::Radial,
                softness: 0.05,
                ..BlendParams::default()
            },
        );
        let center = pixel(&mid, CANVAS_W / 2, CANVAS_H / 2);
        let corner = pixel(&mid, 8, 8);
        assert_ne!(center, corner);
    }

    #[test]
    fn zoom_and_blur_midway_differ_from_both_sources() {
        let (from, to) = pair();
        for kind in [TransitionKind::Zoom, TransitionKind::BlurFade, TransitionKind::Push] {
            let mid = blend(
                &from,
                &to,
                &BlendParams {
                    kind,
                    progress: 0.5,
                    ..BlendParams::default()
                },
            );
            let p = if kind == TransitionKind::Push {
                pixel(&mid, 1200, 100)
            } else {
                pixel(&mid, 100, 100)
            };
            assert_ne!(p, [200, 20, 20, 255], "{kind:?} stayed on the outgoing scene");
            if kind != TransitionKind::Push {
                assert_ne!(p, [20, 20, 200, 255], "{kind:?} jumped to the incoming scene");
            }
        }
    }

    #[test]
    fn stinger_cuts_at_the_configured_point_and_keeps_alpha() {
        let (from, to) = pair();
        let mut overlay = vec![0u8; from.len()];
        for (i, px) in overlay.chunks_exact_mut(4).enumerate() {
            if i < 1000 {
                px.copy_from_slice(&[240, 240, 40, 255]);
            }
        }
        let before = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::Stinger,
                progress: 0.2,
                stinger: Some(overlay.clone()),
                stinger_cut: false,
                ..BlendParams::default()
            },
        );
        assert_eq!(pixel(&before, 0, 0), [240, 240, 40, 255]);
        assert_eq!(pixel(&before, 400, 400), [200, 20, 20, 255]);
        let after = blend(
            &from,
            &to,
            &BlendParams {
                kind: TransitionKind::Stinger,
                progress: 0.8,
                stinger: Some(overlay),
                stinger_cut: true,
                ..BlendParams::default()
            },
        );
        assert_eq!(pixel(&after, 400, 400), [20, 20, 200, 255]);
    }

    #[test]
    fn midway_frames_are_written_for_several_transitions() {
        let (from, to) = pair();
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/transitions");
        let _ = std::fs::create_dir_all(&dir);
        for kind in [
            TransitionKind::Fade,
            TransitionKind::SwipeLeft,
            TransitionKind::WipeDiagonal,
            TransitionKind::LumaWipe,
            TransitionKind::BlurFade,
        ] {
            let mid = blend(
                &from,
                &to,
                &BlendParams {
                    kind,
                    progress: 0.5,
                    ..BlendParams::default()
                },
            );
            let path = dir.join(format!("{}-mid.png", kind.id()));
            image::save_buffer(&path, &mid, CANVAS_W, CANVAS_H, image::ColorType::Rgba8).unwrap();
            assert!(path.is_file());
        }
    }

    #[test]
    fn easing_is_slow_at_the_ends() {
        assert!(ease_in_out(0.25) < 0.25);
        assert!(ease_in_out(0.75) > 0.75);
        assert_eq!(ease_in_out(0.0), 0.0);
        assert_eq!(ease_in_out(1.0), 1.0);
    }

    #[test]
    fn duration_is_frame_accurate_at_30_and_60() {
        assert_eq!(duration_frames(300, 30), 9);
        assert_eq!(duration_frames(300, 60), 18);
        assert_eq!(duration_frames(0, 30), 1);
    }
}
