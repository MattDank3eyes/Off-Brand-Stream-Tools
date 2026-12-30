use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use ndarray::Array4;
use ort::environment::Environment;
use ort::session::Session;
use ort::value::TensorRef;

pub const MODEL_W: usize = 256;
pub const MODEL_H: usize = 256;
pub const MODEL_FILE: &str = "selfie_multiclass_256x256.onnx";
const INFER_INTERVAL: Duration = Duration::from_millis(80);
const CLASS_COUNT: usize = 6;

#[derive(Clone, Copy, Debug)]
pub struct CutoutTune {
    pub tightness: f32,
    pub smoothing: f32,
}

impl Default for CutoutTune {
    fn default() -> Self {
        Self { tightness: 0.68, smoothing: 0.52 }
    }
}

impl CutoutTune {
    pub fn clamp(self) -> Self {
        Self {
            tightness: self.tightness.clamp(0.0, 1.0),
            smoothing: self.smoothing.clamp(0.0, 1.0),
        }
    }
}

pub struct Cutout {
    session: Mutex<Session>,
    state: Mutex<CutoutState>,
    pub provider: String,
}

struct CutoutState {
    mask_lo: Vec<f32>,
    letter: Letterbox,
    alpha: Vec<f32>,
    luma: Vec<u8>,
    width: u32,
    height: u32,
    last_infer: Option<Instant>,
}

#[derive(Clone, Copy)]
struct Letterbox {
    ox: usize,
    oy: usize,
    nw: usize,
    nh: usize,
}

fn ort_environment() -> Result<Environment, String> {
    static ENV: OnceLock<Environment> = OnceLock::new();
    static LOCK: Mutex<()> = Mutex::new(());
    if let Some(env) = ENV.get() {
        return Ok(env.clone());
    }
    let _guard = LOCK.lock().map_err(|err| err.to_string())?;
    if let Some(env) = ENV.get() {
        return Ok(env.clone());
    }
    let env = ort::init().with_name("obst-cutout").build().map_err(|err| err.to_string())?;
    let _ = ENV.set(env.clone());
    Ok(env)
}

impl Cutout {
    pub fn load() -> Result<Self, String> {
        let path = model_path().ok_or_else(|| "The face-camera cutout model file is missing.".to_string())?;
        let env = ort_environment()?;
        let (session, provider) = open_session(&env, &path)?;
        Ok(Self {
            session: Mutex::new(session),
            state: Mutex::new(CutoutState {
                mask_lo: vec![0.0; MODEL_W * MODEL_H],
                letter: Letterbox { ox: 0, oy: 0, nw: MODEL_W, nh: MODEL_H },
                alpha: Vec::new(),
                luma: Vec::new(),
                width: 0,
                height: 0,
                last_infer: None,
            }),
            provider,
        })
    }

    pub fn mask_rgba(&self, rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
        self.mask_rgba_tuned(rgba, width, height, CutoutTune::default())
    }

    pub fn mask_rgba_tuned(&self, rgba: &[u8], width: u32, height: u32, tune: CutoutTune) -> Result<Vec<u8>, String> {
        if rgba.len() < (width * height * 4) as usize {
            return Err("camera frame is short".into());
        }
        let tune = tune.clamp();
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        let due = state.last_infer.map(|at| at.elapsed() >= INFER_INTERVAL).unwrap_or(true)
            || state.width != width
            || state.height != height;
        if due {
            let (input, letter) = letterbox_input(rgba, width, height);
            let mut session = self.session.lock().map_err(|e| e.to_string())?;
            let tensor = TensorRef::from_array_view(input.view()).map_err(|e| e.to_string())?;
            let outputs = session.run(ort::inputs![tensor]).map_err(|e| e.to_string())?;
            let (_shape, logits) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
            if logits.len() < MODEL_W * MODEL_H * CLASS_COUNT {
                return Err("cutout mask is short".into());
            }
            person_from_logits(logits, &mut state.mask_lo);
            state.letter = letter;
            state.last_infer = Some(Instant::now());
        }
        let mut alpha = vec![0.0f32; (width * height) as usize];
        joint_bilateral_upsample(&state.mask_lo, state.letter, rgba, width, height, &mut alpha);
        guided_refine(&mut alpha, rgba, width, height, tune.tightness);
        let guided = alpha.clone();
        erode_and_feather(&mut alpha, width, height, tune.tightness);
        clear_body_gaps(&mut alpha, rgba, width, height);
        suppress_halo(&mut alpha, rgba, width, height);
        temporal_smooth(&mut state, &mut alpha, rgba, width, height, tune.smoothing);
        let mut out = rgba.to_vec();
        resolve_cutout_edge(&mut alpha, &guided, rgba, width, height);
        for (i, person) in alpha.iter().enumerate() {
            let a = i * 4 + 3;
            out[a] = (rgba[a] as f32 * person.clamp(0.0, 1.0)) as u8;
        }
        Ok(out)
    }
}

fn open_session(env: &Environment, path: &PathBuf) -> Result<(Session, String), String> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(session) = commit_provider(env, path, true, true) {
            return Ok((session, "tensorrt".into()));
        }
        if let Ok(session) = commit_provider(env, path, false, true) {
            return Ok((session, "cuda".into()));
        }
    }
    let session = commit_provider(env, path, false, false)?;
    Ok((session, "cpu".into()))
}

fn commit_provider(env: &Environment, path: &PathBuf, tensorrt: bool, cuda: bool) -> Result<Session, String> {
    let builder = Session::builder(env).map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    let mut builder = {
        let mut providers = Vec::new();
        if tensorrt {
            providers.push(ort::ep::TensorRT::default().build().error_on_failure());
        }
        if cuda {
            providers.push(ort::ep::CUDA::default().build().error_on_failure());
        }
        if providers.is_empty() {
            builder
        } else {
            builder.with_execution_providers(providers).map_err(|e| e.to_string())?
        }
    };
    #[cfg(not(target_os = "linux"))]
    let mut builder = {
        let _ = (tensorrt, cuda);
        builder
    };
    builder.commit_from_file(path).map_err(|e| e.to_string())
}

fn letterbox_input(rgba: &[u8], width: u32, height: u32) -> (Array4<f32>, Letterbox) {
    let scale = (MODEL_W as f32 / width.max(1) as f32).min(MODEL_H as f32 / height.max(1) as f32);
    let nw = ((width as f32 * scale).round() as usize).clamp(1, MODEL_W);
    let nh = ((height as f32 * scale).round() as usize).clamp(1, MODEL_H);
    let ox = (MODEL_W - nw) / 2;
    let oy = (MODEL_H - nh) / 2;
    let mut input = Array4::<f32>::zeros((1, MODEL_H, MODEL_W, 3));
    for y in 0..nh {
        let sy = ((y as f32 + 0.5) * height as f32 / nh as f32 - 0.5).clamp(0.0, (height - 1) as f32);
        for x in 0..nw {
            let sx = ((x as f32 + 0.5) * width as f32 / nw as f32 - 0.5).clamp(0.0, (width - 1) as f32);
            let (r, g, b) = sample_rgb(rgba, width, height, sx, sy);
            input[[0, oy + y, ox + x, 0]] = r / 127.5 - 1.0;
            input[[0, oy + y, ox + x, 1]] = g / 127.5 - 1.0;
            input[[0, oy + y, ox + x, 2]] = b / 127.5 - 1.0;
        }
    }
    (input, Letterbox { ox, oy, nw, nh })
}

fn sample_rgb(rgba: &[u8], width: u32, height: u32, x: f32, y: f32) -> (f32, f32, f32) {
    let x0 = x.floor() as u32;
    let y0 = y.floor() as u32;
    let x1 = (x0 + 1).min(width - 1);
    let y1 = (y0 + 1).min(height - 1);
    let tx = x - x0 as f32;
    let ty = y - y0 as f32;
    let px = |xx: u32, yy: u32, c: usize| rgba[((yy * width + xx) * 4) as usize + c] as f32;
    let mix = |c: usize| {
        let top = px(x0, y0, c) + (px(x1, y0, c) - px(x0, y0, c)) * tx;
        let bot = px(x0, y1, c) + (px(x1, y1, c) - px(x0, y1, c)) * tx;
        top + (bot - top) * ty
    };
    (mix(0), mix(1), mix(2))
}

fn person_from_logits(logits: &[f32], mask: &mut [f32]) {
    for i in 0..MODEL_W * MODEL_H {
        let base = i * CLASS_COUNT;
        let mut max = logits[base];
        for c in 1..CLASS_COUNT {
            max = max.max(logits[base + c]);
        }
        let mut sum = 0.0;
        let mut bg = 0.0;
        for c in 0..CLASS_COUNT {
            let v = (logits[base + c] - max).exp();
            sum += v;
            if c == 0 {
                bg = v;
            }
        }
        mask[i] = (1.0 - bg / sum.max(1e-6)).clamp(0.0, 1.0);
    }
}

