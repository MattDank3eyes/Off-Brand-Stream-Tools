//! Latest captured pictures, shared by preview and the one encode.
//! Pixel buffers are reference-counted so preview and encode do not copy a frame
//! just to read it.

use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;

use crate::{CANVAS_H, CANVAS_W};

#[derive(Clone)]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    pub rgba: Arc<Vec<u8>>,
    pub at: Instant,
}

impl Picture {
    pub fn new(width: u32, height: u32, rgba: Vec<u8>) -> Self {
        Self {
            width,
            height,
            rgba: Arc::new(rgba),
            at: Instant::now(),
        }
    }

    pub fn scaled_canvas(&self) -> Vec<u8> {
        scale_rgba(&self.rgba, self.width, self.height, CANVAS_W, CANVAS_H)
    }
}

#[derive(Clone, Default)]
pub struct FrameSlot {
    inner: Arc<Mutex<Option<Arc<Picture>>>>,
}

impl FrameSlot {
    pub fn put(&self, picture: Picture) {
        *self.inner.lock() = Some(Arc::new(picture));
    }

    pub fn latest(&self) -> Option<Arc<Picture>> {
        self.inner.lock().clone()
    }

    pub fn clear(&self) {
        *self.inner.lock() = None;
    }

    pub fn age_ms(&self) -> Option<u128> {
        self.inner
            .lock()
            .as_ref()
            .map(|p| p.at.elapsed().as_millis())
    }
}

pub fn scale_rgba(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32) -> Vec<u8> {
    let mut out = vec![0u8; (dw * dh * 4) as usize];
    if sw == 0 || sh == 0 || src.len() < (sw * sh * 4) as usize {
        return out;
    }
    if sw == dw && sh == dh {
        let n = out.len();
        out.copy_from_slice(&src[..n]);
        return out;
    }
    for y in 0..dh {
        let sy = y * sh / dh;
        let src_row = (sy * sw * 4) as usize;
        let dst_row = (y * dw * 4) as usize;
        for x in 0..dw {
            let sx = x * sw / dw;
            let si = src_row + (sx * 4) as usize;
            let di = dst_row + (x * 4) as usize;
            out[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
    out
}

/// Copy one PipeWire frame into tightly packed RGBA. BGRA and BGRx swap red and blue
/// in that same buffer instead of allocating a second copy.
pub fn pack_video_frame(
    src: &[u8],
    width: u32,
    height: u32,
    stride: usize,
    offset: usize,
    swap_rb: bool,
    opaque_alpha: bool,
) -> Option<Vec<u8>> {
    if width < 2 || height < 2 {
        return None;
    }
    let row = (width as usize).checked_mul(4)?;
    if stride < row {
        return None;
    }
    let mut out = vec![0u8; row * height as usize];
    for y in 0..height as usize {
        let start = offset.checked_add(y.checked_mul(stride)?)?;
        let end = start.checked_add(row)?;
        if end > src.len() {
            return None;
        }
        let dst = y * row;
        out[dst..dst + row].copy_from_slice(&src[start..end]);
    }
    if swap_rb || opaque_alpha {
        for px in out.chunks_exact_mut(4) {
            if swap_rb {
                px.swap(0, 2);
            }
            if opaque_alpha {
                px[3] = 255;
            }
        }
    }
    Some(out)
}

pub fn bgra_to_rgba(src: &[u8]) -> Vec<u8> {
    let mut out = src.to_vec();
    for px in out.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_bgra_swaps_channels_without_a_second_buffer_shape() {
        let src = [10u8, 20, 30, 255, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255];
        let out = pack_video_frame(&src, 2, 2, 8, 0, true, true).unwrap();
        assert_eq!(out.len(), 16);
        assert_eq!(&out[0..4], &[30, 20, 10, 255]);
        assert_eq!(&out[12..16], &[9, 8, 7, 255]);
    }
}
