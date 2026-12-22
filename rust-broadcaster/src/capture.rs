//! Capture backends. Camera and capture card come from V4L2. X11 uses x11grab.
//! Wayland screen and window go through the desktop portal and PipeWire.

use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::encode::ffmpeg_bin;
use crate::frames::{FrameSlot, Picture};
use crate::portal::{self, CastKind};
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
    #[cfg(not(target_os = "linux"))]
    {
        return Vec::new();
    }
    #[cfg(target_os = "linux")]
    {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir("/sys/class/video4linux") else {
        return list_dev_nodes();
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("video") {
            continue;
        }
        let path = format!("/dev/{name}");
        if !Path::new(&path).exists() {
            continue;
        }
        let label = fs::read_to_string(format!("/sys/class/video4linux/{name}/name"))
            .unwrap_or_else(|_| name.clone())
            .trim()
            .to_string();
        let lower = label.to_ascii_lowercase();
        let role = if lower.contains("cam link") || lower.contains("mirabox") || lower.contains("capture") {
            DeviceRole::Card
        } else {
            DeviceRole::Camera
        };
        out.push(Device { path, label, role });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
    }
}

fn list_dev_nodes() -> Vec<Device> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir("/dev") else { return out };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("video") {
            out.push(Device { path: format!("/dev/{name}"), label: name, role: DeviceRole::Camera });
        }
    }
    out
}

pub fn session_is_wayland() -> bool {
    std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false)
        || std::env::var("WAYLAND_DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
}

pub fn preferred_camera() -> Option<Device> {
    let devices = list_v4l2();
    devices
        .iter()
        .find(|d| d.label.to_ascii_lowercase().contains("c920") || d.role == DeviceRole::Camera)
        .cloned()
        .or_else(|| devices.first().cloned())
}

/// Keep reading raw frames from ffmpeg until stop is set.
pub fn pump_ffmpeg(args: Vec<String>, width: u32, height: u32, slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<(), String> {
    let mut child = Command::new(ffmpeg_bin())
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("capture ffmpeg failed: {e}"))?;
    let mut stdout = child.stdout.take().ok_or_else(|| "capture stdout missing".to_string())?;
    let frame_len = (width * height * 4) as usize;
    thread::spawn(move || {
        let mut buf = vec![0u8; frame_len];
        while !stop.load(Ordering::SeqCst) {
            if stdout.read_exact(&mut buf).is_err() {
                break;
            }
            slot.put(Picture::new(width, height, buf.clone()));
        }
        let _ = child.kill();
        let _ = child.wait();
    });
    Ok(())
}

pub fn start_v4l2(device: &str, slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<(), String> {
    if !Path::new(device).exists() {
        return Err(format!("{device} is not present."));
    }
    // C920-style webcams deliver MJPEG. Ask for 1280x720 and let ffmpeg decode to RGBA.
    let args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "v4l2".into(),
        "-input_format".into(),
        "mjpeg".into(),
        "-video_size".into(),
        "1280x720".into(),
        "-framerate".into(),
        "30".into(),
        "-i".into(),
        device.into(),
        "-vf".into(),
        format!("scale={CANVAS_W}:{CANVAS_H}"),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "pipe:1".into(),
    ];
    if pump_ffmpeg(args, CANVAS_W, CANVAS_H, slot.clone(), stop.clone()).is_ok() {
        // Give the device a moment. If MJPEG is refused, the reader just never fills the slot
        // and the caller can fall back. Start a YUYV fallback watcher.
        let slot2 = slot;
        let stop2 = stop;
        let device = device.to_string();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(800));
            if slot2.latest().is_none() && !stop2.load(Ordering::SeqCst) {
                let args = vec![
                    "-hide_banner".into(), "-loglevel".into(), "error".into(),
                    "-f".into(), "v4l2".into(),
                    "-i".into(), device,
                    "-vf".into(), format!("scale={CANVAS_W}:{CANVAS_H}"),
                    "-f".into(), "rawvideo".into(), "-pix_fmt".into(), "rgba".into(),
                    "pipe:1".into(),
                ];
                let _ = pump_ffmpeg(args, CANVAS_W, CANVAS_H, slot2, stop2);
            }
        });
        return Ok(());
    }
    Err("Could not open the V4L2 device.".into())
}

