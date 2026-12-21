//! Latest captured pictures, shared by preview and the one encode.

use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;

use crate::{CANVAS_H, CANVAS_W};

#[derive(Clone)]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub at: Instant,
}

impl Picture {
    pub fn new(width: u32, height: u32, rgba: Vec<u8>) -> Self {
        Self { width, height, rgba, at: Instant::now() }
    }

    pub fn scaled_canvas(&self) -> Vec<u8> {
        scale_rgba(&self.rgba, self.width, self.height, CANVAS_W, CANVAS_H)
    }
}

#[derive(Clone, Default)]
pub struct FrameSlot {
    inner: Arc<Mutex<Option<Picture>>>,
}

impl FrameSlot {
    pub fn put(&self, picture: Picture) {
        *self.inner.lock() = Some(picture);
    }

    pub fn latest(&self) -> Option<Picture> {
        self.inner.lock().clone()
    }

    pub fn clear(&self) {
        *self.inner.lock() = None;
    }

    pub fn age_ms(&self) -> Option<u128> {
        self.inner.lock().as_ref().map(|p| p.at.elapsed().as_millis())
    }
}

pub fn scale_rgba(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32) -> Vec<u8> {
    let mut out = vec![0u8; (dw * dh * 4) as usize];
    if sw == 0 || sh == 0 || src.len() < (sw * sh * 4) as usize {
        return out;
    }
    for y in 0..dh {
        let sy = y * sh / dh;
        for x in 0..dw {
            let sx = x * sw / dw;
            let si = ((sy * sw + sx) * 4) as usize;
            let di = ((y * dw + x) * 4) as usize;
            out[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
    out
}

pub fn bgra_to_rgba(src: &[u8]) -> Vec<u8> {
    let mut out = src.to_vec();
    for px in out.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    out
}
