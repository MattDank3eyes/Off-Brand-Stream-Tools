
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};
use rustls::pki_types::ServerName;
use url::Url;

use crate::redact::redact;

#[derive(Clone, Debug)]
pub struct RtmpTarget {
    pub host: String,
    pub port: u16,
    pub tls: bool,
    pub app: String,
    pub stream_name: String,
    pub tc_url: String,
}

pub fn parse_rtmp_target(server_url: &str, stream_key: &str) -> anyhow::Result<RtmpTarget> {
    let url = Url::parse(server_url.trim()).map_err(|_| anyhow!("The stream URL must start with rtmp:// or rtmps://."))?;
    if url.scheme() != "rtmp" && url.scheme() != "rtmps" {
        bail!("The stream URL must start with rtmp:// or rtmps://.");
    }
    let key = stream_key.trim();
    if key.is_empty() || key.contains('\n') || key.contains('\r') {
        bail!("The stream key is empty.");
    }
    let host = url.host_str().unwrap_or("").to_string();
    if host.is_empty() {
        bail!("The stream URL host or port is not usable.");
    }
    let tls = url.scheme() == "rtmps";
    let port = url.port().unwrap_or(if tls { 443 } else { 1935 });
    let parts: Vec<String> = url
        .path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).map(|part| part.to_string()).collect())
        .unwrap_or_default();
    let app = parts.first().cloned().unwrap_or_else(|| "live".into());
    let mut stream_parts = parts.into_iter().skip(1).collect::<Vec<_>>();
    stream_parts.push(key.to_string());
    let stream_name = stream_parts.join("/");
    let host_port = if url.port().is_some() {
        format!("{host}:{port}")
    } else {
        host.clone()
    };
    Ok(RtmpTarget {
        host,
        port,
        tls,
        app: app.clone(),
        stream_name,
        tc_url: format!("{}://{host_port}/{app}", url.scheme()),
    })
}

pub fn publish_url(target: &RtmpTarget) -> String {
    let scheme = if target.tls { "rtmps" } else { "rtmp" };
    format!(
        "{scheme}://{}:{}/{}/{}",
        target.host, target.port, target.app, target.stream_name
    )
}

enum Transport {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl Transport {
    fn set_read_timeout(&self, timeout: Option<Duration>) -> std::io::Result<()> {
        match self {
            Self::Plain(sock) => sock.set_read_timeout(timeout),
            Self::Tls(sock) => sock.sock.set_read_timeout(timeout),
        }
    }
}

impl Read for Transport {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(sock) => sock.read(buf),
            Self::Tls(sock) => sock.read(buf),
        }
    }
}

impl Write for Transport {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(sock) => sock.write(buf),
            Self::Tls(sock) => sock.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(sock) => sock.flush(),
            Self::Tls(sock) => sock.flush(),
        }
    }
}

fn enable_keepalive(sock: &TcpStream) {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let fd = sock.as_raw_fd();
        let on: libc::c_int = 1;
        unsafe {
            libc::setsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_KEEPALIVE,
                &on as *const _ as *const libc::c_void,
                std::mem::size_of_val(&on) as libc::socklen_t,
            );
        }
    }
    #[cfg(not(unix))]
    {
        let _ = sock;
    }
}

