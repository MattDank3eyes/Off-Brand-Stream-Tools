//! MediaPipe selfie-segmentation landscape model, 256x144, the same file 0.2.48 uses.
//! The mask keeps the person and softens the edge. Face camera only.

use std::path::PathBuf;
use std::sync::Mutex;

use ndarray::Array4;
use ort::session::Session;
use ort::value::TensorRef;

pub const MODEL_W: usize = 256;
pub const MODEL_H: usize = 144;

pub struct Cutout {
    session: Mutex<Session>,
    pub provider: String,
}

impl Cutout {
    pub fn load() -> Result<Self, String> {
        let path = model_path().ok_or_else(|| "The face-camera cutout model file is missing.".to_string())?;
        let env = ort::init().with_name("obst-cutout").build().map_err(|e| e.to_string())?;
        let builder = Session::builder(&env).map_err(|e| e.to_string())?;
        let mut provider = "cpu".to_string();
        // CUDA is tried first on Linux. A machine without the CUDA runtime stays on CPU.
        // Windows and macOS use the CPU build so the studio compiles without a CUDA toolkit.
        #[cfg(target_os = "linux")]
        let mut builder = match builder.with_execution_providers([ort::ep::CUDA::default().build()]) {
            Ok(next) => {
                provider = "cuda".into();
                next
            }
            Err(_) => Session::builder(&env).map_err(|e| e.to_string())?,
        };
        #[cfg(not(target_os = "linux"))]
        let mut builder = builder;
        let session = match builder.commit_from_file(&path) {
            Ok(session) => session,
            Err(_) if provider == "cuda" => {
                provider = "cpu".into();
                let mut cpu = Session::builder(&env).map_err(|e| e.to_string())?;
                cpu.commit_from_file(&path).map_err(|e| e.to_string())?
            }
            Err(err) => return Err(err.to_string()),
        };
        Ok(Self { session: Mutex::new(session), provider })
    }

    pub fn mask_rgba(&self, rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
        if rgba.len() < (width * height * 4) as usize {
            return Err("camera frame is short".into());
        }
        let mut input = Array4::<f32>::zeros((1, MODEL_H, MODEL_W, 3));
        for y in 0..MODEL_H {
            let sy = y as u32 * height / MODEL_H as u32;
            for x in 0..MODEL_W {
                let sx = x as u32 * width / MODEL_W as u32;
                let i = ((sy * width + sx) * 4) as usize;
                input[[0, y, x, 0]] = rgba[i] as f32 / 255.0;
                input[[0, y, x, 1]] = rgba[i + 1] as f32 / 255.0;
                input[[0, y, x, 2]] = rgba[i + 2] as f32 / 255.0;
            }
        }
        let mut session = self.session.lock().map_err(|e| e.to_string())?;
        let tensor = TensorRef::from_array_view(input.view()).map_err(|e| e.to_string())?;
        let outputs = session.run(ort::inputs![tensor]).map_err(|e| e.to_string())?;
        let (_shape, back) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        if back.len() < MODEL_W * MODEL_H {
            return Err("cutout mask is short".into());
        }
        let mut out = rgba.to_vec();
        for y in 0..height {
            for x in 0..width {
                // This ONNX export scores the person. 0.2.48 feeds 0-255 and subtracts
                // from 1; with the same file, 0-255 input does not separate a person.
                // Normalized RGB makes the person the high score, so the mask keeps them.
                // Bilinear sampling keeps the 256x144 edge soft instead of blocky.
                let mut person = sample_person(back, x, y, width, height);
                if person >= 0.92 {
                    person = 1.0;
                }
                let a = ((y * width + x) * 4 + 3) as usize;
                out[a] = (out[a] as f32 * person) as u8;
            }
        }
        Ok(out)
    }
}

fn sample_person(back: &[f32], x: u32, y: u32, width: u32, height: u32) -> f32 {
    let fx = ((x as f32 + 0.5) * MODEL_W as f32 / width.max(1) as f32 - 0.5).clamp(0.0, (MODEL_W - 1) as f32);
    let fy = ((y as f32 + 0.5) * MODEL_H as f32 / height.max(1) as f32 - 0.5).clamp(0.0, (MODEL_H - 1) as f32);
    let x0 = fx.floor() as usize;
    let y0 = fy.floor() as usize;
    let x1 = (x0 + 1).min(MODEL_W - 1);
    let y1 = (y0 + 1).min(MODEL_H - 1);
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let p00 = back[y0 * MODEL_W + x0];
    let p10 = back[y0 * MODEL_W + x1];
    let p01 = back[y1 * MODEL_W + x0];
    let p11 = back[y1 * MODEL_W + x1];
    let top = p00 + (p10 - p00) * tx;
    let bot = p01 + (p11 - p01) * tx;
    (top + (bot - top) * ty).clamp(0.0, 1.0)
}

pub fn model_path() -> Option<PathBuf> {
    find_asset("selfie_segmentation_landscape.onnx")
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

    #[test]
    fn person_photo_keeps_the_person_and_drops_the_background() {
        let photo = PathBuf::from("testdata/person.jpg");
        if !photo.exists() {
            return;
        }
        let raw = std::process::Command::new(crate::encode::ffmpeg_bin())
            .args([
                "-hide_banner", "-loglevel", "error",
                "-i", photo.to_str().unwrap(),
                "-vf", "scale=480:270",
                "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
            ])
            .output()
            .expect("decode person");
        assert_eq!(raw.stdout.len(), 480 * 270 * 4);
        let cutout = Cutout::load().expect("cutout model");
        let masked = cutout.mask_rgba(&raw.stdout, 480, 270).expect("mask");
        let alpha = |x: u32, y: u32| masked[((y * 480 + x) * 4 + 3) as usize];
        let mut person = 0u32;
        let mut person_n = 0u32;
        for y in 70..200 {
            for x in 170..310 {
                person += alpha(x, y) as u32;
                person_n += 1;
            }
        }
        let mut background = 0u32;
        let mut background_n = 0u32;
        for y in 0..40 {
            for x in 0..40 {
                background += alpha(x, y) as u32;
                background_n += 1;
            }
        }
        let person_avg = person / person_n;
        let background_avg = background / background_n;
        assert!(person_avg > 140, "person alpha {person_avg}");
        assert!(background_avg < 80, "background alpha {background_avg}");
        assert!(person_avg > background_avg + 60);
    }

    #[test]
    fn model_search_includes_the_appimage_share_folder() {
        let paths = asset_candidates("selfie_segmentation_landscape.onnx");
        assert!(paths.iter().any(|path| path.ends_with("models/selfie_segmentation_landscape.onnx")));
        assert!(model_path().is_some(), "the selfie model should be next to the crate or the executable");
    }
}
