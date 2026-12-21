//! Source filters: chroma key and colour grade.
//! Background removal uses the MediaPipe selfie model, not a drawn matte.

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
