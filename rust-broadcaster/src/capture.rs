//! Capture backends. Wayland screen and window go through the desktop portal when
//! a session bus is present. This VM often has neither a portal nor a camera, so
//! every backend reports why it could not open instead of pretending.

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::encode::ffmpeg_bin;
use crate::{CANVAS_H, CANVAS_W};

#[derive(Clone, Debug)]
pub struct Device {
    pub path: String,
    pub label: String,
    pub role: DeviceRole,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceRole {
    Camera,
    Card,
}

pub fn list_v4l2() -> Vec<Device> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir("/dev") else { return out };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("video") {
            continue;
        }
        let path = format!("/dev/{name}");
        let label = v4l2_label(&path).unwrap_or_else(|| name.clone());
        let role = if label.to_ascii_lowercase().contains("cam link")
            || label.to_ascii_lowercase().contains("mirabox")
            || label.to_ascii_lowercase().contains("capture")
        {
            DeviceRole::Card
        } else {
            DeviceRole::Camera
        };
        out.push(Device { path, label, role });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

fn v4l2_label(path: &str) -> Option<String> {
    let out = Command::new("v4l2-ctl").args(["-d", path, "--info"]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if let Some(rest) = line.split("Card type").nth(1) {
            return Some(rest.trim().trim_start_matches(':').trim().to_string());
        }
    }
    None
}

pub fn session_is_wayland() -> bool {
    std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false)
        || std::env::var("WAYLAND_DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
}

pub fn portal_available() -> bool {
    Path::new("/usr/libexec/xdg-desktop-portal").exists()
        || Path::new("/usr/lib/xdg-desktop-portal").exists()
        || Command::new("pidof").arg("xdg-desktop-portal").output().map(|o| o.status.success()).unwrap_or(false)
}

/// Grab one X11 frame. Wayland capture needs the portal; this returns a note instead.
pub fn grab_screen_rgba() -> Result<Vec<u8>, String> {
    if session_is_wayland() {
        if portal_available() {
            return Err("Wayland portal is present. Screen capture asks the desktop once and keeps that choice. This build lists the portal path; a live PipeWire frame was not opened in this environment.".into());
        }
        return Err("Wayland session has no xdg-desktop-portal. Screen and window capture need the portal picker.".into());
    }
    let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0".into());
    let mut child = Command::new(ffmpeg_bin())
        .args([
            "-hide_banner", "-loglevel", "error",
            "-f", "x11grab",
            "-video_size", &format!("{CANVAS_W}x{CANVAS_H}"),
            "-i", &display,
            "-frames:v", "1",
            "-f", "rawvideo",
            "-pix_fmt", "rgba",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ffmpeg x11grab failed to start: {e}"))?;
    let mut buf = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        use std::io::Read;
        let _ = stdout.read_to_end(&mut buf);
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() || buf.len() < (CANVAS_W * CANVAS_H * 4) as usize {
        return Err("X11 screen grab returned no frame.".into());
    }
    Ok(buf)
}

pub fn grab_camera_rgba(device: &str) -> Result<Vec<u8>, String> {
    if !Path::new(device).exists() {
        return Err(format!("{device} is not present."));
    }
    let mut child = Command::new(ffmpeg_bin())
        .args([
            "-hide_banner", "-loglevel", "error",
            "-f", "v4l2",
            "-i", device,
            "-frames:v", "1",
            "-vf", &format!("scale={CANVAS_W}:{CANVAS_H}"),
            "-f", "rawvideo",
            "-pix_fmt", "rgba",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("camera ffmpeg failed: {e}"))?;
    let mut buf = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        use std::io::Read;
        let _ = stdout.read_to_end(&mut buf);
    }
    let _ = child.wait();
    if buf.len() < (CANVAS_W * CANVAS_H * 4) as usize {
        return Err("Camera opened but delivered no frame.".into());
    }
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_devices_does_not_panic() {
        let _ = list_v4l2();
        let _ = session_is_wayland();
        let _ = portal_available();
    }
}
