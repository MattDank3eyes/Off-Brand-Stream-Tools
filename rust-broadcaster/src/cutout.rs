//! MediaPipe selfie-segmentation landscape model, 256x144, the same file 0.2.48 uses.
//! Person opacity is 1 minus the background score. Face camera only.

use std::path::{Path, PathBuf};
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
        // CUDA is tried first. A machine without the CUDA runtime stays on CPU.
        let mut builder = match builder.with_execution_providers([ort::ep::CUDA::default().build()]) {
            Ok(next) => {
                provider = "cuda".into();
                next
            }
            Err(_) => Session::builder(&env).map_err(|e| e.to_string())?,
        };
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
                input[[0, y, x, 0]] = rgba[i] as f32;
                input[[0, y, x, 1]] = rgba[i + 1] as f32;
                input[[0, y, x, 2]] = rgba[i + 2] as f32;
            }
        }
        let mut session = self.session.lock().map_err(|e| e.to_string())?;
        let tensor = TensorRef::from_array_view(input.view()).map_err(|e| e.to_string())?;
        let outputs = session.run(ort::inputs![tensor]).map_err(|e| e.to_string())?;
        let (_shape, back) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let mut out = rgba.to_vec();
        for y in 0..height {
            let my = (y as usize * MODEL_H / height as usize).min(MODEL_H - 1);
            for x in 0..width {
                let mx = (x as usize * MODEL_W / width as usize).min(MODEL_W - 1);
                let idx = my * MODEL_W + mx;
                let person = (1.0 - back[idx]).clamp(0.0, 1.0);
                let a = ((y * width + x) * 4 + 3) as usize;
                out[a] = (out[a] as f32 * person) as u8;
            }
        }
        Ok(out)
    }
}

pub fn model_path() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("models/selfie_segmentation_landscape.onnx"),
        PathBuf::from("rust-broadcaster/models/selfie_segmentation_landscape.onnx"),
        PathBuf::from("../desktop/broadcast/models/selfie_segmentation_landscape.onnx"),
        PathBuf::from("desktop/broadcast/models/selfie_segmentation_landscape.onnx"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

pub fn rnnoise_model() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("models/rnnoise-sh.rnnn"),
        PathBuf::from("rust-broadcaster/models/rnnoise-sh.rnnn"),
        PathBuf::from("../desktop/broadcast/models/rnnoise-sh.rnnn"),
    ];
    candidates.into_iter().find(|p| Path::new(p).exists())
}
