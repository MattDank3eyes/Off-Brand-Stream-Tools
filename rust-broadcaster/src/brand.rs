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

/// KWin reads the title-bar icon from the desktop file that matches the Wayland
/// app id. An AppImage that is not installed has no system desktop file, so the
/// file is written into this user's data directory before the window opens.
pub fn install_user_desktop() -> std::path::PathBuf {
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".local/share")))
        .unwrap_or_else(|| std::path::PathBuf::from(".local/share"));
    let path = install_user_desktop_at(&data);
    // The portal names the requester from this desktop file. Without it, KDE
    // shows the parent process, which is not Off-Brand Studio.
    std::env::set_var("GIO_LAUNCHED_DESKTOP_FILE", &path);
    std::env::set_var("GIO_LAUNCHED_DESKTOP_FILE_PID", std::process::id().to_string());
    path
}

pub fn install_user_desktop_at(data: &std::path::Path) -> std::path::PathBuf {
    let apps = data.join("applications");
    let icon_dir = data.join("icons/hicolor/256x256/apps");
    let icon_path = icon_dir.join("obst-studio.png");
    let _ = std::fs::create_dir_all(&apps);
    let _ = std::fs::create_dir_all(&icon_dir);
    let _ = std::fs::write(&icon_path, PNG);
    let desktop = format!(
        "[Desktop Entry]\nType=Application\nName=Off-Brand Studio\nComment=Off-Brand Stream Tools broadcaster\nExec=obst-studio\nIcon={}\nStartupWMClass={app}\nCategories=AudioVideo;\nTerminal=false\n",
        icon_path.display(),
        app = APP_ID,
    );
    let desktop_path = apps.join("obst-studio.desktop");
    let _ = std::fs::write(&desktop_path, desktop);
    desktop_path
}

pub fn window_icon() -> egui::IconData {
    let mark = mark();
    egui::IconData {
        rgba: mark.rgba.clone(),
        width: mark.px,
        height: mark.px,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_user_desktop_file_matches_the_wayland_app_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = install_user_desktop_at(dir.path());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("StartupWMClass=obst-studio"));
        assert!(text.contains("Icon="));
        assert!(dir.path().join("icons/hicolor/256x256/apps/obst-studio.png").is_file());
    }
}