/// Generated frames through the same ffmpeg rawvideo pipe the V4L2 camera uses.
/// This exercises the capture slot when the machine has no webcam and no v4l2loopback.
pub fn start_generated(slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<(), String> {
    let mut args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-re".into(),
    ];
    if let Ok(path) = std::env::var("OBST_TEST_CAMERA_FILE") {
        if !path.is_empty() && Path::new(&path).exists() {
            let image = path.to_ascii_lowercase().ends_with(".png")
                || path.to_ascii_lowercase().ends_with(".jpg")
                || path.to_ascii_lowercase().ends_with(".jpeg")
                || path.to_ascii_lowercase().ends_with(".webp");
            if image {
                args.extend(["-loop".into(), "1".into()]);
            } else {
                args.extend(["-stream_loop".into(), "-1".into()]);
            }
            args.extend([
                "-i".into(),
                path,
                "-vf".into(),
                format!("scale={CANVAS_W}:{CANVAS_H}:force_original_aspect_ratio=decrease,pad={CANVAS_W}:{CANVAS_H}:(ow-iw)/2:(oh-ih)/2"),
                "-r".into(),
                "30".into(),
            ]);
        }
    }
    if args.len() == 4 {
        args.extend([
            "-f".into(),
            "lavfi".into(),
            "-i".into(),
            format!("testsrc2=size={CANVAS_W}x{CANVAS_H}:rate=30"),
        ]);
    }
    args.extend([
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "pipe:1".into(),
    ]);
    pump_ffmpeg(args, CANVAS_W, CANVAS_H, slot, stop)
}

pub fn start_x11(slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<(), String> {
    let display = std::env::var("DISPLAY").map_err(|_| "DISPLAY is not set.".to_string())?;
    let args = vec![
        "-hide_banner".into(), "-loglevel".into(), "error".into(),
        "-f".into(), "x11grab".into(),
        "-video_size".into(), format!("{CANVAS_W}x{CANVAS_H}"),
        "-framerate".into(), "30".into(),
        "-i".into(), display,
        "-f".into(), "rawvideo".into(), "-pix_fmt".into(), "rgba".into(),
        "pipe:1".into(),
    ];
    pump_ffmpeg(args, CANVAS_W, CANVAS_H, slot, stop)
}

pub fn start_desktop_screen(slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "gdigrab".into(),
        "-framerate".into(),
        "30".into(),
        "-i".into(),
        "desktop".into(),
        "-vf".into(),
        format!("scale={CANVAS_W}:{CANVAS_H}"),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "pipe:1".into(),
    ];
    #[cfg(target_os = "macos")]
    let args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "avfoundation".into(),
        "-framerate".into(),
        "30".into(),
        "-i".into(),
        "1:none".into(),
        "-vf".into(),
        format!("scale={CANVAS_W}:{CANVAS_H}"),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "pipe:1".into(),
    ];
    #[cfg(target_os = "linux")]
    let args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "x11grab".into(),
        "-video_size".into(),
        format!("{CANVAS_W}x{CANVAS_H}"),
        "-framerate".into(),
        "30".into(),
        "-i".into(),
        std::env::var("DISPLAY").unwrap_or_else(|_| ":0".into()),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "pipe:1".into(),
    ];
    pump_ffmpeg(args, CANVAS_W, CANVAS_H, slot, stop)
}

pub fn start_screen(slot: FrameSlot, note: Arc<parking_lot::Mutex<String>>) -> Result<portal::CastHandle, String> {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = note;
        let stop = Arc::new(AtomicBool::new(false));
        start_desktop_screen(slot, stop.clone())?;
        return Ok(x11_handle(stop));
    }
    #[cfg(target_os = "linux")]
    if session_is_wayland() {
        return portal::start_screencast(CastKind::Screen, slot, note);
    }
    let stop = Arc::new(AtomicBool::new(false));
    start_x11(slot, stop.clone())?;
    Ok(x11_handle(stop))
}

pub fn start_window(slot: FrameSlot, note: Arc<parking_lot::Mutex<String>>) -> Result<portal::CastHandle, String> {
    #[cfg(not(target_os = "linux"))]
    {
        return start_screen(slot, note);
    }
    #[cfg(target_os = "linux")]
    if session_is_wayland() {
        return portal::start_screencast(CastKind::Window, slot, note);
    }
    let stop = Arc::new(AtomicBool::new(false));
    start_x11(slot, stop.clone())?;
    Ok(x11_handle(stop))
}

fn x11_handle(stop: Arc<AtomicBool>) -> portal::CastHandle {
    let stop_thread = stop.clone();
    let join = thread::spawn(move || {
        while !stop_thread.load(Ordering::SeqCst) {
            thread::sleep(std::time::Duration::from_millis(50));
        }
    });
    portal::CastHandle::from_thread(stop, join)
}

pub fn portal_available() -> bool {
    portal::portal_ready()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_devices_does_not_panic() {
        let _ = list_v4l2();
        let _ = session_is_wayland();
    }

    #[test]
    fn generated_source_fills_the_same_slot_as_v4l2() {
        let slot = FrameSlot::default();
        let stop = Arc::new(AtomicBool::new(false));
        start_generated(slot.clone(), stop.clone()).expect("generated source");
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_secs(4) {
            if slot.latest().is_some() {
                stop.store(true, Ordering::SeqCst);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        stop.store(true, Ordering::SeqCst);
        panic!("generated capture path produced no frame");
    }
}
