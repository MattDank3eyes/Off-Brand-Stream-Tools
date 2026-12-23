//! Managed Cloudflare quick tunnel for remote MCP clients.
//! The child is killed on toggle-off and on studio shutdown. Tokens stay out of logs.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

pub const MISSING_NOTE: &str = "cloudflared is not installed. The local bot link still works.";

pub struct CloudTunnel {
    child: Child,
    url: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
    readers: Vec<JoinHandle<()>>,
}

impl CloudTunnel {
    pub fn start(port: u16) -> Result<Self, String> {
        let bin = find_cloudflared().ok_or_else(|| MISSING_NOTE.to_string())?;
        Self::start_with(&bin, port)
    }

    pub fn start_with(bin: &Path, port: u16) -> Result<Self, String> {
        let mut command = Command::new(bin);
        command
            .arg("tunnel")
            .arg("--url")
            .arg(format!("http://127.0.0.1:{port}"))
            .arg("--no-autoupdate")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("Could not start cloudflared: {err}"))?;
        let url = Arc::new(Mutex::new(None));
        let stop = Arc::new(AtomicBool::new(false));
        let mut readers = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            readers.push(spawn_reader(
                "obst-cloud-out",
                stdout,
                url.clone(),
                stop.clone(),
            ));
        }
        if let Some(stderr) = child.stderr.take() {
            readers.push(spawn_reader(
                "obst-cloud-err",
                stderr,
                url.clone(),
                stop.clone(),
            ));
        }
        Ok(Self {
            child,
            url,
            stop,
            readers,
        })
    }

    pub fn https_base(&self) -> Option<String> {
        self.url.lock().clone()
    }

    pub fn finished(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(Some(_)))
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        kill_child(&mut self.child);
        let started = Instant::now();
        for reader in self.readers.drain(..) {
            while !reader.is_finished() && started.elapsed() < Duration::from_millis(200) {
                thread::sleep(Duration::from_millis(5));
            }
        }
        *self.url.lock() = None;
    }
}

impl Drop for CloudTunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn find_cloudflared() -> Option<PathBuf> {
    if let Some(path) = find_on_path("cloudflared") {
        return Some(path);
    }
    let home = std::env::var_os("HOME")?;
    let local = PathBuf::from(home).join(".local/bin/cloudflared");
    if is_executable(&local) {
        Some(local)
    } else {
        None
    }
}

pub fn parse_trycloudflare_url(text: &str) -> Option<String> {
    for raw in text.split_whitespace() {
        let trimmed = raw.trim_matches(|ch: char| {
            matches!(ch, '|' | '"' | '\'' | ',' | ';' | ')' | '(' | '<' | '>')
        });
        let Some(rest) = trimmed.strip_prefix("https://") else {
            continue;
        };
        let host = rest.split('/').next().unwrap_or(rest);
        if host.ends_with(".trycloudflare.com") && host.len() > ".trycloudflare.com".len() {
            return Some(format!("https://{host}"));
        }
    }
    None
}

fn spawn_reader<R: std::io::Read + Send + 'static>(
    name: &str,
    stream: R,
    url: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::Builder::new()
        .name(name.into())
        .spawn(move || read_tunnel_output(stream, &url, &stop))
        .unwrap_or_else(|_| thread::spawn(|| {}))
}

fn read_tunnel_output<R: std::io::Read>(stream: R, url: &Mutex<Option<String>>, stop: &AtomicBool) {
    let reader = BufReader::new(stream);
    for line in reader.lines() {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let Ok(line) = line else {
            break;
        };
        if url.lock().is_some() {
            continue;
        }
        if let Some(found) = parse_trycloudflare_url(&line) {
            *url.lock() = Some(found);
        }
    }
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{name}.exe"));
            if is_executable(&exe) {
                return Some(exe);
            }
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .map(|meta| meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn kill_child(child: &mut Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGTERM);
        }
    }
    let started = Instant::now();
    while started.elapsed() < Duration::from_millis(250) {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_trycloudflare_url_from_cloudflared_stderr() {
        let line = "2026-12-23T08:00:00Z INF |  https://random-words-here.trycloudflare.com                                  |";
        assert_eq!(
            parse_trycloudflare_url(line).as_deref(),
            Some("https://random-words-here.trycloudflare.com")
        );
        assert!(parse_trycloudflare_url("INF starting tunnel").is_none());
        assert!(parse_trycloudflare_url("https://example.com").is_none());
    }

    #[test]
    fn missing_cloudflared_is_a_note_not_a_crash() {
        if find_cloudflared().is_none() {
            match CloudTunnel::start(47832) {
                Ok(_) => panic!("cloudflared started even though it is missing"),
                Err(err) => {
                    assert!(err.contains("cloudflared is not installed"));
                    assert!(err.contains("local bot link still works"));
                }
            }
        }
        assert!(!MISSING_NOTE.is_empty());
    }

    #[test]
    fn tunnel_stop_returns_quickly_when_the_child_is_missing() {
        let started = Instant::now();
        let result = CloudTunnel::start_with(Path::new("/no/such/cloudflared"), 47832);
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
