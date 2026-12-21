//! OBSTcut editor. Served from the bundled files on loopback.
//! Opening it does not start, stop, or share the encoder.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

pub fn editor_root() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("vendor/obstcut/desktop"),
        PathBuf::from("../vendor/obstcut/desktop"),
        PathBuf::from("/usr/share/obstcut"),
    ];
    candidates.into_iter().find(|p| p.join("index.html").is_file())
}

pub fn open_editor() -> Result<String, String> {
    let root = editor_root().ok_or_else(|| "OBSTcut files are not next to this build.".to_string())?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));
    thread::spawn(move || serve(listener, root, stop));
    let url = format!("http://127.0.0.1:{port}/index.html");
    std::process::Command::new("xdg-open")
        .arg(&url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(url)
}

fn serve(listener: TcpListener, root: PathBuf, stop: Arc<AtomicBool>) {
    let _ = listener.set_nonblocking(true);
    let started = std::time::Instant::now();
    while !stop.load(Ordering::SeqCst) && started.elapsed() < std::time::Duration::from_secs(60 * 60) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("/");
                let hit = resolve_editor_file(&root, path);
                match hit {
                    Some((file, mime)) => {
                        if let Ok(bytes) = fs::read(&file) {
                            let header = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Embedder-Policy: require-corp\r\nCross-Origin-Resource-Policy: same-origin\r\nConnection: close\r\n\r\n",
                                bytes.len()
                            );
                            let _ = stream.write_all(header.as_bytes());
                            let _ = stream.write_all(&bytes);
                        }
                    }
                    None => {
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => break,
        }
    }
}

pub fn resolve_editor_file(root: &Path, pathname: &str) -> Option<(PathBuf, &'static str)> {
    let mut rel = pathname.trim_start_matches('/').split('?').next().unwrap_or("");
    if rel.contains("..") || rel.contains('\0') {
        return None;
    }
    if rel.is_empty() || rel.ends_with('/') {
        rel = "index.html";
    }
    let file = root.join(rel);
    let file = if file.is_file() { file } else { root.join("index.html") };
    if !file.is_file() {
        return None;
    }
    let mime = match file.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    };
    Some((file, mime))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_rejects_parent_paths() {
        let root = PathBuf::from("/tmp/obstcut-root");
        assert!(resolve_editor_file(&root, "/../etc/passwd").is_none());
    }
}