fn connect(target: &RtmpTarget) -> anyhow::Result<Transport> {
    let addr = (target.host.as_str(), target.port)
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| anyhow!("The stream host did not resolve."))?;
    let sock = TcpStream::connect_timeout(&addr, Duration::from_secs(5))?;
    sock.set_nodelay(true)?;
    sock.set_read_timeout(Some(Duration::from_secs(8)))?;
    sock.set_write_timeout(Some(Duration::from_secs(8)))?;
    enable_keepalive(&sock);
    if !target.tls {
        return Ok(Transport::Plain(sock));
    }
    crate::tls::install();
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder_with_provider(rustls::crypto::aws_lc_rs::default_provider().into())
        .with_safe_default_protocol_versions()
        .map_err(|err| anyhow!("TLS setup failed: {err}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = ServerName::try_from(target.host.clone()).map_err(|_| anyhow!("The stream host is not a valid TLS name."))?;
    let conn = rustls::ClientConnection::new(Arc::new(config), name)?;
    let mut tls = rustls::StreamOwned::new(conn, sock);
    tls.flush()?;
    Ok(Transport::Tls(Box::new(tls)))
}

fn amf_string(value: &str) -> Vec<u8> {
    let body = value.as_bytes();
    let mut out = Vec::with_capacity(3 + body.len());
    out.push(0x02);
    out.extend_from_slice(&(body.len() as u16).to_be_bytes());
    out.extend_from_slice(body);
    out
}

fn amf_number(value: f64) -> Vec<u8> {
    let mut out = vec![0x00];
    out.extend_from_slice(&value.to_be_bytes());
    out
}

fn amf_null() -> Vec<u8> {
    vec![0x05]
}

fn amf_bool(value: bool) -> Vec<u8> {
    vec![0x01, if value { 1 } else { 0 }]
}

fn amf_object(pairs: &[(&str, Vec<u8>)]) -> Vec<u8> {
    let mut out = vec![0x03];
    for (key, val) in pairs {
        out.extend_from_slice(&(key.len() as u16).to_be_bytes());
        out.extend_from_slice(key.as_bytes());
        out.extend_from_slice(val);
    }
    out.extend_from_slice(&[0x00, 0x00, 0x09]);
    out
}

fn write_message(
    sock: &mut Transport,
    csid: u8,
    kind: u8,
    stream_id: u32,
    timestamp: u32,
    payload: &[u8],
    chunk_size: usize,
) -> anyhow::Result<()> {
    let extended = timestamp >= 0x00ff_ffff;
    let ts_field = if extended { 0x00ff_ffff } else { timestamp };
    let mut header = Vec::with_capacity(12);
    header.push(csid & 0x3f);
    header.push(((ts_field >> 16) & 0xff) as u8);
    header.push(((ts_field >> 8) & 0xff) as u8);
    header.push((ts_field & 0xff) as u8);
    header.push(((payload.len() >> 16) & 0xff) as u8);
    header.push(((payload.len() >> 8) & 0xff) as u8);
    header.push((payload.len() & 0xff) as u8);
    header.push(kind);
    header.extend_from_slice(&stream_id.to_le_bytes());
    if extended {
        header.extend_from_slice(&timestamp.to_be_bytes());
    }
    let first = payload.len().min(chunk_size);
    sock.write_all(&header)?;
    sock.write_all(&payload[..first])?;
    let mut sent = first;
    while sent < payload.len() {
        let n = (payload.len() - sent).min(chunk_size);
        sock.write_all(&[0xc0 | (csid & 0x3f)])?;
        sock.write_all(&payload[sent..sent + n])?;
        sent += n;
    }
    Ok(())
}

struct Reader {
    buf: Vec<u8>,
    chunk_size: usize,
    partial: std::collections::HashMap<u32, Partial>,
}

struct Partial {
    data: Vec<u8>,
    length: usize,
    kind: u8,
    stream_id: u32,
    timestamp: u32,
}

struct Message {
    kind: u8,
    payload: Vec<u8>,
}

impl Reader {
    fn new() -> Self {
        Self { buf: Vec::new(), chunk_size: 128, partial: std::collections::HashMap::new() }
    }

    fn push(&mut self, chunk: &[u8]) -> Vec<Message> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        loop {
            if self.buf.is_empty() {
                break;
            }
            let fmt = self.buf[0] >> 6;
            let csid_mark = self.buf[0] & 0x3f;
            let mut need = match fmt {
                0 => 12,
                1 => 8,
                2 => 4,
                _ => 1,
            };
            if csid_mark == 0 {
                need += 1;
            } else if csid_mark == 1 {
                need += 2;
            }
            if self.buf.len() < need {
                break;
            }
            let csid = if csid_mark == 0 {
                self.buf[1] as u32 + 64
            } else if csid_mark == 1 {
                u16::from_le_bytes([self.buf[1], self.buf[2]]) as u32 + 64
            } else {
                csid_mark as u32
            };
            let header_len = match fmt {
                0 => 11,
                1 => 7,
                2 => 3,
                _ => 0,
            };
            let header = &self.buf[need - header_len..need];
            let prev = self.partial.get(&csid);
            let timestamp = if header_len >= 3 {
                ((header[0] as u32) << 16) | ((header[1] as u32) << 8) | header[2] as u32
            } else {
                prev.map(|p| p.timestamp).unwrap_or(0)
            };
            let length = if header_len >= 6 {
                ((header[3] as usize) << 16) | ((header[4] as usize) << 8) | header[5] as usize
            } else {
                prev.map(|p| p.length).unwrap_or(0)
            };
            let kind = if header_len >= 7 { header[6] } else { prev.map(|p| p.kind).unwrap_or(0) };
            let stream_id = if header_len >= 11 {
                let Ok(bytes) = header[7..11].try_into() else {
                    break;
                };
                u32::from_le_bytes(bytes)
            } else {
                prev.map(|p| p.stream_id).unwrap_or(0)
            };
            let have = if fmt == 3 { prev.map(|p| p.data.len()).unwrap_or(0) } else { 0 };
            let want = length.saturating_sub(have);
            let take = want.min(self.chunk_size);
            if self.buf.len() < need + take {
                break;
            }
            let piece = self.buf[need..need + take].to_vec();
            self.buf.drain(..need + take);
            let mut data = if have > 0 {
                match self.partial.get(&csid) {
                    Some(prev) => prev.data.clone(),
                    None => Vec::new(),
                }
            } else {
                Vec::new()
            };
            data.extend_from_slice(&piece);
            if data.len() < length {
                self.partial.insert(csid, Partial { data, length, kind, stream_id, timestamp });
                continue;
            }
            self.partial.remove(&csid);
            if kind == 1 && data.len() >= 4 {
                if let Ok(bytes) = data[..4].try_into() {
                    let size = u32::from_be_bytes(bytes) as usize;
                    if size > 0 {
                        self.chunk_size = size;
                    }
                }
            }
            out.push(Message { kind, payload: data });
        }
        out
    }
}

