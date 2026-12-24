//! Game-hook frames. Same socket and magics as the 0.2.48 broadcaster.
//! OpenGL uses OBGC. Vulkan uses OBGH / OBGS / OBGD. A missing frame falls
//! through to the window portal, then a screen crop.

use std::io::Read;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::frames::{bgra_to_rgba, FrameSlot, Picture};

pub const HOOK_SOCKET: &str = "/tmp/ob-game-hook.sock";

pub fn listen(slot: FrameSlot, stop: Arc<AtomicBool>) {
    #[cfg(not(unix))]
    {
        let _ = (slot, stop);
        return;
    }
    #[cfg(unix)]
    {
    let _ = std::fs::remove_file(HOOK_SOCKET);
    let Ok(listener) = UnixListener::bind(HOOK_SOCKET) else { return };
    let _ = listener.set_nonblocking(true);
    thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => read_client(stream, &slot, &stop),
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(20));
                }
                Err(_) => break,
            }
        }
        let _ = std::fs::remove_file(HOOK_SOCKET);
    });
    }
}

#[cfg(unix)]
fn read_client(mut stream: UnixStream, slot: &FrameSlot, stop: &AtomicBool) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let mut pending = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    while !stop.load(Ordering::SeqCst) {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                pending.extend_from_slice(&buf[..n]);
                pending = consume(&pending, slot);
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock || err.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => break,
        }
    }
}

fn consume(buf: &[u8], slot: &FrameSlot) -> Vec<u8> {
    let mut rest = buf;
    while rest.len() >= 28 {
        let Some(at) = find_magic(rest) else {
            return rest[rest.len().saturating_sub(3)..].to_vec();
        };
        rest = &rest[at..];
        if rest.starts_with(b"OBGH") {
            if rest.len() < 8 {
                break;
            }
            let name_len = u32::from_le_bytes(rest[4..8].try_into().unwrap()) as usize;
            if rest.len() < 8 + name_len {
                break;
            }
            rest = &rest[8 + name_len..];
            continue;
        }
        if rest.starts_with(b"OBGD") {
            if rest.len() < 24 {
                break;
            }
            rest = &rest[24..];
            continue;
        }
        if !(rest.starts_with(b"OBGC") || rest.starts_with(b"OBGS")) {
            rest = &rest[4..];
            continue;
        }
        let width = u32::from_le_bytes(rest[4..8].try_into().unwrap());
        let height = u32::from_le_bytes(rest[8..12].try_into().unwrap());
        let stride = u32::from_le_bytes(rest[12..16].try_into().unwrap());
        if width < 2 || height < 2 || width > 3840 || height > 2160 || stride < width * 4 {
            rest = &rest[4..];
            continue;
        }
        let need = 28 + (stride * height) as usize;
        if rest.len() < need {
            break;
        }
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            let row = 28 + (y * stride) as usize;
            rgba.extend_from_slice(&rest[row..row + (width * 4) as usize]);
        }
        // Hook pixels are BGRA.
        slot.put(Picture::new(width, height, bgra_to_rgba(&rgba)));
        rest = &rest[need..];
    }
    rest.to_vec()
}

fn find_magic(buf: &[u8]) -> Option<usize> {
    [b"OBGC".as_slice(), b"OBGS", b"OBGH", b"OBGD"]
        .iter()
        .filter_map(|m| buf.windows(4).position(|w| w == *m))
        .min()
}

pub fn hook_library_present() -> bool {
    Path::new("desktop/broadcast/libob-game-hook.so").exists()
        || Path::new("../desktop/broadcast/libob-game-hook.so").exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_one_opengl_hook_frame() {
        let slot = FrameSlot::default();
        let w = 2u32;
        let h = 2u32;
        let stride = 8u32;
        let mut msg = Vec::new();
        msg.extend_from_slice(b"OBGC");
        msg.extend_from_slice(&w.to_le_bytes());
        msg.extend_from_slice(&h.to_le_bytes());
        msg.extend_from_slice(&stride.to_le_bytes());
        msg.extend_from_slice(&0u32.to_le_bytes());
        msg.extend_from_slice(&0u64.to_le_bytes());
        msg.extend_from_slice(&[10, 20, 30, 255, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255]);
        let rest = consume(&msg, &slot);
        assert!(rest.is_empty());
        let pic = slot.latest().expect("frame");
        assert_eq!(pic.width, 2);
        // BGRA 10,20,30 becomes RGBA 30,20,10
        assert_eq!(&pic.rgba[0..4], &[30, 20, 10, 255]);
    }
}