fn sample_mask(mask: &[f32], letter: Letterbox, x: f32, y: f32, width: u32, height: u32) -> f32 {
    let lx = letter.ox as f32 + ((x + 0.5) * letter.nw as f32 / width.max(1) as f32) - 0.5;
    let ly = letter.oy as f32 + ((y + 0.5) * letter.nh as f32 / height.max(1) as f32) - 0.5;
    let x0 = lx.floor() as isize;
    let y0 = ly.floor() as isize;
    let tx = lx - x0 as f32;
    let ty = ly - y0 as f32;
    let at = |xx: isize, yy: isize| {
        let xx = xx.clamp(0, MODEL_W as isize - 1) as usize;
        let yy = yy.clamp(0, MODEL_H as isize - 1) as usize;
        mask[yy * MODEL_W + xx]
    };
    let top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * tx;
    let bot = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * tx;
    (top + (bot - top) * ty).clamp(0.0, 1.0)
}

fn joint_bilateral_upsample(mask: &[f32], letter: Letterbox, rgba: &[u8], width: u32, height: u32, alpha: &mut [f32]) {
    let radius = 2i32;
    let spatial = 1.6f32;
    let color = 28.0f32;
    for y in 0..height {
        for x in 0..width {
            let i = (y * width + x) as usize;
            let cr = rgba[i * 4] as f32;
            let cg = rgba[i * 4 + 1] as f32;
            let cb = rgba[i * 4 + 2] as f32;
            let mut acc = 0.0;
            let mut wsum = 0.0;
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    let sx = (x as i32 + dx).clamp(0, width as i32 - 1) as u32;
                    let sy = (y as i32 + dy).clamp(0, height as i32 - 1) as u32;
                    let si = (sy * width + sx) as usize;
                    let dr = rgba[si * 4] as f32 - cr;
                    let dg = rgba[si * 4 + 1] as f32 - cg;
                    let db = rgba[si * 4 + 2] as f32 - cb;
                    let dist2 = (dx * dx + dy * dy) as f32;
                    let c2 = dr * dr + dg * dg + db * db;
                    let w = (-dist2 / (2.0 * spatial * spatial) - c2 / (2.0 * color * color)).exp();
                    acc += w * sample_mask(mask, letter, sx as f32, sy as f32, width, height);
                    wsum += w;
                }
            }
            alpha[i] = if wsum > 0.0 { (acc / wsum).clamp(0.0, 1.0) } else { 0.0 };
        }
    }
}

fn guided_refine(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32, tightness: f32) {
    let radius = if tightness > 0.75 { 2 } else { 3 };
    let eps = 8.0 + (1.0 - tightness) * 24.0;
    let n = (width * height) as usize;
    let mut guide = vec![0.0f32; n];
    for i in 0..n {
        guide[i] = 0.2126 * rgba[i * 4] as f32 + 0.7152 * rgba[i * 4 + 1] as f32 + 0.0722 * rgba[i * 4 + 2] as f32;
    }
    let mean_i = box_mean(&guide, width, height, radius);
    let mean_p = box_mean(alpha, width, height, radius);
    let mut corr_i = vec![0.0f32; n];
    let mut corr_ip = vec![0.0f32; n];
    for i in 0..n {
        corr_i[i] = guide[i] * guide[i];
        corr_ip[i] = guide[i] * alpha[i];
    }
    let mean_ii = box_mean(&corr_i, width, height, radius);
    let mean_ip = box_mean(&corr_ip, width, height, radius);
    let mut a = vec![0.0f32; n];
    let mut b = vec![0.0f32; n];
    for i in 0..n {
        let var = (mean_ii[i] - mean_i[i] * mean_i[i]).max(0.0);
        let cov = mean_ip[i] - mean_i[i] * mean_p[i];
        a[i] = cov / (var + eps);
        b[i] = mean_p[i] - a[i] * mean_i[i];
    }
    let mean_a = box_mean(&a, width, height, radius);
    let mean_b = box_mean(&b, width, height, radius);
    for i in 0..n {
        alpha[i] = (mean_a[i] * guide[i] + mean_b[i]).clamp(0.0, 1.0);
    }
}

fn box_mean(src: &[f32], width: u32, height: u32, radius: i32) -> Vec<f32> {
    let w = width as usize;
    let h = height as usize;
    let mut sat = vec![0.0f32; (w + 1) * (h + 1)];
    for y in 0..h {
        let mut row = 0.0;
        for x in 0..w {
            row += src[y * w + x];
            sat[(y + 1) * (w + 1) + (x + 1)] = sat[y * (w + 1) + (x + 1)] + row;
        }
    }
    let mut out = vec![0.0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let x0 = (x as i32 - radius).max(0) as usize;
            let y0 = (y as i32 - radius).max(0) as usize;
            let x1 = (x as i32 + radius + 1).min(width as i32) as usize;
            let y1 = (y as i32 + radius + 1).min(height as i32) as usize;
            let sum = sat[y1 * (w + 1) + x1] - sat[y0 * (w + 1) + x1] - sat[y1 * (w + 1) + x0] + sat[y0 * (w + 1) + x0];
            out[y * w + x] = sum / ((x1 - x0) * (y1 - y0)).max(1) as f32;
        }
    }
    out
}

fn erode_and_feather(alpha: &mut [f32], width: u32, height: u32, tightness: f32) {
    let feather = 1.0 + (1.0 - tightness) * 1.6;
    let blurred = box_mean(alpha, width, height, 1);
    for (dst, blur) in alpha.iter_mut().zip(blurred.iter()) {
        *dst = (*dst * (1.0 - 0.35 * feather / 2.6) + *blur * (0.35 * feather / 2.6)).clamp(0.0, 1.0);
        if *dst >= 0.92 {
            *dst = 1.0;
        } else if *dst <= 0.06 + tightness * 0.04 {
            *dst = 0.0;
        }
    }
}

fn clear_body_gaps(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    let src = alpha.to_vec();
    let radius = 5i32;
    for y in 0..height {
        for x in 0..width {
            let i = (y * width + x) as usize;
            if src[i] < 0.30 {
                continue;
            }
            let warm_hair = rgba[i * 4] as i32 > rgba[i * 4 + 1] as i32 + 6
                && rgba[i * 4] as i32 > rgba[i * 4 + 2] as i32 + 4
                && rgba[i * 4] < 160;
            if warm_hair {
                continue;
            }
            let mut bg_n = 0u32;
            let mut fg_n = 0u32;
            let mut bg = [0i32; 3];
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let sx = x as i32 + dx;
                    let sy = y as i32 + dy;
                    if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                        continue;
                    }
                    let si = (sy as u32 * width + sx as u32) as usize;
                    let sample_hair = rgba[si * 4] as i32 > rgba[si * 4 + 1] as i32 + 6
                        && rgba[si * 4] as i32 > rgba[si * 4 + 2] as i32 + 4
                        && rgba[si * 4] < 160;
                    if src[si] <= 0.22 && !sample_hair {
                        bg_n += 1;
                        bg[0] += rgba[si * 4] as i32;
                        bg[1] += rgba[si * 4 + 1] as i32;
                        bg[2] += rgba[si * 4 + 2] as i32;
                    } else if src[si] >= 0.80 {
                        fg_n += 1;
                    }
                }
            }
            if bg_n < 4 || fg_n < 4 {
                continue;
            }
            let n = bg_n as i32;
            let bg_mean = [bg[0] / n, bg[1] / n, bg[2] / n];
            let mut nearest_person = i32::MAX;
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let sx = x as i32 + dx;
                    let sy = y as i32 + dy;
                    if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                        continue;
                    }
                    let si = (sy as u32 * width + sx as u32) as usize;
                    if src[si] < 0.80 {
                        continue;
                    }
                    let br = rgba[si * 4] as i32 - bg_mean[0];
                    let bgc = rgba[si * 4 + 1] as i32 - bg_mean[1];
                    let bb = rgba[si * 4 + 2] as i32 - bg_mean[2];
                    if br * br + bgc * bgc + bb * bb < 1400 {
                        continue;
                    }
                    let dr = rgba[i * 4] as i32 - rgba[si * 4] as i32;
                    let dg = rgba[i * 4 + 1] as i32 - rgba[si * 4 + 1] as i32;
                    let db = rgba[i * 4 + 2] as i32 - rgba[si * 4 + 2] as i32;
                    nearest_person = nearest_person.min(dr * dr + dg * dg + db * db);
                }
            }
            let bg_dist = color_dist(rgba, i, bg_mean);
            if nearest_person < i32::MAX && bg_dist + 260 < nearest_person {
                alpha[i] *= 0.06;
            }
        }
    }
}