fn read_some(sock: &mut Transport, reader: &mut Reader) -> anyhow::Result<Vec<Message>> {
    let mut buf = [0u8; 4096];
    match sock.read(&mut buf) {
        Ok(0) => bail!("The RTMP server closed the connection."),
        Ok(n) => Ok(reader.push(&buf[..n])),
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock || err.kind() == std::io::ErrorKind::TimedOut => Ok(Vec::new()),
        Err(err) => Err(err.into()),
    }
}

fn handshake(sock: &mut Transport, reader: &mut Reader) -> anyhow::Result<()> {
    let mut hello = vec![0u8; 1537];
    hello[0] = 3;
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut hello[9..]);
    sock.write_all(&hello)?;
    let mut got = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while got.len() < 1 + 1536 + 1536 {
        if Instant::now() > deadline {
            bail!("RTMP handshake timed out.");
        }
        let mut buf = [0u8; 2048];
        let n = sock.read(&mut buf)?;
        if n == 0 {
            bail!("The RTMP server closed during the handshake.");
        }
        got.extend_from_slice(&buf[..n]);
    }
    sock.write_all(&got[1..1 + 1536])?;
    if got.len() > 1 + 1536 + 1536 {
        let _ = reader.push(&got[1 + 1536 + 1536..]);
    }
    let mut set_chunk = Vec::new();
    set_chunk.extend_from_slice(&4096u32.to_be_bytes());
    write_message(sock, 2, 1, 0, 0, &set_chunk, 128)?;
    Ok(())
}

fn command_text(payload: &[u8]) -> String {
    String::from_utf8_lossy(payload).into_owned()
}

fn stream_id_from_result(payload: &[u8]) -> Option<u32> {
    let mut last = None;
    for i in 0..payload.len().saturating_sub(8) {
        if payload[i] != 0 {
            continue;
        }
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&payload[i + 1..i + 9]);
        let n = f64::from_be_bytes(bytes);
        if n > 0.0 && n < 100000.0 && n.fract() == 0.0 {
            last = Some(n as u32);
        }
    }
    last
}

fn reply_ping(sock: &mut Transport, payload: &[u8], chunk_size: usize) -> anyhow::Result<()> {
    if payload.len() < 6 {
        return Ok(());
    }
    let event = u16::from_be_bytes([payload[0], payload[1]]);
    if event != 6 {
        return Ok(());
    }
    let mut reply = vec![0x00, 0x07];
    reply.extend_from_slice(&payload[2..6]);
    write_message(sock, 2, 4, 0, 0, &reply, chunk_size)
}

