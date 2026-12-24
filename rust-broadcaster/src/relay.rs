//! Local relay: one publisher, N copies. A destination copy is a byte-for-byte
//! write of the same MPEG-TS. One destination failing does not stop the others.
//! A slow destination drops ahead to the next keyframe instead of a mid-packet chunk.

use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use parking_lot::Mutex;

use crate::redact::redact;

const TS: usize = 188;
const QUEUE_PACKETS: usize = 4096;

#[derive(Clone, Debug)]
pub struct SinkFile {
    pub id: String,
    pub path: PathBuf,
}

struct Tap {
    queue: VecDeque<Vec<u8>>,
    dropping: bool,
    closed: bool,
}

pub struct Relay {
    pub dir: PathBuf,
    pub port: u16,
    stop: Arc<AtomicBool>,
    bytes: Arc<Mutex<u64>>,
    enabled: Arc<Mutex<Vec<String>>>,
    taps: Arc<Mutex<Vec<Arc<Mutex<Tap>>>>>,
    dropped: Arc<Mutex<u32>>,
    join: Option<JoinHandle<()>>,
    tap_source: TapSource,
}

#[derive(Clone)]
pub struct TapSource {
    stop: Arc<AtomicBool>,
    taps: Arc<Mutex<Vec<Arc<Mutex<Tap>>>>>,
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
        let tap_source = TapSource {
            stop: stop.clone(),
            taps: taps.clone(),
        };
        Ok(Self {
            dir: dir.to_path_buf(),
            port,
            stop,
            bytes,
            enabled,
            taps,
            dropped,
            join: Some(join),
            tap_source,
        })
    }

    pub fn tap_source(&self) -> TapSource {
        self.tap_source.clone()
    }

    /// A destination copy of the same MPEG-TS. A slow or closed tap is dropped
    /// without stopping the other destinations.
    pub fn add_tap(&self) -> Receiver<Vec<u8>> {
        self.tap_source.add_tap()
    }
}

impl TapSource {
    pub fn add_tap(&self) -> Receiver<Vec<u8>> {
        let tap = Arc::new(Mutex::new(Tap {
            queue: VecDeque::new(),
            dropping: false,
            closed: false,
        }));
        let (tx, rx) = mpsc::sync_channel(8);
        let tap_r = tap.clone();
        let stop = self.stop.clone();
        thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let chunk = {
                    let mut tap = tap_r.lock();
                    tap.queue.pop_front()
                };
                match chunk {
                    Some(chunk) => {
                        if tx.send(chunk).is_err() {
                            tap_r.lock().closed = true;
                            return;
                        }
                    }
                    None => thread::sleep(Duration::from_millis(4)),
                }
            }
        });
        self.taps.lock().push(tap);
        rx
    }
}

impl Relay {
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
    taps: Arc<Mutex<Vec<Arc<Mutex<Tap>>>>>,
    dropped: Arc<Mutex<u32>>,
) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, addr)) => {
                if !addr.ip().is_loopback() {
                    continue;
                }
                let _ = stream.set_nonblocking(false);
                // A restarted encoder reconnects here. Taps stay open.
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
    taps: &Mutex<Vec<Arc<Mutex<Tap>>>>,
    dropped: &Mutex<u32>,
) {
    let mut buf = [0u8; 32 * 1024];
    let mut pending = Vec::new();
    let mut files: Vec<(String, File)> = Vec::new();
    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                *bytes.lock() += n as u64;
                pending.extend_from_slice(&buf[..n]);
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
                while pending.len() >= TS {
                    if pending[0] != 0x47 {
                        pending.remove(0);
                        continue;
                    }
                    let packet = pending[..TS].to_vec();
                    pending.drain(..TS);
                    fanout(&packet, taps, dropped);
                }
            }
            Err(_) => break,
        }
    }
}