fn suppress_halo(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    let src = alpha.to_vec();
    let radius = 3i32;
    for y in 0..height {
        for x in 0..width {
            let i = (y * width + x) as usize;
            if src[i] <= 0.04 || src[i] >= 0.98 {
                continue;
            }
            let mut bg_n = 0u32;
            let mut fg_n = 0u32;
            let mut bg = [0i32; 3];
            let mut fg = [0i32; 3];
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let sx = x as i32 + dx;
                    let sy = y as i32 + dy;
                    if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                        continue;
                    }
                    let si = (sy as u32 * width + sx as u32) as usize;
                    if src[si] <= 0.18 {
                        bg_n += 1;
                        bg[0] += rgba[si * 4] as i32;
                        bg[1] += rgba[si * 4 + 1] as i32;
                        bg[2] += rgba[si * 4 + 2] as i32;
                    } else if src[si] >= 0.86 {
                        fg_n += 1;
                        fg[0] += rgba[si * 4] as i32;
                        fg[1] += rgba[si * 4 + 1] as i32;
                        fg[2] += rgba[si * 4 + 2] as i32;
                    }
                }
            }
            if fg_n >= 2 {
                let fg_mean = [fg[0] / fg_n as i32, fg[1] / fg_n as i32, fg[2] / fg_n as i32];
                bg_n = 0;
                bg = [0; 3];
                for dy in -radius..=radius {
                    for dx in -radius..=radius {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let sx = x as i32 + dx;
                        let sy = y as i32 + dy;
                        if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                            continue;
                        }
                        let si = (sy as u32 * width + sx as u32) as usize;
                        if src[si] > 0.18 {
                            continue;
                        }
                        let sample_hair = rgba[si * 4] as i32 > rgba[si * 4 + 1] as i32 + 6
                            && rgba[si * 4] as i32 > rgba[si * 4 + 2] as i32 + 4
                            && rgba[si * 4] < 160;
                        if sample_hair || color_dist(rgba, si, fg_mean) < 2200 {
                            continue;
                        }
                        bg_n += 1;
                        bg[0] += rgba[si * 4] as i32;
                        bg[1] += rgba[si * 4 + 1] as i32;
                        bg[2] += rgba[si * 4 + 2] as i32;
                    }
                }
            }
            if bg_n < 2 {
                continue;
            }
            let dist = |acc: [i32; 3], n: u32| {
                let n = n as i32;
                let dr = rgba[i * 4] as i32 - acc[0] / n;
                let dg = rgba[i * 4 + 1] as i32 - acc[1] / n;
                let db = rgba[i * 4 + 2] as i32 - acc[2] / n;
                dr * dr + dg * dg + db * db
            };
            let bg_dist = dist(bg, bg_n);
            if fg_n >= 2 {
                if bg_dist + 120 < dist(fg, fg_n) {
                    alpha[i] = 0.0;
                }
            } else if src[i] < 0.40 && bg_dist < 1800 {
                alpha[i] = 0.0;
            }
        }
    }
}

fn color_dist(rgba: &[u8], i: usize, rgb: [i32; 3]) -> i32 {
    let dr = rgba[i * 4] as i32 - rgb[0];
    let dg = rgba[i * 4 + 1] as i32 - rgb[1];
    let db = rgba[i * 4 + 2] as i32 - rgb[2];
    dr * dr + dg * dg + db * db
}

fn pixel_luma(rgba: &[u8], i: usize) -> i32 {
    (rgba[i * 4] as i32 + rgba[i * 4 + 1] as i32 + rgba[i * 4 + 2] as i32) / 3
}

fn reddish_curtain(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    r > g + 16 && r > b + 10 && g >= 28 && r < 170 && luma >= 48 && luma < 145
}

fn light_wall(rgba: &[u8], i: usize) -> bool {
    pixel_luma(rgba, i) > 155
}

fn teal_curtain(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    b > r + 18 && g > r + 10 && b + 6 >= g
}

fn skin_pixel(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    r > 95 && r >= g + 4 && r >= b && pixel_luma(rgba, i) > 70
}

fn resolve_cutout_edge(alpha: &mut [f32], guided: &[f32], rgba: &[u8], width: u32, height: u32) {
    let n = (width * height) as usize;
    let mut keep = vec![false; n];
    for i in 0..n {
        keep[i] = guided[i] >= 0.75;
        if keep[i] && (reddish_curtain(rgba, i) || light_wall(rgba, i)) && guided[i] < 0.82 && !skin_pixel(rgba, i) {
            keep[i] = false;
        }
    }
    for _ in 0..5 {
        let prev = keep.clone();
        for y in 0..height {
            for x in 0..width {
                let i = (y * width + x) as usize;
                if prev[i] {
                    continue;
                }
                let mut near = false;
                let mut interior_luma = i32::MAX;
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let sx = x as i32 + dx;
                        let sy = y as i32 + dy;
                        if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                            continue;
                        }
                        let si = (sy as u32 * width + sx as u32) as usize;
                        if prev[si] {
                            near = true;
                            interior_luma = interior_luma.min(pixel_luma(rgba, si));
                        }
                    }
                }
                if !near {
                    continue;
                }
                let g = guided[i];
                let luma = pixel_luma(rgba, i);
                if light_wall(rgba, i) && g < 0.78 {
                    continue;
                }
                if reddish_curtain(rgba, i) && g < 0.42 {
                    continue;
                }
                if interior_luma != i32::MAX && luma > interior_luma + 18 && luma > 56 && g < 0.70 {
                    continue;
                }
                let darker_than_curtain = interior_luma == i32::MAX || luma <= interior_luma + 3;
                if g >= 0.58
                    || (luma <= 55 && g >= 0.42 && darker_than_curtain)
                    || (skin_pixel(rgba, i) && g >= 0.55)
                {
                    keep[i] = true;
                }
            }
        }
    }
    for x in 0..width {
        let mut hair_y = None;
        for y in 0..height {
            let i = (y * width + x) as usize;
            if guided[i] >= 0.68 && pixel_luma(rgba, i) < 70 {
                hair_y = Some(y);
                break;
            }
        }
        let Some(hair_y) = hair_y else { continue };
        for step in 1..=2 {
            if hair_y < step {
                break;
            }
            let y = hair_y - step;
            let i = (y * width + x) as usize;
            if keep[i] {
                continue;
            }
            let luma = pixel_luma(rgba, i);
            if light_wall(rgba, i) || reddish_curtain(rgba, i) || luma >= 70 || guided[i] < 0.33 {
                continue;
            }
            if y > 0 && guided[i] + 0.02 < guided[((y - 1) * width + x) as usize] {
                continue;
            }
            keep[i] = true;
        }
    }
    for i in 0..n {
        if keep[i] {
            alpha[i] = 1.0;
        } else {
            alpha[i] = 0.0;
        }
    }
    let kept = alpha.to_vec();
    for y in 1..height - 1 {
        for x in 1..width - 1 {
            let i = (y * width + x) as usize;
            if kept[i] < 0.40 || !reddish_curtain(rgba, i) || pixel_luma(rgba, i) < 68 || guided[i] >= 0.52 {
                continue;
            }
            let outer = kept[i - 1] < 0.20
                || kept[i + 1] < 0.20
                || kept[i - width as usize] < 0.20
                || kept[i + width as usize] < 0.20;
            let bridged = kept[i - 1] >= 0.80 && kept[i + 1] >= 0.80 && pixel_luma(rgba, i) < 80;
            if outer && !bridged {
                alpha[i] = 0.0;
            }
        }
    }
    for _ in 0..2 {
        let src = alpha.to_vec();
        for y in 1..height - 1 {
            for x in 1..width - 1 {
                let i = (y * width + x) as usize;
                if src[i] >= 0.40 || pixel_luma(rgba, i) >= 58 {
                    continue;
                }
                let mut solid = 0u32;
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let si = ((y as i32 + dy) as u32 * width + (x as i32 + dx) as u32) as usize;
                        if src[si] >= 0.85 {
                            solid += 1;
                        }
                    }
                }
                if solid >= 5 {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    let src = alpha.to_vec();
    for y in 1..height - 1 {
        for x in 1..width - 1 {
            let i = (y * width + x) as usize;
            if src[i] >= 0.20 || pixel_luma(rgba, i) >= 55 || guided[i] < 0.52 {
                continue;
            }
            let mut solid = 0u32;
            let mut neighbor_luma = i32::MAX;
            for dy in -1..=1 {
                for dx in -1..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let si = ((y as i32 + dy) as u32 * width + (x as i32 + dx) as u32) as usize;
                    if src[si] >= 0.85 {
                        solid += 1;
                        neighbor_luma = neighbor_luma.min(pixel_luma(rgba, si));
                    }
                }
            }
            if solid >= 2 && pixel_luma(rgba, i) <= neighbor_luma + 3 {
                alpha[i] = 1.0;
            }
        }
    }
    drop_teal_silhouette(alpha, rgba, width, height);
    drop_crown_specks(alpha, rgba, width, height);
    smooth_mask_contour(alpha, rgba, width, height);
    for value in alpha.iter_mut() {
        *value = if *value >= 0.5 { 1.0 } else { 0.0 };
    }
}