pub fn publish_flv<R: Read>(target: &RtmpTarget, mut flv: R, stop: &Arc<AtomicBool>) -> anyhow::Result<()> {
    publish_flv_metered(target, &mut flv, stop, None)
}

pub fn publish_flv_metered<R: Read>(
    target: &RtmpTarget,
    flv: &mut R,
    stop: &Arc<AtomicBool>,
    meter: Option<&crate::congestion::Meter>,
) -> anyhow::Result<()> {
    let mut resume = FlvResume::default();
    publish_flv_resume(target, flv, stop, meter, &mut resume, false)
}

#[derive(Default)]
pub struct FlvResume {
    pub video_seq: Option<Vec<u8>>,
    pub audio_seq: Option<Vec<u8>>,
    pub last_timestamp: u32,
    pub timestamp_offset: u32,
    pub header_done: bool,
    pub flv_buf: Vec<u8>,
}

pub fn publish_flv_resume<R: Read>(
    target: &RtmpTarget,
    flv: &mut R,
    stop: &Arc<AtomicBool>,
    meter: Option<&crate::congestion::Meter>,
    resume: &mut FlvResume,
    resuming: bool,
) -> anyhow::Result<()> {
    let secrets = [target.stream_name.as_str(), target.tc_url.as_str()];
    let result = publish_inner(target, flv, stop, meter, resume, resuming);
    result.map_err(|err| anyhow!(redact_secrets(&err.to_string(), &secrets)))
}

fn redact_secrets(text: &str, secrets: &[&str]) -> String {
    let mut out = redact(text);
    for secret in secrets {
        if !secret.is_empty() {
            out = out.replace(secret, "••••");
        }
    }
    out
}

