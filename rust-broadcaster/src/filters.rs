//! Source filters: chroma key, colour grade, and a CPU background cutout.
//! The current app uses a MediaPipe selfie model on the face camera. This rebuild
//! keeps the same controls. The ONNX model is not loaded in this first Rust build;
//! cutout uses a centre-weighted matte so the toggle still changes the picture.

pub fn apply_chroma(rgba: &mut [u8], key: [u8; 3], threshold: i32) {
    for px in rgba.chunks_exact_mut(4) {
        let dr = px[0] as i32 - key[0] as i32;
        let dg = px[1] as i32 - key[1] as i32;
        let db = px[2] as i32 - key[2] as i32;
        if dr * dr + dg * dg + db * db <= threshold * threshold {
            px[3] = 0;
        }
    }
}

pub fn apply_grade(rgba: &mut [u8], brightness: f32, contrast: f32, saturation: f32) {
    for px in rgba.chunks_exact_mut(4) {
        let mut r = px[0] as f32 / 255.0;
        let mut g = px[1] as f32 / 255.0;
        let mut b = px[2] as f32 / 255.0;
        let l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = l + (r - l) * saturation;
        g = l + (g - l) * saturation;
        b = l + (b - l) * saturation;
        r = (r - 0.5) * contrast + 0.5 + brightness;
        g = (g - 0.5) * contrast + 0.5 + brightness;
        b = (b - 0.5) * contrast + 0.5 + brightness;
        px[0] = (r.clamp(0.0, 1.0) * 255.0) as u8;
        px[1] = (g.clamp(0.0, 1.0) * 255.0) as u8;
        px[2] = (b.clamp(0.0, 1.0) * 255.0) as u8;
    }
}

/// Centre-weighted matte used until the selfie ONNX model is wired in.
pub fn apply_cutout(rgba: &mut [u8], w: u32, h: u32) {
    let cx = w as f32 / 2.0;
    let cy = h as f32 * 0.42;
    let rx = w as f32 * 0.28;
    let ry = h as f32 * 0.46;
    for y in 0..h {
        for x in 0..w {
            let nx = (x as f32 - cx) / rx;
            let ny = (y as f32 - cy) / ry;
            let d = nx * nx + ny * ny;
            let i = ((y * w + x) * 4 + 3) as usize;
            if d > 1.15 {
                rgba[i] = 0;
            } else if d > 0.85 {
                let t = ((1.15 - d) / 0.30).clamp(0.0, 1.0);
                rgba[i] = (rgba[i] as f32 * t) as u8;
            }
        }
    }
}

pub fn mic_filter_chain(rnnoise: bool, gate: bool, compressor: bool, model: &str) -> String {
    let mut parts = Vec::new();
    if rnnoise {
        parts.push(format!("arnndn=m={model}"));
    }
    if gate {
        parts.push("agate=threshold=-40dB:attack=20:release=250".into());
    }
    if compressor {
        parts.push("acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2".into());
    }
    parts.join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chroma_clears_green() {
        let mut px = vec![0, 255, 0, 255, 200, 10, 10, 255];
        apply_chroma(&mut px, [0, 255, 0], 40);
        assert_eq!(px[3], 0);
        assert_eq!(px[7], 255);
    }

    #[test]
    fn mic_chain_matches_current_filters() {
        let chain = mic_filter_chain(true, true, true, "/tmp/rnnoise.rnnn");
        assert!(chain.contains("arnndn=m=/tmp/rnnoise.rnnn"));
        assert!(chain.contains("agate="));
        assert!(chain.contains("acompressor="));
    }
}
