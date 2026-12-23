//! Local relay: one publisher, N copies. A destination copy is a byte-for-byte
//! write of the same MPEG-TS. One destination failing does not stop the others.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use parking_lot::Mutex;

use crate::redact::redact;

#[derive(Clone, Debug)]
pub struct SinkFile {
    pub id: String,
    pub path: PathBuf,
}

pub struct Relay {
    pub dir: PathBuf,
    pub port: u16,
    stop: Arc<AtomicBool>,
    bytes: Arc<Mutex<u64>>,
    enabled: Arc<Mutex<Vec<String>>>,
    taps: Arc<Mutex<Vec<SyncSender<Vec<u8>>>>>,
    dropped: Arc<Mutex<u32>>,
    join: Option<JoinHandle<()>>,
}

impl Relay {
    pub fn start(dir: &Path, sink_ids: &[String]) -> anyhow::Result<Self> {
        fs::create_dir_all(dir)?;
        let listener = TcpListener::bind("127.0.0.1:0")?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let bytes = Arc::new(Mutex::new(0u64));
        let enabled = Arc::new(Mutex::new(sink_ids.to_vec()));
        let taps = Arc::new(Mutex::new(Vec::new()));
        let dropped = Arc::new(Mutex::new(0u32));
        let dir_buf = dir.to_path_buf();
        let stop_t = stop.clone();
        let bytes_t = bytes.clone();
        let enabled_t = enabled.clone();
        let taps_t = taps.clone();
        let dropped_t = dropped.clone();
        let join = thread::spawn(move || {
            run_relay(listener, dir_buf, stop_t, bytes_t, enabled_t, taps_t, dropped_t);
        });
        Ok(Self { dir: dir.to_path_buf(), port, stop, bytes, enabled, taps, dropped, join: Some(join) })
    }

    /// A destination copy of the same MPEG-TS. A slow or closed tap is dropped
    /// without stopping the other destinations.
    pub fn add_tap(&self) -> Receiver<Vec<u8>> {
        let (tx, rx) = mpsc::sync_channel(48);
        self.taps.lock().push(tx);
        rx
    }

    pub fn set_enabled(&self, ids: Vec<String>) {
        *self.enabled.lock() = ids;
    }

    pub fn publisher_bytes(&self) -> u64 {
        *self.bytes.lock()
    }

    pub fn dropped_chunks(&self) -> u32 {
        *self.dropped.lock()
    }

    pub fn stop(&mut self) {
        self.stop_with(false);
    }

    pub fn stop_bounded(&mut self) {
        self.stop_with(true);
    }

    fn stop_with(&mut self, bounded: bool) {
        self.stop.store(true, Ordering::SeqCst);
        // Unblock accept by connecting once.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Some(join) = self.join.take() {
            if bounded {
                join_bounded(join);
            } else {
                let _ = join.join();
            }
        }
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        if self.join.is_some() {
            self.stop();
        }
    }
}

fn join_bounded(join: JoinHandle<()>) {
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    while !join.is_finished() {
        if std::time::Instant::now() >= deadline {
            return;
        }
        thread::sleep(Duration::from_millis(20));
    }
    let _ = join.join();
}

fn run_relay(
    listener: TcpListener,
    dir: PathBuf,
    stop: Arc<AtomicBool>,
    bytes: Arc<Mutex<u64>>,
    enabled: Arc<Mutex<Vec<String>>>,
    taps: Arc<Mutex<Vec<SyncSender<Vec<u8>>>>>,
    dropped: Arc<Mutex<u32>>,
) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, addr)) => {
                if !addr.ip().is_loopback() {
                    continue;
                }
                let _ = stream.set_nonblocking(false);
                pump(stream, &dir, &stop, &bytes, &enabled, &taps, &dropped);
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break,
        }
    }
}

fn pump(
    mut stream: TcpStream,
    dir: &Path,
    stop: &AtomicBool,
    bytes: &Mutex<u64>,
    enabled: &Mutex<Vec<String>>,
    taps: &Mutex<Vec<SyncSender<Vec<u8>>>>,
    dropped: &Mutex<u32>,
) {
    let mut buf = [0u8; 32 * 1024];
    let mut files: Vec<(String, File)> = Vec::new();
    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                *bytes.lock() += n as u64;
                let ids = enabled.lock().clone();
                for id in ids {
                    if files.iter().all(|(have, _)| have != &id) {
                        let path = dir.join(format!("{id}.ts"));
                        if let Ok(file) = File::create(&path) {
                            files.push((id.clone(), file));
                        }
                    }
                    if let Some((_, file)) = files.iter_mut().find(|(have, _)| have == &id) {
                        if let Err(err) = file.write_all(&buf[..n]) {
                            eprintln!("{}", redact(&format!("sink {id} write failed: {err}")));
                        }
                    }
                }
                let chunk = buf[..n].to_vec();
                taps.lock().retain(|tap| match tap.try_send(chunk.clone()) {
                    Ok(()) => true,
                    Err(TrySendError::Full(_)) => {
                        *dropped.lock() += 1;
                        true
                    }
                    Err(TrySendError::Disconnected(_)) => false,
                });
            }
            Err(_) => break,
        }
    }
}

/// Connect as the encoder and push MPEG-TS bytes into the relay.
pub fn publish(port: u16, mut input: impl Read) -> anyhow::Result<u64> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))?;
    let mut buf = [0u8; 32 * 1024];
    let mut total = 0u64;
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        stream.write_all(&buf[..n])?;
        total += n as u64;
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::Instant;

    #[test]
    fn relay_fans_one_encode_to_two_sinks() {
        let dir = tempfile::tempdir().unwrap();
        let mut relay = Relay::start(dir.path(), &["kick".into(), "rumble".into()]).unwrap();
        let payload = vec![0x47u8; 4096];
        let port = relay.port;
        let handle = thread::spawn(move || publish(port, Cursor::new(payload)).unwrap());
        let start = Instant::now();
        while relay.publisher_bytes() < 4096 && start.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(20));
        }
        handle.join().unwrap();
        thread::sleep(Duration::from_millis(80));
        relay.stop();
        let kick = fs::read(dir.path().join("kick.ts")).unwrap();
        let rumble = fs::read(dir.path().join("rumble.ts")).unwrap();
        assert_eq!(kick, rumble);
        assert_eq!(kick.len(), 4096);
    }
}