fn publish_inner<R: Read>(
    target: &RtmpTarget,
    flv: &mut R,
    stop: &Arc<AtomicBool>,
    meter: Option<&crate::congestion::Meter>,
    resume: &mut FlvResume,
    resuming: bool,
) -> anyhow::Result<()> {
    let mut sock = connect(target)?;
    let mut reader = Reader::new();
    handshake(&mut sock, &mut reader)?;
    let chunk_out = 4096usize;
    let connect = [
        amf_string("connect"),
        amf_number(1.0),
        amf_object(&[
            ("app", amf_string(&target.app)),
            ("tcUrl", amf_string(&target.tc_url)),
            ("fpad", amf_bool(false)),
            ("objectEncoding", amf_number(0.0)),
        ]),
    ]
    .concat();
    write_message(&mut sock, 3, 20, 0, 0, &connect, chunk_out)?;
    let create = [amf_string("createStream"), amf_number(2.0), amf_null()].concat();
    write_message(&mut sock, 3, 20, 0, 0, &create, chunk_out)?;

    let mut stream_id = 0u32;
    let mut results = 0u32;
    let deadline = Instant::now() + Duration::from_secs(8);
    while stream_id == 0 {
        if Instant::now() > deadline {
            bail!("RTMP copy did not connect.");
        }
        for msg in read_some(&mut sock, &mut reader)? {
            if msg.kind == 4 {
                reply_ping(&mut sock, &msg.payload, chunk_out)?;
            }
            if msg.kind != 20 {
                continue;
            }
            let text = command_text(&msg.payload);
            if text.contains("_error") {
                bail!("The RTMP server refused the publish.");
            }
            if text.contains("_result") {
                results += 1;
                if results >= 2 {
                    if let Some(id) = stream_id_from_result(&msg.payload) {
                        stream_id = id;
                    }
                }
            }
        }
    }
    let publish = [
        amf_string("publish"),
        amf_number(0.0),
        amf_null(),
        amf_string(&target.stream_name),
        amf_string("live"),
    ]
    .concat();
    write_message(&mut sock, 8, 20, stream_id, 0, &publish, chunk_out)?;

    let mut started = false;
    let deadline = Instant::now() + Duration::from_secs(8);
    while !started {
        if Instant::now() > deadline {
            bail!("The RTMP server did not start the publish.");
        }
        for msg in read_some(&mut sock, &mut reader)? {
            if msg.kind == 4 {
                reply_ping(&mut sock, &msg.payload, chunk_out)?;
            }
            let text = command_text(&msg.payload);
            if text.contains("Publish.Start") {
                started = true;
            }
            if text.contains("Publish.BadName") || text.contains("_error") {
                bail!("The RTMP server refused the stream name.");
            }
        }
    }

    sock.set_read_timeout(Some(Duration::from_millis(5)))?;
    let mut flv_buf = std::mem::take(&mut resume.flv_buf);
    let mut header_done = resume.header_done;
    let mut pending = [0u8; 16 * 1024];
    let mut last_timestamp = if resuming { 0 } else { resume.last_timestamp };
    let mut timestamp_offset = if resuming { 0 } else { resume.timestamp_offset };
    let mut wait_key = resuming;
    let mut headers_sent = !resuming;
    while !stop.load(Ordering::SeqCst) {
        let incoming = match read_some(&mut sock, &mut reader) {
            Ok(messages) => messages,
            Err(err) => {
                resume.header_done = header_done;
                resume.flv_buf = flv_buf;
                resume.last_timestamp = last_timestamp;
                resume.timestamp_offset = timestamp_offset;
                return Err(err);
            }
        };
        for msg in incoming {
            if msg.kind == 4 {
                reply_ping(&mut sock, &msg.payload, chunk_out)?;
            }
        }
        match flv.read(&mut pending) {
            Ok(0) => break,
            Ok(n) => flv_buf.extend_from_slice(&pending[..n]),
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock || err.kind() == std::io::ErrorKind::TimedOut => continue,
            Err(err) => {
                resume.header_done = header_done;
                resume.flv_buf = flv_buf;
                resume.last_timestamp = last_timestamp;
                resume.timestamp_offset = timestamp_offset;
                return Err(err.into());
            }
        }
        if let Some(meter) = meter {
            meter.note_buffer(flv_buf.len());
        }
        if !header_done {
            if flv_buf.len() < 9 {
                continue;
            }
            if &flv_buf[..3] != b"FLV" {
                resume.header_done = header_done;
                resume.flv_buf = flv_buf;
                bail!("The remux did not produce FLV.");
            }
            let Ok(offset_bytes) = flv_buf[5..9].try_into() else {
                resume.header_done = header_done;
                resume.flv_buf = flv_buf;
                bail!("The remux did not produce FLV.");
            };
            let skip = u32::from_be_bytes(offset_bytes) as usize + 4;
            if flv_buf.len() < skip {
                continue;
            }
            flv_buf.drain(..skip);
            header_done = true;
            resume.header_done = true;
        }
        while flv_buf.len() >= 15 {
            let size = ((flv_buf[1] as usize) << 16) | ((flv_buf[2] as usize) << 8) | flv_buf[3] as usize;
            if flv_buf.len() < 15 + size {
                break;
            }
            let kind = flv_buf[0];
            let timestamp = ((flv_buf[7] as u32) << 24)
                | ((flv_buf[4] as u32) << 16)
                | ((flv_buf[5] as u32) << 8)
                | flv_buf[6] as u32;
            if kind == 8 || kind == 9 || kind == 18 {
                let payload = flv_buf[11..11 + size].to_vec();
                cache_headers(kind, &payload, resume);
                if !headers_sent {
                    if let Some(header) = resume.video_seq.clone() {
                        if let Err(err) = write_message(&mut sock, 6, 9, stream_id, last_timestamp, &header, chunk_out) {
                            resume.header_done = header_done;
                            resume.flv_buf = flv_buf;
                            return Err(err);
                        }
                    }
                    if let Some(header) = resume.audio_seq.clone() {
                        if let Err(err) = write_message(&mut sock, 6, 8, stream_id, last_timestamp, &header, chunk_out) {
                            resume.header_done = header_done;
                            resume.flv_buf = flv_buf;
                            return Err(err);
                        }
                    }
                    headers_sent = true;
                }
                if wait_key && !is_video_keyframe(kind, &payload) {
                    flv_buf.drain(..15 + size);
                    continue;
                }
                if is_video_keyframe(kind, &payload) {
                    wait_key = false;
                }
                let stamp = crate::congestion::continue_timestamp(
                    last_timestamp,
                    timestamp,
                    &mut timestamp_offset,
                );
                let started = Instant::now();
                if let Err(err) = write_message(&mut sock, 6, kind, stream_id, stamp, &payload, chunk_out) {
                    resume.header_done = header_done;
                    resume.flv_buf = flv_buf;
                    resume.last_timestamp = last_timestamp;
                    resume.timestamp_offset = timestamp_offset;
                    return Err(err);
                }
                if let Some(meter) = meter {
                    meter.note_write(started, payload.len());
                }
                last_timestamp = stamp;
            }
            flv_buf.drain(..15 + size);
        }
        if let Some(meter) = meter {
            meter.note_buffer(flv_buf.len());
        }
    }
    resume.last_timestamp = last_timestamp;
    resume.timestamp_offset = timestamp_offset;
    resume.header_done = header_done;
    resume.flv_buf = flv_buf;
    let _ = sock.flush();
    Ok(())
}