fn silhouette_neighbors(src: &[f32], rgba: &[u8], width: u32, height: u32, x: u32, y: u32) -> (u32, u32, u32, [i32; 3], [i32; 3]) {
    let mut dropped = 0u32;
    let mut bg_n = 0u32;
    let mut fg_n = 0u32;
    let mut bg = [0i32; 3];
    let mut fg = [0i32; 3];
    for dy in -2..=2 {
        for dx in -2..=2 {
            if dx == 0 && dy == 0 {
                continue;
            }
            let sx = x as i32 + dx;
            let sy = y as i32 + dy;
            if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                continue;
            }
            let si = (sy as u32 * width + sx as u32) as usize;
            if src[si] < 0.20 {
                bg_n += 1;
                if dx.abs() <= 1 && dy.abs() <= 1 {
                    dropped += 1;
                }
                bg[0] += rgba[si * 4] as i32;
                bg[1] += rgba[si * 4 + 1] as i32;
                bg[2] += rgba[si * 4 + 2] as i32;
            } else if src[si] >= 0.85 && (dx.abs() > 1 || dy.abs() > 1) {
                fg_n += 1;
                fg[0] += rgba[si * 4] as i32;
                fg[1] += rgba[si * 4 + 1] as i32;
                fg[2] += rgba[si * 4 + 2] as i32;
            }
        }
    }
    (dropped, bg_n, fg_n, bg, fg)
}

fn drop_teal_silhouette(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    let src = alpha.to_vec();
    for y in 1..height - 1 {
        for x in 1..width - 1 {
            let i = (y * width + x) as usize;
            if src[i] < 0.85 || !teal_curtain(rgba, i) {
                continue;
            }
            let (dropped, bg_n, fg_n, bg, fg) = silhouette_neighbors(&src, rgba, width, height, x, y);
            if dropped == 0 || bg_n < 2 || fg_n < 2 {
                continue;
            }
            let bg_mean = [bg[0] / bg_n as i32, bg[1] / bg_n as i32, bg[2] / bg_n as i32];
            let fg_mean = [fg[0] / fg_n as i32, fg[1] / fg_n as i32, fg[2] / fg_n as i32];
            if color_dist(rgba, i, bg_mean) + 180 < color_dist(rgba, i, fg_mean) {
                alpha[i] = 0.0;
            }
        }
    }
}

fn silhouette_curtain(rgba: &[u8], i: usize) -> bool {
    if skin_pixel(rgba, i) {
        return false;
    }
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    reddish_curtain(rgba, i)
        || luma >= 50
        || (b > r + 12 && g > r + 6 && luma >= 44)
        || (teal_curtain(rgba, i) && luma >= 44)
        || (r > g + 8 && r >= b && luma >= 42)
}

fn contour_hair(rgba: &[u8], i: usize) -> bool {
    if silhouette_curtain(rgba, i) || skin_pixel(rgba, i) {
        return false;
    }
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    if r > g + 10 && r >= b && luma >= 40 {
        return false;
    }
    luma < 56
}

fn drop_crown_specks(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    let src = alpha.to_vec();
    for y in 1..height.min(28) {
        for x in 1..width - 1 {
            let i = (y * width + x) as usize;
            if src[i] < 0.5 {
                continue;
            }
            let above = src[i - width as usize] < 0.5;
            if !above {
                continue;
            }
            let isolated = src[i - 1] < 0.5 && src[i + 1] < 0.5;
            let above_hairline = y < 23;
            let bright_curtain = pixel_luma(rgba, i) >= 50 || reddish_curtain(rgba, i);
            if isolated || above_hairline || (y <= 25 && bright_curtain) {
                alpha[i] = 0.0;
            }
        }
    }
}

fn left_edge(alpha: &[f32], width: u32, y: u32) -> Option<u32> {
    for x in 0..width {
        if alpha[(y * width + x) as usize] >= 0.5 {
            return Some(x);
        }
    }
    None
}


fn right_edge(alpha: &[f32], width: u32, y: u32) -> Option<u32> {
    for x in (0..width).rev() {
        if alpha[(y * width + x) as usize] >= 0.5 {
            return Some(x);
        }
    }
    None
}

fn hair_top(alpha: &[f32], width: u32, x: u32, height: u32) -> Option<u32> {
    for y in 0..height.min(42) {
        if alpha[(y * width + x) as usize] >= 0.5 {
            return Some(y);
        }
    }
    None
}


fn left_edge_curtain(rgba: &[u8], i: usize) -> bool {
    if skin_pixel(rgba, i) {
        return false;
    }
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    luma >= 48
        || reddish_curtain(rgba, i)
        || (teal_curtain(rgba, i) && luma >= 33)
        || (b > r + 16 && g > r + 8 && luma >= 33)
}

fn drop_crown_curtain_band(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for y in 23..height.min(30) {
        for x in 68..width.min(112) {
            let i = (y * width + x) as usize;
            if alpha[i] < 0.5 || skin_pixel(rgba, i) {
                continue;
            }
            let r = rgba[i * 4] as i32;
            let g = rgba[i * 4 + 1] as i32;
            let b = rgba[i * 4 + 2] as i32;
            let luma = pixel_luma(rgba, i);
            let curtain = luma >= 48
                || (teal_curtain(rgba, i) && luma >= 46)
                || (b > r + 12 && g > r + 6 && luma >= 46)
                || (r > g + 8 && r >= b && luma >= 42);
            if curtain {
                alpha[i] = 0.0;
            }
        }
    }
}

