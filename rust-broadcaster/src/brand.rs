//! Off-Brand lightning mark. Embedded from the same PNG the desktop file uses.

use std::sync::OnceLock;

const PNG: &[u8] = include_bytes!("../../desktop/assets/icon.png");

/// Wayland app id. It matches `obst-studio.desktop`.
pub const APP_ID: &str = "obst-studio";

struct Mark {
    px: u32,
    rgba: Vec<u8>,
}

fn mark() -> &'static Mark {
    static MARK: OnceLock<Mark> = OnceLock::new();
    MARK.get_or_init(|| {
        let image = image::load_from_memory(PNG).expect("off-brand logo").into_rgba8();
        let px = image.width();
        Mark { px, rgba: image.into_raw() }
    })
}

pub fn icon_px() -> usize {
    mark().px as usize
}

pub fn icon_rgba() -> &'static [u8] {
    &mark().rgba
}

pub fn window_icon() -> egui::IconData {
    let mark = mark();
    egui::IconData {
        rgba: mark.rgba.clone(),
        width: mark.px,
        height: mark.px,
    }
}