fn cache_headers(kind: u8, payload: &[u8], resume: &mut FlvResume) {
    if kind == 9 && payload.len() > 1 && payload[0] & 0x0f == 7 && payload[1] == 0 {
        resume.video_seq = Some(payload.to_vec());
    }
    if kind == 8 && payload.len() > 1 && payload[0] >> 4 == 10 && payload[1] == 0 {
        resume.audio_seq = Some(payload.to_vec());
    }
}

pub fn is_video_keyframe(kind: u8, payload: &[u8]) -> bool {
    if kind != 9 || payload.is_empty() {
        return false;
    }
    let key = payload[0] >> 4 == 1;
    if payload[0] & 0x0f == 7 {
        return key && payload.get(1) == Some(&1);
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rtmp_and_rtmps_targets() {
        let plain = parse_rtmp_target("rtmp://127.0.0.1:1935/live", "local-key").unwrap();
        assert_eq!(plain.app, "live");
        assert_eq!(plain.stream_name, "local-key");
        assert!(!plain.tls);
        let secure = parse_rtmp_target("rtmps://live.example:443/app/extra", "abc").unwrap();
        assert!(secure.tls);
        assert_eq!(secure.stream_name, "extra/abc");
        assert!(parse_rtmp_target("https://example", "k").is_err());
        assert!(parse_rtmp_target("rtmp://127.0.0.1/live", "").is_err());
    }

    fn rtmp_header(fmt: u8, csid: u8, kind: u8, len: usize, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![(fmt << 6) | (csid & 0x3f)];
        if fmt == 0 {
            out.extend_from_slice(&[0, 0, 0]);
            out.push(((len >> 16) & 0xff) as u8);
            out.push(((len >> 8) & 0xff) as u8);
            out.push((len & 0xff) as u8);
            out.push(kind);
            out.extend_from_slice(&0u32.to_le_bytes());
        }
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn zero_chunk_size_does_not_stall_the_reader() {
        let mut reader = Reader::new();
        let mut set = rtmp_header(0, 2, 1, 4, &0u32.to_be_bytes());
        let ping = rtmp_header(0, 2, 4, 6, &[0, 6, 0, 0, 0, 1]);
        set.extend_from_slice(&ping);
        let messages = reader.push(&set);
        assert_eq!(reader.chunk_size, 128);
        assert!(messages.iter().any(|msg| msg.kind == 4));
    }

    #[test]
    fn extended_chunk_stream_ids_stay_apart() {
        let mut reader = Reader::new();
        let mut first = vec![0x00, 0x01];
        first.extend_from_slice(&[0, 0, 0, 0, 0, 4, 20]);
        first.extend_from_slice(&1u32.to_le_bytes());
        first.extend_from_slice(b"aaaa");
        let mut second = vec![0x00, 0x02];
        second.extend_from_slice(&[0, 0, 0, 0, 0, 4, 20]);
        second.extend_from_slice(&1u32.to_le_bytes());
        second.extend_from_slice(b"bbbb");
        let mut bytes = first;
        bytes.extend_from_slice(&second);
        let messages = reader.push(&bytes);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].payload, b"aaaa");
        assert_eq!(messages[1].payload, b"bbbb");
    }
}