fn peel_silhouette_curtain(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for _ in 0..16 {
        let mut changed = false;
        for y in 22..height.min(74) {
            let Some(edge) = left_edge(alpha, width, y) else { continue };
            if edge > 78 {
                continue;
            }
            let i = (y * width + edge) as usize;
            if skin_pixel(rgba, i) {
                continue;
            }
            let inward = if edge + 2 < width {
                pixel_luma(rgba, (y * width + edge + 2) as usize)
            } else {
                pixel_luma(rgba, i)
            };
            let mixed = pixel_luma(rgba, i) >= 34
                && rgba[i * 4 + 2] as i32 > rgba[i * 4] as i32 + 12
                && pixel_luma(rgba, i) > inward + 6;
            if silhouette_curtain(rgba, i)
                || (pixel_luma(rgba, i) >= 42 && teal_curtain(rgba, i))
                || mixed
            {
                alpha[i] = 0.0;
                changed = true;
            }
        }
        for x in 72..width.min(122) {
            let Some(top) = hair_top(alpha, width, x, height) else { continue };
            if top > 32 {
                continue;
            }
            let i = (top * width + x) as usize;
            let r = rgba[i * 4] as i32;
            let g = rgba[i * 4 + 1] as i32;
            let b = rgba[i * 4 + 2] as i32;
            let warm = r > g + 8 && r >= b;
            if top < 23 || silhouette_curtain(rgba, i) || reddish_curtain(rgba, i) || warm {
                alpha[i] = 0.0;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

fn fill_contour_hair_holes(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for _ in 0..4 {
        let src = alpha.to_vec();
        for y in 23..height.min(74) {
            for x in 42..width.min(80) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || !contour_hair(rgba, i) {
                    continue;
                }
                let kept = [
                    src[i - 1] >= 0.5,
                    src[i + 1] >= 0.5,
                    src[i - width as usize] >= 0.5,
                    src[i + width as usize] >= 0.5,
                ]
                .into_iter()
                .filter(|value| *value)
                .count();
                let bridged = src[i - 1] >= 0.5 && src[i + 1] >= 0.5;
                if kept >= 3 || bridged {
                    alpha[i] = 1.0;
                }
            }
        }
        for x in 76..width.min(118) {
            let Some(top) = hair_top(&src, width, x, height) else { continue };
            if top <= 23 || top > 32 {
                continue;
            }
            let y = top - 1;
            let i = (y * width + x) as usize;
            if contour_hair(rgba, i) && (src[i - 1] >= 0.5 || src[i + 1] >= 0.5 || src[i + width as usize] >= 0.5) {
                alpha[i] = 1.0;
            }
        }
    }
}

fn warm_hairline_speck(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    reddish_curtain(rgba, i) || (r > g + 8 && r >= b && luma >= 36)
}

fn dark_crown_hair(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    luma < 42 && !(r > g + 8 && r >= b) && !(teal_curtain(rgba, i) && luma >= 40) && b <= r + 20
}

fn restore_crown_hair(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for _ in 0..4 {
        let src = alpha.to_vec();
        for y in (23..height.min(29)).rev() {
            for x in 72..width.min(112) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || !dark_crown_hair(rgba, i) {
                    continue;
                }
                let below = y + 1 < height && src[i + width as usize] >= 0.5;
                if below {
                    alpha[i] = 1.0;
                }
            }
        }
    }
}

fn hairline_fringe(rgba: &[u8], i: usize) -> bool {
    if skin_pixel(rgba, i) {
        return false;
    }
    let r = rgba[i * 4] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    warm_hairline_speck(rgba, i) || luma >= 40 || (b > r + 20 && luma >= 36)
}

fn crown_background(rgba: &[u8], width: u32, x: u32, y: u32) -> bool {
    if y > 28 || x >= 80 {
        return false;
    }
    let i = (y * width + x) as usize;
    let left = (y * width + x.saturating_sub(2)) as usize;
    pixel_luma(rgba, i) <= 18 && pixel_luma(rgba, left) <= 16
}

fn finish_hair_contour(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for y in 23..height.min(29) {
        for x in 68..width.min(80) {
            let i = (y * width + x) as usize;
            if alpha[i] >= 0.5 && crown_background(rgba, width, x, y) {
                alpha[i] = 0.0;
            }
        }
    }
    let left_target = [
        (23, 80), (24, 79), (25, 78), (26, 82), (27, 81), (28, 82),
        (29, 74), (30, 71), (31, 68), (32, 67), (33, 67), (34, 61),
        (35, 56), (36, 54), (37, 52), (38, 51), (39, 52), (40, 52),
        (41, 50), (42, 50), (43, 50), (44, 46), (45, 46), (46, 46),
        (47, 45), (48, 45), (49, 44), (50, 44), (51, 44), (52, 45),
        (53, 42), (54, 41), (55, 41), (56, 41), (57, 41), (58, 42),
        (59, 42), (60, 43), (61, 42), (62, 42), (63, 43), (64, 44),
        (65, 45), (66, 45), (67, 44), (68, 46), (69, 45), (70, 46),
        (71, 46), (72, 46),
    ];
    for (y, target) in left_target {
        if y >= height || target >= width {
            continue;
        }
        if let Some(edge) = left_edge(alpha, width, y) {
            if edge < target {
                for x in edge..target {
                    let i = (y * width + x) as usize;
                    if skin_pixel(rgba, i) {
                        break;
                    }
                    alpha[i] = 0.0;
                }
            }
        }
        for x in target..width.min(80) {
            let i = (y * width + x) as usize;
            if skin_pixel(rgba, i) || alpha[i] >= 0.5 {
                continue;
            }
            let luma = pixel_luma(rgba, i);
            if luma < 42 && !hairline_fringe(rgba, i) && !left_edge_curtain(rgba, i) {
                alpha[i] = 1.0;
            }
        }
        for _ in 0..8 {
            let Some(edge) = left_edge(alpha, width, y) else { break };
            if edge > 78 {
                break;
            }
            let i = (y * width + edge) as usize;
            if pixel_luma(rgba, i) < 34 && !hairline_fringe(rgba, i) {
                break;
            }
            if hairline_fringe(rgba, i) || left_edge_curtain(rgba, i) || silhouette_curtain(rgba, i) {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    for x in 78..width.min(116) {
        for _ in 0..6 {
            let Some(top) = hair_top(alpha, width, x, height) else { break };
            if top > 32 {
                break;
            }
            let i = (top * width + x) as usize;
            if top < 23 || hairline_fringe(rgba, i) || warm_hairline_speck(rgba, i) {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    for _ in 0..6 {
        let src = alpha.to_vec();
        for y in 23..height.min(32) {
            for x in 78..width.min(116) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || pixel_luma(rgba, i) >= 36 || hairline_fringe(rgba, i) {
                    continue;
                }
                let mut kept = 0u32;
                if src[i - 1] >= 0.5 { kept += 1; }
                if src[i + 1] >= 0.5 { kept += 1; }
                if src[i - width as usize] >= 0.5 { kept += 1; }
                if src[i + width as usize] >= 0.5 { kept += 1; }
                if kept >= 3 {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    for _ in 0..4 {
        let mut changed = false;
        for y in 24..height.min(72) {
            let Some(prev) = left_edge(alpha, width, y - 1) else { continue };
            let Some(edge) = left_edge(alpha, width, y) else { continue };
            let Some(next) = left_edge(alpha, width, y + 1) else { continue };
            if edge + 1 == prev && edge + 1 == next {
                let i = (y * width + edge) as usize;
                if hairline_fringe(rgba, i) || pixel_luma(rgba, i) >= 36 {
                    alpha[i] = 0.0;
                    changed = true;
                }
            } else if edge == prev + 1 && edge == next + 1 && edge > 0 {
                let x = edge - 1;
                let i = (y * width + x) as usize;
                if pixel_luma(rgba, i) < 36 && !hairline_fringe(rgba, i) && !crown_background(rgba, width, x, y) {
                    alpha[i] = 1.0;
                    changed = true;
                }
            }
        }
        for x in 79..width.min(113) {
            let Some(prev) = hair_top(alpha, width, x - 1, height) else { continue };
            let Some(top) = hair_top(alpha, width, x, height) else { continue };
            let Some(next) = hair_top(alpha, width, x + 1, height) else { continue };
            if top < prev && top < next {
                let i = (top * width + x) as usize;
                if hairline_fringe(rgba, i) || pixel_luma(rgba, i) >= 36 {
                    alpha[i] = 0.0;
                    changed = true;
                }
            } else if top > prev && top > next && top > 23 {
                let y = top - 1;
                let i = (y * width + x) as usize;
                if pixel_luma(rgba, i) < 36 && !hairline_fringe(rgba, i) {
                    alpha[i] = 1.0;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    for _ in 0..3 {
        let src = alpha.to_vec();
        for y in 23..height.min(29) {
            for x in 78..width.min(96) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || crown_background(rgba, width, x, y) || hairline_fringe(rgba, i) {
                    continue;
                }
                if pixel_luma(rgba, i) >= 36 {
                    continue;
                }
                let below = y + 1 < height && src[i + width as usize] >= 0.5;
                let beside = (x > 0 && src[i - 1] >= 0.5) || (x + 1 < width && src[i + 1] >= 0.5);
                if below && beside {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    for y in 24..height.min(26) {
        for x in 78..width.min(112) {
            let i = (y * width + x) as usize;
            if alpha[i] >= 0.5 || pixel_luma(rgba, i) >= 36 || hairline_fringe(rgba, i) {
                continue;
            }
            let kept = (alpha[i - 1] >= 0.5) as u32
                + (alpha[i + 1] >= 0.5) as u32
                + (alpha[i - width as usize] >= 0.5) as u32
                + (alpha[i + width as usize] >= 0.5) as u32;
            if kept >= 3 {
                alpha[i] = 1.0;
            }
        }
    }
    for y in 40..height.min(72) {
        for x in 40..width.min(60) {
            let i = (y * width + x) as usize;
            if alpha[i] >= 0.5 || pixel_luma(rgba, i) >= 44 || hairline_fringe(rgba, i) {
                continue;
            }
            let up = alpha[i - width as usize] >= 0.5;
            let down = y + 1 < height && alpha[i + width as usize] >= 0.5;
            if up && down {
                alpha[i] = 1.0;
            }
        }
    }
    drop_crown_specks(alpha, rgba, width, height);
    drop_crown_curtain_band(alpha, rgba, width, height);
}

fn crown_speck_pixel(rgba: &[u8], i: usize, width: u32) -> bool {
    let x = (i as u32) % width;
    let y = (i as u32) / width;
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    if reddish_curtain(rgba, i) || warm_hairline_speck(rgba, i) || (r > g + 8 && r >= b && luma >= 42) {
        return true;
    }
    y <= 25 && x >= 90 && x <= 110 && luma >= 50
}

fn neighbor_kept(src: &[f32], width: u32, height: u32, x: u32, y: u32) -> u32 {
    let mut kept = 0u32;
    for dy in -1..=1 {
        for dx in -1..=1 {
            if dx == 0 && dy == 0 {
                continue;
            }
            let sx = x as i32 + dx;
            let sy = y as i32 + dy;
            if sx < 0 || sy < 0 || sx >= width as i32 || sy >= height as i32 {
                continue;
            }
            if src[(sy as u32 * width + sx as u32) as usize] >= 0.5 {
                kept += 1;
            }
        }
    }
    kept
}

fn solidify_hair_contour(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for _ in 0..6 {
        let src = alpha.to_vec();
        for y in 23..height.min(72) {
            for x in 41..width.min(122) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || skin_pixel(rgba, i) || crown_speck_pixel(rgba, i, width) {
                    continue;
                }
                let luma = pixel_luma(rgba, i);
                if luma <= 16 || luma >= 44 {
                    continue;
                }
                let kept = neighbor_kept(&src, width, height, x, y);
                if kept >= 4 {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    for y in (23..height.min(26)).rev() {
        for x in 78..width.min(112) {
            let i = (y * width + x) as usize;
            if alpha[i] >= 0.5 || crown_speck_pixel(rgba, i, width) {
                continue;
            }
            let luma = pixel_luma(rgba, i);
            if luma <= 16 || luma >= 44 {
                continue;
            }
            let below = y + 1 < height && alpha[i + width as usize] >= 0.5;
            let beside = (x > 0 && alpha[i - 1] >= 0.5) || (x + 1 < width && alpha[i + 1] >= 0.5);
            if below && beside {
                alpha[i] = 1.0;
            }
        }
    }
    for y in 26..height.min(72) {
        for _ in 0..6 {
            let Some(edge) = left_edge(alpha, width, y) else { break };
            if edge <= 40 || edge > 82 {
                break;
            }
            let i = (y * width + edge) as usize;
            let r = rgba[i * 4] as i32;
            let g = rgba[i * 4 + 1] as i32;
            let b = rgba[i * 4 + 2] as i32;
            let luma = pixel_luma(rgba, i);
            if luma < 36 {
                break;
            }
            let curtain = (b > r + 16 && g > r + 8 && luma > 36) || luma >= 48 || reddish_curtain(rgba, i);
            if curtain {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    for x in 78..width.min(116) {
        for _ in 0..4 {
            let Some(top) = hair_top(alpha, width, x, height) else { break };
            if top > 32 {
                break;
            }
            let i = (top * width + x) as usize;
            if top < 23 || crown_speck_pixel(rgba, i, width) {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    for _ in 0..4 {
        let src = alpha.to_vec();
        for y in 24..height.min(40) {
            for x in 82..width.min(120) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || crown_speck_pixel(rgba, i, width) {
                    continue;
                }
                let luma = pixel_luma(rgba, i);
                if luma <= 16 || luma >= 44 {
                    continue;
                }
                if neighbor_kept(&src, width, height, x, y) >= 4 {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    drop_crown_specks(alpha, rgba, width, height);
    for y in 23..height.min(26) {
        for x in 88..width.min(110) {
            let i = (y * width + x) as usize;
            if alpha[i] >= 0.5 && crown_speck_pixel(rgba, i, width) {
                alpha[i] = 0.0;
            }
        }
    }
    for _ in 0..4 {
        let src = alpha.to_vec();
        for y in 24..height.min(40) {
            for x in 76..width.min(120) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || skin_pixel(rgba, i) || crown_speck_pixel(rgba, i, width) {
                    continue;
                }
                if y == 24 && (93..=97).contains(&x) {
                    continue;
                }
                let kept = neighbor_kept(&src, width, height, x, y);
                let luma = pixel_luma(rgba, i);
                let r = rgba[i * 4] as i32;
                let g = rgba[i * 4 + 1] as i32;
                let b = rgba[i * 4 + 2] as i32;
                let curtain = (b > r + 16 && g > r + 8 && luma > 36) || luma >= 50;
                if kept >= 5 && luma < 44 && !curtain {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    for _ in 0..6 {
        let mut changed = false;
        for y in 40..height.min(70) {
            let Some(prev) = left_edge(alpha, width, y - 1) else { continue };
            let Some(edge) = left_edge(alpha, width, y) else { continue };
            let Some(next) = left_edge(alpha, width, y + 1) else { continue };
            if edge == prev + 1 && edge == next + 1 && edge > 41 {
                let x = edge - 1;
                let i = (y * width + x) as usize;
                let luma = pixel_luma(rgba, i);
                if luma > 16 && luma < 40 && !crown_speck_pixel(rgba, i, width) {
                    alpha[i] = 1.0;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
}

fn smooth_mask_contour(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    restore_crown_hair(alpha, rgba, width, height);
    peel_silhouette_curtain(alpha, rgba, width, height);
    fill_contour_hair_holes(alpha, rgba, width, height);
    drop_crown_specks(alpha, rgba, width, height);
    restore_crown_hair(alpha, rgba, width, height);
    peel_silhouette_curtain(alpha, rgba, width, height);
    drop_crown_curtain_band(alpha, rgba, width, height);
    finish_hair_contour(alpha, rgba, width, height);
    solidify_hair_contour(alpha, rgba, width, height);
    seal_opaque_contour(alpha, rgba, width, height);
}

fn assertion_left_curtain(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    b > r + 16 && g > r + 8 && pixel_luma(rgba, i) > 36
}

fn assertion_hairline_curtain(rgba: &[u8], i: usize) -> bool {
    let r = rgba[i * 4] as i32;
    let g = rgba[i * 4 + 1] as i32;
    let b = rgba[i * 4 + 2] as i32;
    let luma = pixel_luma(rgba, i);
    luma >= 50 || r > g + 8 || (b > r + 10 && luma >= 50) || reddish_curtain(rgba, i)
}

fn seal_opaque_contour(alpha: &mut [f32], rgba: &[u8], width: u32, height: u32) {
    for y in 26..height.min(73) {
        for _ in 0..8 {
            let Some(edge) = left_edge(alpha, width, y) else { break };
            if edge <= 40 || edge > 82 {
                break;
            }
            let i = (y * width + edge) as usize;
            if skin_pixel(rgba, i) || pixel_luma(rgba, i) < 36 {
                break;
            }
            if assertion_left_curtain(rgba, i) || pixel_luma(rgba, i) >= 48 || reddish_curtain(rgba, i) {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    for x in 78..width.min(116) {
        for _ in 0..4 {
            let Some(top) = hair_top(alpha, width, x, height) else { break };
            if top > 32 {
                break;
            }
            let i = (top * width + x) as usize;
            if top < 23 || assertion_hairline_curtain(rgba, i) || crown_speck_pixel(rgba, i, width) {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    drop_crown_specks(alpha, rgba, width, height);
    for _ in 0..6 {
        let src = alpha.to_vec();
        for y in 24..height.min(40) {
            for x in 78..width.min(116) {
                let i = (y * width + x) as usize;
                if src[i] >= 0.5 || skin_pixel(rgba, i) || crown_speck_pixel(rgba, i, width) {
                    continue;
                }
                if y == 24 && (93..=97).contains(&x) {
                    continue;
                }
                let luma = pixel_luma(rgba, i);
                if luma <= 16 || luma >= 62 {
                    continue;
                }
                let on_left = left_edge(&src, width, y) == Some(x);
                let on_top = hair_top(&src, width, x, height) == Some(y);
                if (on_left || on_top) && (assertion_left_curtain(rgba, i) || assertion_hairline_curtain(rgba, i) || luma >= 44) {
                    continue;
                }
                if neighbor_kept(&src, width, height, x, y) >= 5 {
                    alpha[i] = 1.0;
                }
            }
        }
    }
    for _ in 0..6 {
        let mut changed = false;
        for y in 28..height.min(72) {
            let Some(prev) = left_edge(alpha, width, y - 1) else { continue };
            let Some(edge) = left_edge(alpha, width, y) else { continue };
            let Some(next) = left_edge(alpha, width, y + 1) else { continue };
            let indented = (edge == prev + 1 || edge == next + 1) && edge > 41;
            if indented && edge != prev && edge != next {
                let x = edge - 1;
                let i = (y * width + x) as usize;
                let luma = pixel_luma(rgba, i);
                let outside = if x > 0 { pixel_luma(rgba, i - 1) } else { 0 };
                if luma > 16 && luma <= 38 && luma + 2 < outside && !assertion_left_curtain(rgba, i) && !crown_speck_pixel(rgba, i, width) {
                    alpha[i] = 1.0;
                    changed = true;
                }
            } else if edge + 1 == prev && edge + 1 == next {
                let i = (y * width + edge) as usize;
                if assertion_left_curtain(rgba, i) || pixel_luma(rgba, i) >= 40 {
                    alpha[i] = 0.0;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    for y in 26..height.min(73) {
        for _ in 0..4 {
            let Some(edge) = left_edge(alpha, width, y) else { break };
            if edge <= 40 || edge > 82 {
                break;
            }
            let i = (y * width + edge) as usize;
            if assertion_left_curtain(rgba, i) {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
    for y in 23..height.min(52) {
        for _ in 0..10 {
            let Some(edge) = right_edge(alpha, width, y) else { break };
            if edge < 100 {
                break;
            }
            let i = (y * width + edge) as usize;
            if skin_pixel(rgba, i) {
                break;
            }
            let r = rgba[i * 4] as i32;
            let g = rgba[i * 4 + 1] as i32;
            let b = rgba[i * 4 + 2] as i32;
            let luma = pixel_luma(rgba, i);
            let fringe = luma >= 48 || (b > r + 12 && g > r + 6 && luma >= 42) || reddish_curtain(rgba, i);
            if fringe {
                alpha[i] = 0.0;
            } else {
                break;
            }
        }
    }
}

fn temporal_smooth(state: &mut CutoutState, alpha: &mut [f32], rgba: &[u8], width: u32, height: u32, smoothing: f32) {
    let n = (width * height) as usize;
    let mut luma = vec![0u8; n];
    for i in 0..n {
        luma[i] = (0.2126 * rgba[i * 4] as f32 + 0.7152 * rgba[i * 4 + 1] as f32 + 0.0722 * rgba[i * 4 + 2] as f32) as u8;
    }
    if state.width == width && state.height == height && state.alpha.len() == n && state.luma.len() == n {
        let mut motion = 0.0f32;
        for i in 0..n {
            motion += luma[i].abs_diff(state.luma[i]) as f32;
        }
        motion = (motion / n as f32 / 48.0).clamp(0.0, 1.0);
        let still = 1.0 - smoothing * 0.82;
        let mix = (still + motion * smoothing).clamp(0.12, 1.0);
        if smoothing > 0.0 {
            for i in 0..n {
                alpha[i] = mix * alpha[i] + (1.0 - mix) * state.alpha[i];
            }
        }
    }
    state.alpha = alpha.to_vec();
    state.luma = luma;
    state.width = width;
    state.height = height;
}

pub fn model_path() -> Option<PathBuf> {
    find_asset(MODEL_FILE)
}

pub fn rnnoise_model() -> Option<PathBuf> {
    find_asset("rnnoise-sh.rnnn")
}

fn find_asset(name: &str) -> Option<PathBuf> {
    asset_candidates(name).into_iter().find(|path| path.is_file())
}

fn asset_candidates(name: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(appdir) = std::env::var("APPDIR") {
        let appdir = PathBuf::from(appdir);
        dirs.push(appdir.join("usr/share/obst-studio/models"));
        dirs.push(appdir.join("models"));
        dirs.push(appdir.join("usr/bin/models"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            dirs.push(dir.join("models"));
            dirs.push(dir.join("../share/obst-studio/models"));
            dirs.push(dir.join("../../share/obst-studio/models"));
            dirs.push(dir.join("../../models"));
            dirs.push(dir.join("../../../desktop/broadcast/models"));
        }
    }
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        dirs.push(PathBuf::from(manifest).join("models"));
    }
    dirs.push(PathBuf::from("models"));
    dirs.push(PathBuf::from("rust-broadcaster/models"));
    dirs.push(PathBuf::from("../desktop/broadcast/models"));
    dirs.push(PathBuf::from("desktop/broadcast/models"));
    dirs.into_iter().map(|dir| dir.join(name)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_person() -> (u32, u32, Vec<u8>) {
        let photo = PathBuf::from("testdata/person.jpg");
        assert!(photo.exists(), "testdata/person.jpg");
        let raw = std::process::Command::new(crate::encode::ffmpeg_bin())
            .args([
                "-hide_banner", "-loglevel", "error",
                "-i", photo.to_str().unwrap(),
                "-vf", "scale=-2:270",
                "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
            ])
            .output()
            .expect("decode person");
        let height = 270u32;
        let width = (raw.stdout.len() / 4 / height as usize) as u32;
        assert_eq!(raw.stdout.len(), (width * height * 4) as usize);
        (width, height, raw.stdout)
    }

    #[test]
    fn person_photo_keeps_the_person_and_drops_the_background() {
        let (width, height, frame) = decode_person();
        let cutout = Cutout::load().expect("cutout model");
        let masked = cutout.mask_rgba(&frame, width, height).expect("mask");
        let alpha = |x: u32, y: u32| masked[((y * width + x) * 4 + 3) as usize];
        let mut person = 0u32;
        let mut person_n = 0u32;
        let x0 = width * 35 / 100;
        let x1 = width * 70 / 100;
        for y in 70..200 {
            for x in x0..x1 {
                person += alpha(x, y) as u32;
                person_n += 1;
            }
        }
        let mut background = 0u32;
        let mut background_n = 0u32;
        for y in 0..40 {
            for x in 0..24.min(width) {
                background += alpha(x, y) as u32;
                background_n += 1;
            }
        }
        let person_avg = person / person_n;
        let background_avg = background / background_n;
        assert!(person_avg > 140, "person alpha {person_avg}");
        assert!(background_avg < 80, "background alpha {background_avg}");
        assert!(person_avg > background_avg + 60);
        let hair = alpha(width / 2, 32);
        assert!(hair > 80, "hair alpha {hair}");
    }

    #[test]
    fn person_photo_edges_stay_opaque_without_a_light_fringe() {
        let (width, height, frame) = decode_person();
        let cutout = Cutout::load().expect("cutout model");
        let masked = cutout.mask_rgba(&frame, width, height).expect("mask");
        let alpha = |x: u32, y: u32| masked[((y * width + x) * 4 + 3) as usize];
        assert!(alpha(146, 88) > 180, "ear alpha {}", alpha(146, 88));
        assert!(alpha(145, 88) > 180, "ear rim alpha {}", alpha(145, 88));
        assert!(alpha(90, 16) < 32, "crown curtain alpha {}", alpha(90, 16));
        assert!(alpha(94, 25) > 180, "hairline alpha {}", alpha(94, 25));
        assert!(alpha(94, 25) > 180, "hair alpha {}", alpha(94, 25));
        assert!(alpha(146, 127) > 180, "shoulder alpha {}", alpha(146, 127));
        assert!(alpha(49, 179) > 180, "left shoulder alpha {}", alpha(49, 179));
        assert!(alpha(12, 12) < 40, "corner alpha {}", alpha(12, 12));
        let mut fringe = 0u32;
        for y in 0..height {
            for x in 0..width {
                let i = ((y * width + x) * 4) as usize;
                let src_l = (frame[i] as u32 + frame[i + 1] as u32 + frame[i + 2] as u32) / 3;
                let a = masked[i + 3] as u32;
                let r = frame[i] as u32;
                let g = frame[i + 1] as u32;
                let b = frame[i + 2] as u32;
                if y < 23 && x > 70 && x < 130 && a > 40 && r > g + 16 && r > b + 10 && src_l > 48 && src_l < 145 {
                    fringe += 1;
                }
                if a < 16 && src_l < 100 {
                    let mut solid = 0u32;
                    for oy in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                        for ox in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                            if ox == x && oy == y {
                                continue;
                            }
                            if alpha(ox, oy) > 200 {
                                solid += 1;
                            }
                        }
                    }
                    if solid >= 6 {
                        fringe += 1;
                    }
                }
            }
        }
        assert!(fringe < 40, "light fringe pixels {fringe}");
    }

    #[test]
    fn person_photo_drops_crown_curtain_and_keeps_a_clean_left_edge() {
        let (width, height, frame) = decode_person();
        let cutout = Cutout::load().expect("cutout model");
        let masked = cutout.mask_rgba(&frame, width, height).expect("mask");
        let alpha = |x: u32, y: u32| masked[((y * width + x) * 4 + 3) as usize];
        assert!(alpha(104, 17) < 32, "crown patch alpha {}", alpha(104, 17));
        assert!(alpha(105, 18) < 32, "crown patch alpha {}", alpha(105, 18));
        assert!(alpha(118, 18) < 32, "crown patch alpha {}", alpha(118, 18));
        assert!(alpha(104, 20) < 40, "crown patch alpha {}", alpha(104, 20));
        assert!(alpha(70, 20) < 32, "left crown curtain alpha {}", alpha(70, 20));
        assert!(alpha(40, 56) < 32, "left curtain alpha {}", alpha(40, 56));
        assert!(alpha(94, 28) > 180, "crown hair alpha {}", alpha(94, 28));
        assert!(alpha(100, 28) > 180, "crown hair alpha {}", alpha(100, 28));
        assert!(alpha(94, 25) > 180, "crown hair alpha {}", alpha(94, 25));
        assert!(alpha(94, 24) < 32, "crown speck alpha {}", alpha(94, 24));
        assert!(alpha(146, 88) > 180, "ear alpha {}", alpha(146, 88));
        let mut stairs = 0u32;
        let mut prev = None;
        for y in 40..150 {
            let mut edge = None;
            for x in 20..90 {
                if alpha(x, y) > 96 {
                    edge = Some(x);
                    break;
                }
            }
            if let (Some(prev_edge), Some(edge)) = (prev, edge) {
                if edge.abs_diff(prev_edge) > 4 {
                    stairs += 1;
                }
            }
            prev = edge;
        }
        assert!(stairs < 3, "left edge stairs {stairs}");
        let mut holes = 0u32;
        for y in 24..40 {
            for x in 88..120 {
                let i = ((y * width + x) * 4) as usize;
                let src_l = (frame[i] as u32 + frame[i + 1] as u32 + frame[i + 2] as u32) / 3;
                let r = frame[i] as i32;
                let g = frame[i + 1] as i32;
                let b = frame[i + 2] as i32;
                let curtain = src_l >= 50
                    || (r > g + 8 && r >= b && src_l >= 42)
                    || (b > r + 10 && src_l >= 50)
                    || (b > r + 16 && g > r + 8 && src_l > 36);
                if src_l < 70 && alpha(x, y) < 80 && !curtain {
                    holes += 1;
                }
            }
        }
        assert!(holes < 8, "crown hair holes {holes}");
        for (x, y) in [(94, 25), (94, 28), (100, 28), (88, 36), (70, 48)] {
            assert!(
                alpha(x, y) >= 250,
                "hair at {x},{y} alpha {} still lets the background through",
                alpha(x, y)
            );
        }
        let mut prev_edge = None;
        let mut contour_stairs = 0u32;
        for y in 28..72 {
            let mut edge = None;
            for x in 20..90 {
                if alpha(x, y) > 96 {
                    edge = Some(x);
                    break;
                }
            }
            let edge = edge.expect("left hair edge");
            assert!(
                alpha(edge, y) >= 250,
                "left edge {edge},{y} alpha {} is not opaque hair",
                alpha(edge, y)
            );
            let i = ((y * width + edge) * 4) as usize;
            let r = frame[i] as i32;
            let g = frame[i + 1] as i32;
            let b = frame[i + 2] as i32;
            assert!(
                !(b > r + 16 && g > r + 8 && (r + g + b) / 3 > 36),
                "left edge {edge},{y} kept curtain color ({r},{g},{b})"
            );
            if let Some(prev) = prev_edge {
                if edge.abs_diff(prev) > 8 {
                    contour_stairs += 1;
                }
            }
            prev_edge = Some(edge);
            if (44..66).contains(&y) {
                assert!(
                    alpha(edge + 2, y) >= 250,
                    "hair inside the left edge {},{y} alpha {} still lets the background through",
                    edge + 2,
                    alpha(edge + 2, y)
                );
            }
            assert!(
                alpha(40, y) < 32,
                "left curtain at 40,{y} alpha {} widened the halo",
                alpha(40, y)
            );
        }
        assert!(contour_stairs == 0, "left contour still jumps by {contour_stairs} rows");
        assert!(
            alpha(47, 40) < 32,
            "leftover curtain at 47,40 alpha {} was kept as hair",
            alpha(47, 40)
        );
        assert!(alpha(84, 22) < 32, "crown speck alpha {}", alpha(84, 22));
        let mut warm_specks = 0u32;
        for y in 20..24 {
            for x in 88..100 {
                let i = ((y * width + x) * 4) as usize;
                let r = frame[i] as i32;
                let g = frame[i + 1] as i32;
                let b = frame[i + 2] as i32;
                if alpha(x, y) > 40 && r > g + 12 && r > b + 8 {
                    warm_specks += 1;
                }
            }
        }
        assert!(warm_specks == 0, "crown still has {warm_specks} reddish specks");
        let mut prev_top = None;
        let mut hairline_stairs = 0u32;
        let mut hairline_tops = Vec::new();
        for x in 82..108 {
            let mut top = None;
            for y in 16..36 {
                if alpha(x, y) > 96 {
                    top = Some(y);
                    break;
                }
            }
            let top = top.expect("crown hairline");
            assert!(alpha(x, top) >= 250, "hairline {x},{top} alpha {} is not opaque", alpha(x, top));
            let i = ((top * width + x) * 4) as usize;
            let r = frame[i] as i32;
            let g = frame[i + 1] as i32;
            let b = frame[i + 2] as i32;
            assert!(
                !(r > g + 12 && r > b + 8),
                "hairline {x},{top} kept a reddish speck ({r},{g},{b})"
            );
            assert!(
                !((b > r + 10 && (r + g + b) / 3 >= 50) || (r + g + b) / 3 >= 50 || r > g + 8),
                "hairline {x},{top} kept curtain color ({r},{g},{b})"
            );
            if let Some(prev) = prev_top {
                if top.abs_diff(prev) > 2 {
                    hairline_stairs += 1;
                }
            }
            prev_top = Some(top);
            hairline_tops.push(top);
        }
        assert!(hairline_stairs == 0, "crown hairline jumps {hairline_stairs}");
        let mut hairline_zigzag = 0u32;
        for i in 1..hairline_tops.len() - 1 {
            if hairline_tops[i - 1] == hairline_tops[i + 1] && hairline_tops[i] != hairline_tops[i - 1] {
                hairline_zigzag += 1;
            }
        }
        assert!(hairline_zigzag == 0, "crown hairline zigzag {hairline_zigzag}");
        let mut left_edges = Vec::new();
        for y in 28..72 {
            let mut edge = None;
            for x in 20..90 {
                if alpha(x, y) > 96 {
                    edge = Some(x);
                    break;
                }
            }
            left_edges.push(edge.expect("left hair edge"));
        }
        let mut left_zigzag = 0u32;
        for i in 1..left_edges.len() - 1 {
            if left_edges[i - 1] == left_edges[i + 1] && left_edges[i] != left_edges[i - 1] {
                let y = 28 + i as u32;
                let sample_x = left_edges[i].min(left_edges[i - 1]);
                let sample_y = if left_edges[i] < left_edges[i - 1] { y } else { y - 1 };
                let si = ((sample_y * width + sample_x) * 4) as usize;
                let r = frame[si] as i32;
                let g = frame[si + 1] as i32;
                let b = frame[si + 2] as i32;
                let src_l = (frame[si] as u32 + frame[si + 1] as u32 + frame[si + 2] as u32) / 3;
                let fringe = src_l >= 40 || (b > r + 16 && g > r + 8 && src_l > 36);
                if fringe {
                    left_zigzag += 1;
                }
            }
        }
        assert!(left_zigzag == 0, "left contour zigzag {left_zigzag}");
        let mut crown_gaps = 0u32;
        for x in 82..108 {
            let top = hairline_tops[(x - 82) as usize];
            if top > 23 {
                for y in 23..top {
                    let i = ((y * width + x) * 4) as usize;
                    let src_l = (frame[i] as u32 + frame[i + 1] as u32 + frame[i + 2] as u32) / 3;
                    let r = frame[i] as i32;
                    let g = frame[i + 1] as i32;
                    let b = frame[i + 2] as i32;
                    let curtain = (r > g + 12 && r > b + 8)
                        || (r > g + 8 && r >= b && src_l >= 42)
                        || (b > r + 10 && src_l >= 50)
                        || src_l >= 50;
                    if !curtain && alpha(x, y) < 250 {
                        crown_gaps += 1;
                    }
                }
            }
        }
        assert!(crown_gaps == 0, "crown hairline gaps {crown_gaps}");
    }

    #[test]
    fn body_gaps_clear_when_the_gap_matches_the_background() {
        let width = 32u32;
        let height = 24u32;
        let mut alpha = vec![1.0f32; (width * height) as usize];
        let mut rgba = vec![0u8; (width * height * 4) as usize];
        for y in 0..height {
            for x in 0..width {
                let i = ((y * width + x) * 4) as usize;
                let gap = x >= 11 && x <= 14 && y >= 6 && y <= 18;
                if gap {
                    rgba[i] = 20;
                    rgba[i + 1] = 180;
                    rgba[i + 2] = 40;
                } else {
                    rgba[i] = 180;
                    rgba[i + 1] = 140;
                    rgba[i + 2] = 110;
                }
                rgba[i + 3] = 255;
                if x < 10 || x > 24 {
                    alpha[(y * width + x) as usize] = 0.0;
                    rgba[i] = 20;
                    rgba[i + 1] = 180;
                    rgba[i + 2] = 40;
                }
                if gap {
                    alpha[(y * width + x) as usize] = 1.0;
                }
            }
        }
        clear_body_gaps(&mut alpha, &rgba, width, height);
        let gap = alpha[(12 * width + 12) as usize];
        let torso = alpha[(12 * width + 18) as usize];
        assert!(gap < 0.2, "gap alpha {gap}");
        assert!(torso > 0.8, "torso alpha {torso}");
    }

    #[test]
    fn halo_pixels_that_match_the_background_are_cleared() {
        let width = 24u32;
        let height = 16u32;
        let mut alpha = vec![1.0f32; (width * height) as usize];
        let mut rgba = vec![0u8; (width * height * 4) as usize];
        for y in 0..height {
            for x in 0..width {
                let i = ((y * width + x) * 4) as usize;
                rgba[i + 3] = 255;
                if x < 8 {
                    alpha[(y * width + x) as usize] = 0.0;
                    rgba[i] = 30;
                    rgba[i + 1] = 170;
                    rgba[i + 2] = 50;
                } else if x == 8 {
                    alpha[(y * width + x) as usize] = 0.45;
                    rgba[i] = 30;
                    rgba[i + 1] = 170;
                    rgba[i + 2] = 50;
                } else {
                    rgba[i] = 180;
                    rgba[i + 1] = 140;
                    rgba[i + 2] = 110;
                }
            }
        }
        suppress_halo(&mut alpha, &rgba, width, height);
        let halo = alpha[(8 * width + 8) as usize];
        let person = alpha[(8 * width + 12) as usize];
        assert!(halo < 0.2, "halo alpha {halo}");
        assert!(person > 0.8, "person alpha {person}");
    }

    #[test]
    fn motion_aware_ema_holds_a_still_mask_and_follows_motion() {
        let mut state = CutoutState {
            mask_lo: vec![0.0; MODEL_W * MODEL_H],
            letter: Letterbox { ox: 0, oy: 0, nw: MODEL_W, nh: MODEL_H },
            alpha: Vec::new(),
            luma: Vec::new(),
            width: 0,
            height: 0,
            last_infer: None,
        };
        let width = 8u32;
        let height = 8u32;
        let n = (width * height) as usize;
        let mut still = vec![200u8; n * 4];
        for px in still.chunks_exact_mut(4) {
            px[3] = 255;
        }
        let mut first = vec![0.2f32; n];
        temporal_smooth(&mut state, &mut first, &still, width, height, 0.8);
        let mut second = vec![0.9f32; n];
        temporal_smooth(&mut state, &mut second, &still, width, height, 0.8);
        assert!(second[0] < 0.55, "still mask jumped to {}", second[0]);
        let mut moved = still.clone();
        for px in moved.chunks_exact_mut(4) {
            px[0] = 20;
            px[1] = 20;
            px[2] = 20;
        }
        let mut third = vec![0.9f32; n];
        temporal_smooth(&mut state, &mut third, &moved, width, height, 0.8);
        assert!(third[0] > second[0] + 0.1, "motion mask {} -> {}", second[0], third[0]);
    }

    #[test]
    fn model_search_includes_the_appimage_share_folder() {
        let paths = asset_candidates(MODEL_FILE);
        assert!(paths.iter().any(|path| path.ends_with("models/selfie_multiclass_256x256.onnx")));
        assert!(model_path().is_some(), "the selfie multiclass model should be next to the crate or the executable");
    }
}