fn fanout(packet: &[u8], taps: &Mutex<Vec<Arc<Mutex<Tap>>>>, dropped: &Mutex<u32>) {
    let key = random_access(packet);
    taps.lock().retain(|tap| {
        let mut tap = tap.lock();
        if tap.closed {
            return false;
        }
        if tap.dropping {
            if !key {
                *dropped.lock() += 1;
                return true;
            }
            tap.dropping = false;
            while tap.queue.len() >= QUEUE_PACKETS {
                tap.queue.pop_front();
                *dropped.lock() += 1;
            }
        }
        if tap.queue.len() >= QUEUE_PACKETS {
            tap.dropping = true;
            *dropped.lock() += 1;
            return true;
        }
        tap.queue.push_back(packet.to_vec());
        true
    });
}

pub fn random_access(packet: &[u8]) -> bool {
    if packet.len() < TS || packet[0] != 0x47 {
        return false;
    }
    let adaptation = (packet[3] >> 4) & 0x3;
    if adaptation == 0b10 || adaptation == 0b11 {
        let len = packet[4] as usize;
        if len > 0 {
            return packet[5] & 0x40 != 0;
        }
    }
    false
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

    fn packet(key: bool) -> Vec<u8> {
        let mut packet = vec![0u8; TS];
        packet[0] = 0x47;
        packet[3] = 0x30;
        packet[4] = 1;
        packet[5] = if key { 0x40 } else { 0x00 };
        packet
    }

    #[test]
    fn relay_fans_one_encode_to_two_sinks() {
        let dir = tempfile::tempdir().unwrap();
        let mut relay = Relay::start(dir.path(), &["kick".into(), "rumble".into()]).unwrap();
        let payload = packet(true).repeat(8);
        let port = relay.port;
        let handle = thread::spawn(move || publish(port, Cursor::new(payload)).unwrap());
        let start = Instant::now();
        while relay.publisher_bytes() < (TS * 8) as u64 && start.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(20));
        }
        handle.join().unwrap();
        thread::sleep(Duration::from_millis(80));
        relay.stop();
        let kick = fs::read(dir.path().join("kick.ts")).unwrap();
        let rumble = fs::read(dir.path().join("rumble.ts")).unwrap();
        assert_eq!(kick, rumble);
        assert_eq!(kick.len(), TS * 8);
    }

    #[test]
    fn overflow_drops_ahead_to_the_next_keyframe() {
        let mut tap = Tap {
            queue: VecDeque::new(),
            dropping: false,
            closed: false,
        };
        for _ in 0..QUEUE_PACKETS {
            tap.queue.push_back(packet(false));
        }
        let taps = Mutex::new(vec![Arc::new(Mutex::new(tap))]);
        let dropped = Mutex::new(0u32);
        fanout(&packet(false), &taps, &dropped);
        assert!(taps.lock()[0].lock().dropping);
        fanout(&packet(false), &taps, &dropped);
        fanout(&packet(true), &taps, &dropped);
        let binding = taps.lock();
        let after = binding[0].lock();
        assert!(!after.dropping);
        assert!(after.queue.len() <= QUEUE_PACKETS);
        assert!(random_access(after.queue.back().unwrap()));
        assert!(*dropped.lock() >= 2);
    }

    #[test]
    fn relay_accepts_a_second_publisher_after_the_first_ends() {
        let dir = tempfile::tempdir().unwrap();
        let mut relay = Relay::start(dir.path(), &[]).unwrap();
        let tap = relay.add_tap();
        let port = relay.port;
        publish(port, Cursor::new(packet(true))).unwrap();
        thread::sleep(Duration::from_millis(40));
        publish(port, Cursor::new(packet(true))).unwrap();
        let start = Instant::now();
        let mut got = 0;
        while got < 2 && start.elapsed() < Duration::from_secs(2) {
            if tap.recv_timeout(Duration::from_millis(50)).is_ok() {
                got += 1;
            }
        }
        relay.stop();
        assert_eq!(got, 2);
    }
}
