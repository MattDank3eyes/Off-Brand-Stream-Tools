use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::account::{platform_is_linked, StoredSession};
use crate::model::{ChatLine, Destination};

pub const CHAT_PLATFORMS: [&str; 6] = ["twitch", "kick", "youtube", "rumble", "x", "antislave"];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChatTarget {
    pub id: String,
    pub login: String,
    pub token: String,
    pub rumble_url: String,
}

#[derive(Clone)]
struct Seen {
    ids: HashSet<String>,
    order: VecDeque<String>,
    prints: HashMap<String, Instant>,
    seq: u64,
}

impl Default for Seen {
    fn default() -> Self {
        Self {
            ids: HashSet::new(),
            order: VecDeque::new(),
            prints: HashMap::new(),
            seq: 0,
        }
    }
}

#[derive(Clone, Default)]
pub struct ChatHub {
    lines: Arc<Mutex<Vec<ChatLine>>>,
    note: Arc<Mutex<String>>,
    stop: Arc<AtomicBool>,
    run: Arc<Mutex<Arc<AtomicBool>>>,
    seen: Arc<Mutex<Seen>>,
    enabled: Arc<Mutex<Vec<String>>>,
    connected: Arc<Mutex<HashMap<String, bool>>>,
    viewers: Arc<Mutex<HashMap<String, PlatformLive>>>,
    watch: Arc<Mutex<String>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PlatformLive {
    pub live: bool,
    pub count: u64,
}

impl ChatHub {
    pub fn start(origin: String, session: StoredSession, destinations: &[Destination]) -> Self {
        let hub = Self {
            lines: Arc::new(Mutex::new(Vec::new())),
            note: Arc::new(Mutex::new(String::new())),
            stop: Arc::new(AtomicBool::new(false)),
            run: Arc::new(Mutex::new(Arc::new(AtomicBool::new(false)))),
            seen: Arc::new(Mutex::new(Seen::default())),
            enabled: Arc::new(Mutex::new(Vec::new())),
            connected: Arc::new(Mutex::new(HashMap::new())),
            viewers: Arc::new(Mutex::new(HashMap::new())),
            watch: Arc::new(Mutex::new(String::new())),
        };
        hub.apply(&origin, &session, destinations);
        hub
    }

    pub fn apply(&self, origin: &str, session: &StoredSession, destinations: &[Destination]) {
        let enabled = enabled_chat_platforms(session, destinations);
        let sig = watch_sig(origin, session, &enabled);
        if *self.watch.lock() == sig {
            *self.enabled.lock() = enabled;
            return;
        }
        *self.watch.lock() = sig;
        *self.enabled.lock() = enabled.clone();
        self.connected.lock().clear();
        let next = Arc::new(AtomicBool::new(false));
        {
            let mut run = self.run.lock();
            run.store(true, Ordering::SeqCst);
            *run = next.clone();
        }
        if self.stop.load(Ordering::SeqCst) {
            return;
        }
        let targets = resolve_chat_targets(session);
        if !session.cookie.is_empty() {
            let hub = self.clone();
            let cookie = session.cookie.clone();
            let origin = origin.to_string();
            let run = next.clone();
            thread::spawn(move || hub.read_sse(&origin, &cookie, &run));
        }
        for target in targets {
            if !enabled.iter().any(|id| id == &target.id) {
                continue;
            }
            let hub = self.clone();
            let origin = origin.to_string();
            let run = next.clone();
            thread::spawn(move || hub.read_direct(target, &origin, &run));
        }
        if session.cookie.is_empty() && enabled.is_empty() {
            *self.note.lock() = "Sign in, or link a platform, to read live chat.".into();
        } else {
            self.refresh_note();
        }
    }

    pub fn push(&self, line: ChatLine) {
        if !self.accepts(&line) {
            return;
        }
        if !self.remember(&line) {
            return;
        }
        let mut lines = self.lines.lock();
        lines.push(line);
        if lines.len() > 80 {
            let extra = lines.len() - 80;
            lines.drain(0..extra);
        }
    }

    pub fn snapshot(&self) -> Vec<ChatLine> {
        let enabled = self.enabled.lock().clone();
        self.lines
            .lock()
            .iter()
            .filter(|line| platform_enabled(&enabled, &line.platform))
            .cloned()
            .collect()
    }

    pub fn note(&self) -> String {
        self.note.lock().clone()
    }

    pub fn linked_ids(&self) -> Vec<String> {
        self.enabled.lock().clone()
    }

    pub fn platform_live(&self, id: &str) -> PlatformLive {
        self.viewers
            .lock()
            .get(&platform_id(id))
            .cloned()
            .unwrap_or_default()
    }

    pub fn platform_pills(&self) -> Vec<(String, PlatformLive)> {
        CHAT_PLATFORMS
            .iter()
            .map(|id| (id.to_string(), self.platform_live(id)))
            .collect()
    }

    pub fn status(&self) -> String {
        let enabled = self.enabled.lock().clone();
        if enabled.is_empty() {
            return String::new();
        }
        let connected = self.connected.lock();
        let mut parts = Vec::new();
        for id in &enabled {
            let label = platform_label(id);
            if connected.get(id).copied().unwrap_or(false) {
                parts.push(format!("{label} connected"));
            } else {
                parts.push(format!("{label} waiting"));
            }
        }
        parts.join(" · ")
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.run.lock().store(true, Ordering::SeqCst);
    }

    fn accepts(&self, line: &ChatLine) -> bool {
        platform_enabled(&self.enabled.lock(), &line.platform)
    }

    fn remember(&self, line: &ChatLine) -> bool {
        let mut seen = self.seen.lock();
        remember_line(&mut seen, line)
    }

    fn hosted_delivering_kick(&self) -> bool {
        self.connected.lock().get("hosted").copied().unwrap_or(false)
    }

    fn mark(&self, id: &str, on: bool) {
        self.connected.lock().insert(id.to_string(), on);
        self.refresh_note();
    }

    fn refresh_note(&self) {
        let status = self.status();
        if !status.is_empty() {
            *self.note.lock() = status;
            return;
        }
        let current = self.note.lock().clone();
        *self.note.lock() = note_after_reconnect(&status, &current);
    }

    fn live(&self, run: &AtomicBool) -> bool {
        !self.stop.load(Ordering::SeqCst) && !run.load(Ordering::SeqCst)
    }

    fn wait_backoff(&self, run: &AtomicBool, attempt: u32) {
        let shift = attempt.min(5);
        let ms = (500u64 << shift).min(30_000);
        let steps = (ms / 50).max(1);
        for _ in 0..steps {
            if !self.live(run) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn read_sse(&self, origin: &str, cookie: &str, run: &AtomicBool) {
        crate::tls::install();
        let url = format!("{}/api/chat/stream", origin.trim_end_matches('/'));
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(8))
            .build();
        let mut attempt = 0u32;
        while self.live(run) {
            let res = agent
                .get(&url)
                .set("cookie", cookie)
                .set("accept", "text/event-stream")
                .call();
            let Ok(res) = res else {
                *self.note.lock() = "Hosted chat stream did not open.".into();
                self.wait_backoff(run, attempt);
                attempt = attempt.saturating_add(1);
                continue;
            };
            if res.status() != 200 {
                *self.note.lock() = format!("Hosted chat stream returned {}.", res.status());
                self.wait_backoff(run, attempt);
                attempt = attempt.saturating_add(1);
                continue;
            }
            attempt = 0;
            self.mark("hosted", true);
            self.refresh_note();
            let mut reader = BufReader::new(res.into_reader());
            let mut event = String::new();
            let mut data = String::new();
            loop {
                if !self.live(run) {
                    return;
                }
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let line = line.trim_end_matches(['\r', '\n']);
                        if line.is_empty() {
                            if !data.is_empty() {
                                self.ingest_sse(&event, &data);
                            }
                            event.clear();
                            data.clear();
                            continue;
                        }
                        if line.starts_with(':') {
                            continue;
                        }
                        if let Some(name) = sse_field(line, "event") {
                            event = name.to_string();
                        } else if let Some(chunk) = sse_field(line, "data") {
                            if !data.is_empty() {
                                data.push('\n');
                            }
                            data.push_str(chunk);
                        }
                    }
                    Err(_) => break,
                }
            }
            if !data.is_empty() {
                self.ingest_sse(&event, &data);
            }
            self.mark("hosted", false);
            if !self.live(run) {
                return;
            }
            *self.note.lock() = "Hosted chat reconnecting.".into();
            self.wait_backoff(run, attempt);
            attempt = attempt.saturating_add(1);
        }
    }

    fn ingest_sse(&self, event: &str, data: &str) {
        ingest_sse_event(self, event, data);
    }

    fn read_direct(&self, target: ChatTarget, origin: &str, run: &AtomicBool) {
        match target.id.as_str() {
            "twitch" => self.read_twitch(&target.login, run),
            "kick" => self.read_kick(&target.login, origin, run),
            "youtube" => self.read_youtube(&target.token, run),
            "rumble" => self.read_rumble(&target.rumble_url, run),
            "x" | "antislave" => self.read_hosted_only(&target.id, run),
            _ => {}
        }
    }

    fn read_hosted_only(&self, id: &str, run: &AtomicBool) {
        while self.live(run) {
            let hosted = self.connected.lock().get("hosted").copied().unwrap_or(false);
            self.mark(id, hosted);
            self.wait_backoff(run, 0);
        }
        self.mark(id, false);
    }

    fn read_twitch(&self, channel: &str, run: &AtomicBool) {
        let channel = channel.trim().trim_start_matches('#').to_ascii_lowercase();
        if channel.is_empty() {
            return;
        }
        crate::tls::install();
        let url = std::env::var("OBST_TWITCH_IRC").unwrap_or_else(|_| "wss://irc-ws.chat.twitch.tv:443".into());
        let mut attempt = 0u32;
        while self.live(run) {
            let Ok((mut socket, _)) = tungstenite::connect(&url) else {
                self.mark("twitch", false);
                *self.note.lock() = "Twitch chat did not connect.".into();
                self.wait_backoff(run, attempt);
                attempt = attempt.saturating_add(1);
                continue;
            };
            if let tungstenite::stream::MaybeTlsStream::Rustls(stream) = socket.get_mut() {
                let _ = stream.get_ref().set_read_timeout(Some(Duration::from_millis(500)));
            }
            let nick = format!("justinfan{}", 10000 + (std::process::id() % 80000));
            let _ = socket.send(tungstenite::Message::Text("CAP REQ :twitch.tv/tags twitch.tv/commands".into()));
            let _ = socket.send(tungstenite::Message::Text(format!("NICK {nick}").into()));
            let _ = socket.send(tungstenite::Message::Text(format!("JOIN #{channel}").into()));
            attempt = 0;
            self.mark("twitch", true);
            while self.live(run) {
                match socket.read() {
                    Ok(tungstenite::Message::Text(text)) => {
                        for line in text.lines() {
                            if line.starts_with("PING") {
                                let _ = socket.send(tungstenite::Message::Text(line.replacen("PING", "PONG", 1).into()));
                                continue;
                            }
                            if let Some(parsed) = parse_twitch_privmsg(line) {
                                self.push(parsed);
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(err))
                        if err.kind() == std::io::ErrorKind::WouldBlock
                            || err.kind() == std::io::ErrorKind::TimedOut => {}
                    Err(_) => break,
                }
            }
            self.mark("twitch", false);
            if !self.live(run) {
                return;
            }
            self.wait_backoff(run, attempt);
            attempt = attempt.saturating_add(1);
        }
    }

    fn read_kick(&self, channel: &str, origin: &str, run: &AtomicBool) {
        let slug = channel.trim().trim_start_matches('@').to_ascii_lowercase();
        if slug.is_empty() {
            return;
        }
        crate::tls::install();
        let mut attempt = 0u32;
        while self.live(run) {
            if self.hosted_delivering_kick() {
                self.mark("kick", true);
                thread::sleep(Duration::from_millis(250));
                continue;
            }
            match kick_chatroom(&slug, origin) {
                Ok((chatroom_id, channel_id)) => {
                    self.mark("kick", true);
                    attempt = 0;
                    if self.pump_kick_pusher(chatroom_id, channel_id, run).is_ok() {
                        continue;
                    }
                    self.mark("kick", false);
                }
                Err(note) => {
                    self.mark("kick", false);
                    *self.note.lock() = note;
                }
            }
            if !self.live(run) {
                return;
            }
            self.wait_backoff(run, attempt);
            attempt = attempt.saturating_add(1);
        }
    }

    fn pump_kick_pusher(&self, chatroom_id: u64, channel_id: u64, run: &AtomicBool) -> Result<(), ()> {
        let url = kick_pusher_url(channel_id);
        let Ok((mut socket, _)) = tungstenite::connect(&url) else {
            return Err(());
        };
        if let tungstenite::stream::MaybeTlsStream::Rustls(stream) = socket.get_mut() {
            let _ = stream.get_ref().set_read_timeout(Some(Duration::from_millis(500)));
        }
        let mut subscribed = false;
        while self.live(run) {
            match socket.read() {
                Ok(tungstenite::Message::Text(text)) => {
                    if let Some(event) = parse_pusher_event(&text) {
                        match event.as_str() {
                            "pusher:connection_established" if !subscribed => {
                                let sub = serde_json::json!({
                                    "event": "pusher:subscribe",
                                    "data": { "auth": "", "channel": format!("chatrooms.{chatroom_id}.v2") }
                                });
                                let _ = socket.send(tungstenite::Message::Text(sub.to_string().into()));
                                subscribed = true;
                            }
                            "pusher:ping" => {
                                let _ = socket.send(tungstenite::Message::Text(
                                    serde_json::json!({"event":"pusher:pong","data":{}}).to_string().into(),
                                ));
                            }
                            "pusher:error" => return Err(()),
                            _ => {
                                if let Some(line) = parse_kick_pusher_chat(&text) {
                                    self.push(line);
                                }
                            }
                        }
                    }
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(err))
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        || err.kind() == std::io::ErrorKind::TimedOut => {}
                Err(_) => return Err(()),
            }
        }
        Ok(())
    }

    fn read_youtube(&self, token: &str, run: &AtomicBool) {
        if token.trim().is_empty() {
            return;
        }
        crate::tls::install();
        let api = std::env::var("OBST_YOUTUBE_API")
            .unwrap_or_else(|_| "https://www.googleapis.com/youtube/v3".into());
        let api = api.trim_end_matches('/').to_string();
        let mut attempt = 0u32;
        let mut chat_id = String::new();
        let mut page = String::new();
        let mut primed = false;
        while self.live(run) {
            if chat_id.is_empty() {
                match youtube_live_chat_id(&api, token) {
                    Ok(Some(id)) => {
                        chat_id = id;
                        page.clear();
                        primed = false;
                        attempt = 0;
                        self.mark("youtube", true);
                    }
                    Ok(None) => {
                        self.mark("youtube", false);
                        self.wait_backoff(run, attempt.max(3));
                        attempt = attempt.saturating_add(1);
                        continue;
                    }
                    Err(_) => {
                        self.mark("youtube", false);
                        self.wait_backoff(run, attempt);
                        attempt = attempt.saturating_add(1);
                        continue;
                    }
                }
            }
            match youtube_chat_page(&api, token, &chat_id, &page) {
                Ok((items, next, wait_ms, ended)) => {
                    if ended {
                        chat_id.clear();
                        self.mark("youtube", false);
                        continue;
                    }
                    if !next.is_empty() {
                        page = next;
                    }
                    if primed {
                        for item in items {
                            if let Some(line) = parse_youtube_chat_item(&item) {
                                self.push(line);
                            }
                        }
                    } else {
                        primed = true;
                    }
                    self.mark("youtube", true);
                    let steps = (wait_ms.max(10_000) / 50).max(1);
                    for _ in 0..steps {
                        if !self.live(run) {
                            return;
                        }
                        thread::sleep(Duration::from_millis(50));
                    }
                }
                Err(_) => {
                    chat_id.clear();
                    self.mark("youtube", false);
                    self.wait_backoff(run, attempt);
                    attempt = attempt.saturating_add(1);
                }
            }
        }
        self.mark("youtube", false);
    }

    fn read_rumble(&self, url: &str, run: &AtomicBool) {
        if url.trim().is_empty() {
            return;
        }
        crate::tls::install();
        let mut attempt = 0u32;
        let mut primed = false;
        let mut seen = HashSet::new();
        let mut seen_order = VecDeque::new();
        while self.live(run) {
            match rumble_chat_rows(url) {
                Ok(rows) => {
                    attempt = 0;
                    self.mark("rumble", true);
                    for row in rows {
                        let key = rumble_key(&row);
                        if !remember_rumble_key(&mut seen, &mut seen_order, key, 400) {
                            continue;
                        }
                        if primed {
                            if let Some(line) = parse_rumble_chat_row(&row) {
                                self.push(line);
                            }
                        }
                    }
                    primed = true;
                    trim_seen(&mut seen, &mut seen_order, 400);
                    for _ in 0..100 {
                        if !self.live(run) {
                            return;
                        }
                        thread::sleep(Duration::from_millis(50));
                    }
                }
                Err(_) => {
                    self.mark("rumble", false);
                    self.wait_backoff(run, attempt);
                    attempt = attempt.saturating_add(1);
                }
            }
        }
        self.mark("rumble", false);
    }
}

pub fn platform_id(name: &str) -> String {
    match name.trim().to_ascii_lowercase().as_str() {
        "twitch" => "twitch".into(),
        "kick" => "kick".into(),
        "youtube" => "youtube".into(),
        "rumble" => "rumble".into(),
        "x" => "x".into(),
        "antislave" | "anti-slave" | "anti slave" => "antislave".into(),
        other => other.to_string(),
    }
}

pub fn platform_label(id: &str) -> &'static str {
    match platform_id(id).as_str() {
        "twitch" => "Twitch",
        "kick" => "Kick",
        "youtube" => "YouTube",
        "rumble" => "Rumble",
        "x" => "X",
        "antislave" => "AntiSlave",
        _ => "Chat",
    }
}

pub fn platform_rgb(id: &str) -> [u8; 3] {
    match platform_id(id).as_str() {
        "twitch" => [0x91, 0x46, 0xff],
        "kick" => [0x3d, 0x9a, 0x6a],
        "youtube" => [0xff, 0x00, 0x33],
        "rumble" => [0x85, 0xc7, 0x42],
        "x" => [0xe7, 0xe9, 0xea],
        "antislave" => [0xd4, 0xa0, 0x17],
        _ => [0xfa, 0xfa, 0xfa],
    }
}

pub fn resolve_chat_targets(session: &StoredSession) -> Vec<ChatTarget> {
    let mut out = Vec::new();
    for id in CHAT_PLATFORMS {
        if let Some(target) = target_from_session(session, id) {
            out.push(target);
        }
    }
    out
}

pub fn enabled_chat_platforms(session: &StoredSession, _destinations: &[Destination]) -> Vec<String> {
    let synced: HashSet<String> = resolve_chat_targets(session)
        .into_iter()
        .map(|row| row.id)
        .collect();
    let mut out = Vec::new();
    for id in CHAT_PLATFORMS {
        if id != "antislave" && synced.contains(id) {
            out.push(id.to_string());
        }
    }
    out
}

pub fn destination_push_live(state: &str) -> bool {
    let state = state.trim();
    state == "Live" || state.eq_ignore_ascii_case("live")
}

fn remember_line(seen: &mut Seen, line: &ChatLine) -> bool {
    let now = Instant::now();
    seen.prints
        .retain(|_, at| now.duration_since(*at) < Duration::from_millis(2000));
    let mut id = line.id.clone();
    if id.is_empty() {
        seen.seq = seen.seq.saturating_add(1);
        id = format!("seq-{}", seen.seq);
    }
    if !seen.ids.insert(id.clone()) {
        return false;
    }
    seen.order.push_back(id);
    if seen.order.len() > 400 {
        if let Some(old) = seen.order.pop_front() {
            seen.ids.remove(&old);
        }
    }
    let print = format!(
        "{}|{}|{}",
        platform_id(&line.platform),
        crate::chatterbox::normalized_author(&line.user),
        crate::chatterbox::normalized_text(&line.text)
    );
    if seen.prints.contains_key(&print) {
        return false;
    }
    seen.prints.insert(print, now);
    true
}

pub fn remember_rumble_key(
    seen: &mut HashSet<String>,
    order: &mut VecDeque<String>,
    key: String,
    cap: usize,
) -> bool {
    if !seen.insert(key.clone()) {
        return false;
    }
    order.push_back(key);
    while order.len() > cap {
        if let Some(old) = order.pop_front() {
            seen.remove(&old);
        }
    }
    true
}

fn trim_seen(seen: &mut HashSet<String>, order: &mut VecDeque<String>, cap: usize) {
    while order.len() > cap {
        if let Some(old) = order.pop_front() {
            seen.remove(&old);
        }
    }
}

fn target_from_session(session: &StoredSession, id: &str) -> Option<ChatTarget> {
    let link = session.platforms.get(id);
    let mut login = link.map(|row| row.login.trim().to_string()).unwrap_or_default();
    let token = link.map(|row| row.access_token.clone()).unwrap_or_default();
    let rumble_url = link.map(|row| row.rumble_url.clone()).unwrap_or_default();
    if id == "twitch" && login.is_empty() {
        login = session.twitch_channel.trim().to_string();
    }
    if id == "kick" && login.is_empty() {
        login = session.kick_channel.trim().to_string();
    }
    let linked = link.map(|row| platform_is_linked(id, row)).unwrap_or(false);
    if login.is_empty() && token.is_empty() && rumble_url.is_empty() && !linked {
        return None;
    }
    if login.is_empty() && id != "youtube" && id != "rumble" && id != "x" && id != "antislave" {
        return None;
    }
    Some(ChatTarget {
        id: id.into(),
        login,
        token,
        rumble_url,
    })
}

fn watch_sig(origin: &str, session: &StoredSession, enabled: &[String]) -> String {
    let mut parts = vec![origin.to_string(), session.cookie.clone(), enabled.join(",")];
    for target in resolve_chat_targets(session) {
        parts.push(format!(
            "{}:{}:{}:{}",
            target.id, target.login, target.token, target.rumble_url
        ));
    }
    parts.join("|")
}

pub fn note_after_reconnect(status: &str, current: &str) -> String {
    if !status.is_empty() {
        return status.to_string();
    }
    if current.contains("reconnecting")
        || current.contains("did not open")
        || current.contains("returned")
    {
        String::new()
    } else {
        current.to_string()
    }
}

fn platform_enabled(enabled: &[String], platform: &str) -> bool {
    if enabled.is_empty() {
        return false;
    }
    let id = platform_id(platform);
    enabled.iter().any(|row| row == &id)
}

fn sse_field<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(name)?.strip_prefix(':')?;
    Some(rest.strip_prefix(' ').unwrap_or(rest))
}

pub fn parse_sse_events(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut event = String::new();
    let mut data = String::new();
    for raw in text.split('\n') {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() {
            if !data.is_empty() {
                out.push((event.clone(), data.clone()));
            }
            event.clear();
            data.clear();
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        if let Some(name) = sse_field(line, "event") {
            event = name.to_string();
        } else if let Some(chunk) = sse_field(line, "data") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(chunk);
        }
    }
    if !data.is_empty() {
        out.push((event, data));
    }
    out
}

pub fn ingest_sse_event(hub: &ChatHub, event: &str, data: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
        return;
    };
    match event {
        "status" => ingest_status(hub, &value),
        "viewers" => ingest_viewers(hub, &value),
        "history" => ingest_rows(hub, &value),
        "delete" => {
            if let Some(id) = value.get("id").and_then(|v| v.as_str()) {
                hub.lines.lock().retain(|line| line.id != id);
            }
        }
        "msg" | "chat" | "message" | "" => {
            if let Some(msg) = value.get("msg") {
                ingest_rows(hub, msg);
            } else {
                ingest_rows(hub, &value);
            }
        }
        _ => {
            if value.get("platform").is_some() || value.get("msg").is_some() || value.as_array().is_some() {
                if let Some(msg) = value.get("msg") {
                    ingest_rows(hub, msg);
                } else {
                    ingest_rows(hub, &value);
                }
            }
        }
    }
}

fn ingest_status(hub: &ChatHub, value: &serde_json::Value) {
    let Some(adapters) = value.get("adapters").and_then(|v| v.as_object()) else {
        return;
    };
    for id in CHAT_PLATFORMS {
        let state = adapters
            .get(id)
            .and_then(|row| row.get("state"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if matches!(state, "connected" | "connecting" | "reconnecting") {
            hub.connected.lock().insert(id.to_string(), state == "connected");
        }
    }
    if let Some(viewers) = value.get("viewers") {
        ingest_viewers(hub, viewers);
    }
    hub.refresh_note();
}

pub fn parse_viewers(value: &serde_json::Value) -> HashMap<String, PlatformLive> {
    let mut out = HashMap::new();
    let platforms = value
        .get("platforms")
        .and_then(|row| row.as_object())
        .cloned()
        .unwrap_or_default();
    for id in CHAT_PLATFORMS {
        let Some(row) = platforms.get(id) else {
            continue;
        };
        let live = row.get("live").and_then(|v| v.as_bool()).unwrap_or(false);
        let count = row
            .get("count")
            .and_then(|v| v.as_u64().or_else(|| v.as_i64().map(|n| n.max(0) as u64)))
            .unwrap_or(0);
        out.insert(
            id.to_string(),
            PlatformLive {
                live,
                count: if live { count } else { 0 },
            },
        );
    }
    out
}

fn ingest_viewers(hub: &ChatHub, value: &serde_json::Value) {
    let parsed = parse_viewers(value);
    let mut viewers = hub.viewers.lock();
    for id in CHAT_PLATFORMS {
        if let Some(row) = parsed.get(id) {
            viewers.insert(id.to_string(), row.clone());
        } else {
            viewers.insert(id.to_string(), PlatformLive::default());
        }
    }
}

pub fn platform_shows_live(viewers_live: bool, rtmp_live: bool) -> bool {
    viewers_live || rtmp_live
}

fn ingest_rows(hub: &ChatHub, value: &serde_json::Value) {
    if let Some(list) = value.as_array() {
        for row in list {
            if let Some(line) = chat_line_from_value(row) {
                hub.push(line);
            }
        }
        return;
    }
    if let Some(line) = chat_line_from_value(value) {
        hub.push(line);
    }
}

pub fn chat_line_from_value(row: &serde_json::Value) -> Option<ChatLine> {
    let platform = row.get("platform").and_then(|v| v.as_str()).unwrap_or("");
    if platform.is_empty() {
        return None;
    }
    let user = row
        .get("displayName")
        .or_else(|| row.get("user"))
        .and_then(|v| v.as_str())
        .unwrap_or("viewer");
    let text = row
        .get("text")
        .and_then(|v| v.as_str())
        .or_else(|| {
            row.get("fragments")
                .and_then(|v| v.as_array())
                .map(|_| "")
        })
        .unwrap_or("");
    let text = if text.is_empty() {
        fragments_text(row.get("fragments"))
    } else {
        text.to_string()
    };
    if text.is_empty() {
        return None;
    }
    Some(ChatLine {
        platform: platform_label(platform).into(),
        user: user.to_string(),
        text,
        id: row
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        color: row
            .get("color")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        badges: badge_texts(row.get("badges")),
        ts_ms: crate::chatterbox::now_ms(),
    })
}

fn fragments_text(value: Option<&serde_json::Value>) -> String {
    let Some(list) = value.and_then(|v| v.as_array()) else {
        return String::new();
    };
    let mut out = String::new();
    for frag in list {
        if let Some(text) = frag.get("text").and_then(|v| v.as_str()) {
            out.push_str(text);
        } else if let Some(name) = frag.get("name").and_then(|v| v.as_str()) {
            out.push_str(name);
        }
    }
    out
}

fn badge_texts(value: Option<&serde_json::Value>) -> Vec<String> {
    let Some(value) = value else {
        return Vec::new();
    };
    if let Some(list) = value.as_array() {
        return list
            .iter()
            .filter_map(|row| {
                if let Some(text) = row.as_str() {
                    Some(text.to_string())
                } else {
                    row.get("text")
                        .or_else(|| row.get("type"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                }
            })
            .take(4)
            .collect();
    }
    if let Some(map) = value.as_object() {
        return map
            .iter()
            .filter(|(_, v)| v.as_bool() != Some(false) && !v.is_null())
            .map(|(k, _)| k.clone())
            .take(4)
            .collect();
    }
    Vec::new()
}

fn kick_chatroom(slug: &str, origin: &str) -> Result<(u64, u64), String> {
    if !origin.trim().is_empty() {
        if let Ok(found) = kick_chatroom_from_url(&format!(
            "{}/api/chat/kick/{}",
            origin.trim_end_matches('/'),
            slug
        )) {
            return Ok(found);
        }
    }
    let web = std::env::var("OBST_KICK_WEB").unwrap_or_else(|_| "https://kick.com".into());
    if let Ok(found) = kick_chatroom_from_url(&format!(
        "{}/api/v2/channels/{}",
        web.trim_end_matches('/'),
        slug
    )) {
        return Ok(found);
    }
    if let Ok(found) = kick_chatroom_from_html(&format!("{}/{}", web.trim_end_matches('/'), slug)) {
        return Ok(found);
    }
    Err("Kick chat was not reached.".into())
}

fn kick_chatroom_from_url(url: &str) -> Result<(u64, u64), ()> {
    let res = ureq::get(url)
        .set("User-Agent", "Mozilla/5.0 (compatible; OffBrandStreamTools/1.0)")
        .set("Accept", "application/json")
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|_| ())?;
    if res.status() != 200 {
        return Err(());
    }
    let body: serde_json::Value = res.into_json().map_err(|_| ())?;
    parse_kick_channel_ids(&body).ok_or(())
}

fn kick_chatroom_from_html(url: &str) -> Result<(u64, u64), ()> {
    let res = ureq::get(url)
        .set("User-Agent", "Mozilla/5.0 (compatible; OffBrandStreamTools/1.0)")
        .set("Accept", "text/html")
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|_| ())?;
    if res.status() != 200 {
        return Err(());
    }
    let html = res.into_string().map_err(|_| ())?;
    parse_kick_channel_ids_from_html(&html).ok_or(())
}

pub fn parse_kick_channel_ids(body: &serde_json::Value) -> Option<(u64, u64)> {
    let chatroom = body
        .get("chatroom")
        .and_then(|row| row.get("id"))
        .and_then(|v| v.as_u64().or_else(|| v.as_i64().map(|n| n as u64)))
        .or_else(|| body.get("chatroom_id").and_then(|v| v.as_u64()))?;
    let channel = body
        .get("id")
        .and_then(|v| v.as_u64().or_else(|| v.as_i64().map(|n| n as u64)))
        .unwrap_or(0);
    if chatroom == 0 {
        None
    } else {
        Some((chatroom, channel))
    }
}

pub fn parse_kick_channel_ids_from_html(html: &str) -> Option<(u64, u64)> {
    let chatroom = html_u64_after(html, "\"chatroom\":{\"id\":")
        .or_else(|| html_u64_after(html, "\"chatroom_id\":"))?;
    let channel = html_u64_after(html, "\"id\":").unwrap_or(0);
    Some((chatroom, channel))
}

fn html_u64_after(html: &str, needle: &str) -> Option<u64> {
    let at = html.find(needle)? + needle.len();
    let digits: String = html[at..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok().filter(|n| *n > 0)
}

fn kick_pusher_url(channel_id: u64) -> String {
    if channel_id > 0 {
        if let Ok(url) = kick_pusher_from_realtime(channel_id) {
            return url;
        }
    }
    std::env::var("OBST_KICK_PUSHER").unwrap_or_else(|_| {
        "wss://ws-us2.pusher.com/app/34bf7a0ff419a2a775b9?protocol=7&client=js&version=8.5.0&flash=false".into()
    })
}

fn kick_pusher_from_realtime(channel_id: u64) -> Result<String, ()> {
    let base = std::env::var("OBST_KICK_REALTIME").unwrap_or_else(|_| "https://web.kick.com".into());
    let res = ureq::post(&format!(
        "{}/api/v1/realtime/channels/{channel_id}/chat/connection",
        base.trim_end_matches('/')
    ))
    .set("User-Agent", "Mozilla/5.0 (compatible; OffBrandStreamTools/1.0)")
    .set("Accept", "application/json")
    .set("Origin", "https://kick.com")
    .set("Content-Type", "application/json")
    .timeout(Duration::from_secs(8))
    .send_json(serde_json::json!({
        "client": { "id": format!("{:x}", std::process::id()), "type": "web" },
        "capabilities": { "accepted_providers": [{ "provider": "pusher" }] }
    }))
    .map_err(|_| ())?;
    if res.status() != 200 {
        return Err(());
    }
    let body: serde_json::Value = res.into_json().map_err(|_| ())?;
    let conn = body
        .get("data")
        .and_then(|d| d.get("connections"))
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.iter().find(|row| row.get("provider").and_then(|v| v.as_str()) == Some("pusher")));
    let creds = conn.and_then(|row| row.get("credentials")).ok_or(())?;
    let key = creds.get("app_key").and_then(|v| v.as_str()).ok_or(())?;
    let cluster = creds.get("cluster").and_then(|v| v.as_str()).ok_or(())?;
    Ok(format!(
        "wss://ws-{cluster}.pusher.com/app/{key}?protocol=7&client=js&version=8.5.0&flash=false"
    ))
}

fn parse_pusher_event(text: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()?
        .get("event")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

pub fn parse_kick_pusher_chat(text: &str) -> Option<ChatLine> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let event = value.get("event").and_then(|v| v.as_str()).unwrap_or("");
    if !event.contains("ChatMessage") {
        return None;
    }
    let data = match value.get("data") {
        Some(serde_json::Value::String(raw)) => serde_json::from_str(raw).ok()?,
        Some(other) => other.clone(),
        None => return None,
    };
    let user = data
        .get("sender")
        .and_then(|s| s.get("username").or_else(|| s.get("slug")))
        .and_then(|v| v.as_str())
        .unwrap_or("kick");
    let body = data.get("content").and_then(|v| v.as_str()).unwrap_or("");
    if body.is_empty() {
        return None;
    }
    let id = data
        .get("id")
        .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_u64().map(|n| n.to_string())))
        .unwrap_or_default();
    Some(ChatLine {
        platform: "Kick".into(),
        user: user.into(),
        text: body.into(),
        id: if id.is_empty() { String::new() } else { format!("kick-{id}") },
        color: data
            .get("sender")
            .and_then(|s| s.get("identity"))
            .and_then(|i| i.get("color"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .into(),
        badges: badge_texts(data.get("sender").and_then(|s| s.get("identity")).and_then(|i| i.get("badges"))),
        ts_ms: crate::chatterbox::now_ms(),
    })
}

pub fn parse_twitch_privmsg(line: &str) -> Option<ChatLine> {
    let privmsg = line.find(" PRIVMSG ")?;
    let rest = &line[privmsg + " PRIVMSG ".len()..];
    let text = rest.split_once(" :")?.1;
    let text = twitch_message_text(text);
    if text.is_empty() {
        return None;
    }
    let tags = twitch_tags(line);
    let prefix = if line.starts_with('@') {
        line.split_whitespace().nth(1).unwrap_or("")
    } else {
        line.split_whitespace().next().unwrap_or("")
    };
    let user = tags
        .get("display-name")
        .cloned()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| prefix.trim_start_matches(':').split('!').next().unwrap_or("twitch").to_string());
    let id = tags.get("id").cloned().unwrap_or_default();
    let badges = tags
        .get("badges")
        .map(|raw| {
            raw.split(',')
                .filter(|s| !s.is_empty())
                .map(|s| s.split('/').next().unwrap_or(s).to_string())
                .take(4)
                .collect()
        })
        .unwrap_or_default();
    let _ = privmsg;
    Some(ChatLine {
        platform: "Twitch".into(),
        user,
        text,
        id: if id.is_empty() { String::new() } else { format!("twitch-{id}") },
        color: tags.get("color").cloned().unwrap_or_default(),
        badges,
        ts_ms: crate::chatterbox::now_ms(),
    })
}

fn twitch_message_text(raw: &str) -> String {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    let body = trimmed
        .strip_prefix('\u{1}')
        .and_then(|rest| rest.strip_suffix('\u{1}'))
        .unwrap_or(trimmed);
    body.strip_prefix("ACTION ")
        .unwrap_or(body)
        .to_string()
}

pub fn micro_badges(badges: &[String]) -> Vec<&'static str> {
    let mut out = Vec::new();
    for badge in badges {
        let key = badge.to_ascii_lowercase();
        let label = if key.contains("broadcaster") || key == "host" {
            "HOST"
        } else if key.contains("moderator") || key == "mod" {
            "MOD"
        } else if key.contains("vip") {
            "VIP"
        } else if key.contains("bot") {
            "BOT"
        } else if key.contains("verified") {
            "VERIFIED"
        } else if key.contains("subscriber") || key.contains("founder") || key == "sub" {
            "SUB"
        } else {
            continue;
        };
        if !out.contains(&label) {
            out.push(label);
        }
        if out.len() == 3 {
            break;
        }
    }
    out
}

fn twitch_tags(line: &str) -> HashMap<String, String> {
    let mut tags = HashMap::new();
    if !line.starts_with('@') {
        return tags;
    }
    let Some(end) = line.find(' ') else {
        return tags;
    };
    for kv in line[1..end].split(';') {
        let mut parts = kv.splitn(2, '=');
        let key = parts.next().unwrap_or("");
        let value = parts.next().unwrap_or("");
        tags.insert(key.to_string(), value.replace("\\s", " ").replace("\\:", ";"));
    }
    tags
}

pub fn parse_youtube_chat_item(item: &serde_json::Value) -> Option<ChatLine> {
    let snippet = item.get("snippet")?;
    let author = item.get("authorDetails");
    let user = author
        .and_then(|a| a.get("displayName"))
        .and_then(|v| v.as_str())
        .unwrap_or("viewer")
        .trim_start_matches('@');
    let text = snippet
        .get("displayMessage")
        .and_then(|v| v.as_str())
        .or_else(|| snippet.get("textMessageDetails").and_then(|d| d.get("messageText")).and_then(|v| v.as_str()))
        .unwrap_or("");
    if text.is_empty() {
        return None;
    }
    let mut badges = Vec::new();
    if author.and_then(|a| a.get("isChatOwner")).and_then(|v| v.as_bool()) == Some(true) {
        badges.push("broadcaster".into());
    }
    if author.and_then(|a| a.get("isChatModerator")).and_then(|v| v.as_bool()) == Some(true) {
        badges.push("moderator".into());
    }
    if author.and_then(|a| a.get("isChatSponsor")).and_then(|v| v.as_bool()) == Some(true) {
        badges.push("member".into());
    }
    let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
    Some(ChatLine {
        platform: "YouTube".into(),
        user: user.into(),
        text: text.into(),
        id: if id.is_empty() { String::new() } else { format!("yt-{id}") },
        color: String::new(),
        badges,
        ts_ms: crate::chatterbox::now_ms(),
    })
}

pub fn parse_rumble_chat_row(row: &serde_json::Value) -> Option<ChatLine> {
    let user = row.get("username").and_then(|v| v.as_str()).unwrap_or("").trim();
    let text = row.get("text").and_then(|v| v.as_str()).unwrap_or("");
    if user.is_empty() || text.is_empty() {
        return None;
    }
    Some(ChatLine {
        platform: "Rumble".into(),
        user: user.into(),
        text: text.into(),
        id: format!("rumble-{}", rumble_key(row)),
        color: String::new(),
        badges: badge_texts(row.get("badges")),
        ts_ms: crate::chatterbox::now_ms(),
    })
}

fn rumble_key(row: &serde_json::Value) -> String {
    format!(
        "{}|{}|{}",
        row.get("created_on").and_then(|v| v.as_str()).unwrap_or(""),
        row.get("username").and_then(|v| v.as_str()).unwrap_or(""),
        row.get("text").and_then(|v| v.as_str()).unwrap_or("")
    )
}

fn youtube_live_chat_id(api: &str, token: &str) -> Result<Option<String>, ()> {
    let body = youtube_get(
        token,
        &format!("{api}/liveBroadcasts?part=id,snippet&broadcastStatus=active&broadcastType=all&maxResults=1"),
    )?;
    let Some(video) = body
        .get("items")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("id"))
        .and_then(|v| v.as_str())
    else {
        return Ok(None);
    };
    let video_body = youtube_get(token, &format!("{api}/videos?part=liveStreamingDetails&id={video}"))?;
    let chat = video_body
        .get("items")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("liveStreamingDetails"))
        .and_then(|d| d.get("activeLiveChatId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Ok(chat)
}

fn youtube_chat_page(
    api: &str,
    token: &str,
    chat_id: &str,
    page: &str,
) -> Result<(Vec<serde_json::Value>, String, u64, bool), ()> {
    let mut url = format!(
        "{api}/liveChat/messages?liveChatId={}&part=snippet,authorDetails&maxResults=200",
        urlencoding(chat_id)
    );
    if !page.is_empty() {
        url.push_str("&pageToken=");
        url.push_str(&urlencoding(page));
    }
    let body = youtube_get(token, &url)?;
    let ended = body.get("offlineAt").is_some();
    let items = body
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let next = body
        .get("nextPageToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let wait = body
        .get("pollingIntervalMillis")
        .and_then(|v| v.as_u64())
        .unwrap_or(10_000);
    Ok((items, next, wait, ended))
}

fn youtube_get(token: &str, url: &str) -> Result<serde_json::Value, ()> {
    let res = ureq::get(url)
        .set("Authorization", &format!("Bearer {token}"))
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|_| ())?;
    if res.status() != 200 {
        return Err(());
    }
    res.into_json().map_err(|_| ())
}

fn rumble_chat_rows(url: &str) -> Result<Vec<serde_json::Value>, ()> {
    let res = ureq::get(url)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|_| ())?;
    if res.status() != 200 {
        return Err(());
    }
    let body: serde_json::Value = res.into_json().map_err(|_| ())?;
    let mut out = Vec::new();
    let Some(lives) = body.get("livestreams").and_then(|v| v.as_array()) else {
        return Ok(out);
    };
    for live in lives {
        let chat = live.get("chat");
        if let Some(list) = chat.and_then(|c| c.get("recent_messages")).and_then(|v| v.as_array()) {
            out.extend(list.iter().cloned());
        }
        if let Some(latest) = chat.and_then(|c| c.get("latest_message")) {
            if latest.is_object() {
                out.push(latest.clone());
            }
        }
    }
    Ok(out)
}

fn urlencoding(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::PlatformLink;
    use crate::model::Studio;

    fn dests(enabled: &[&str]) -> Vec<Destination> {
        let mut studio = Studio::default();
        for dest in &mut studio.destinations {
            dest.enabled = enabled.contains(&dest.id.as_str());
        }
        studio.destinations
    }

    fn linked(login: &str) -> PlatformLink {
        PlatformLink {
            login: login.into(),
            access_token: "tok".into(),
            rumble_url: if login == "rumble" { "https://rumble.test/live".into() } else { String::new() },
            ..PlatformLink::default()
        }
    }

    fn session_all() -> StoredSession {
        let mut session = StoredSession::default();
        for id in CHAT_PLATFORMS {
            session.platforms.insert(id.into(), linked(id));
        }
        session
    }

    fn hub_with(enabled: &[&str]) -> ChatHub {
        let hub = ChatHub::default();
        *hub.enabled.lock() = enabled.iter().map(|s| s.to_string()).collect();
        hub
    }

    #[test]
    fn twitch_privmsg_becomes_a_chat_line() {
        let line = ":dana!dana@dana.tmi.twitch.tv PRIVMSG #dankc :hello there";
        let parsed = parse_twitch_privmsg(line).unwrap();
        assert_eq!(parsed.user, "dana");
        assert_eq!(parsed.text, "hello there");
        assert_eq!(parsed.platform, "Twitch");
        let tagged = "@badge-info=subscriber/12;badges=broadcaster/1,subscriber/0,premium/1;color=#1E90FF;display-name=MattDank3eyes;id=abc :mattdank3eyes!mattdank3eyes@mattdank3eyes.tmi.twitch.tv PRIVMSG #mattdank3eyes :Hello: world";
        let parsed = parse_twitch_privmsg(tagged).unwrap();
        assert_eq!(parsed.user, "MattDank3eyes");
        assert_eq!(parsed.text, "Hello: world");
        assert!(!parsed.text.contains("PRIVMSG"));
        let action = "@display-name=MattDank3eyes :mattdank3eyes!mattdank3eyes@mattdank3eyes.tmi.twitch.tv PRIVMSG #mattdank3eyes :\u{1}ACTION waves\u{1}";
        assert_eq!(parse_twitch_privmsg(action).unwrap().text, "waves");
    }

    #[test]
    fn kick_pusher_chat_and_channel_ids_parse() {
        let ids = parse_kick_channel_ids(&serde_json::json!({
            "id": 11,
            "chatroom": { "id": 22 }
        }))
        .unwrap();
        assert_eq!(ids, (22, 11));
        let html = r#"{"id":11,"chatroom":{"id":22}}"#;
        assert_eq!(parse_kick_channel_ids_from_html(html).unwrap().0, 22);
        let event = r#"{"event":"App\\Events\\ChatMessageEvent","data":"{\"content\":\"hello kick\",\"sender\":{\"username\":\"dana\"}}"}"#;
        let line = parse_kick_pusher_chat(event).unwrap();
        assert_eq!(line.user, "dana");
        assert_eq!(line.text, "hello kick");
        assert_eq!(line.platform, "Kick");
    }

    #[test]
    fn sse_parses_every_stream_shape_and_dedupes_direct_posts() {
        let stream = concat!(
            "retry: 3000\n\n",
            ": hb\n\n",
            "event: status\n",
            "data: {\"adapters\":{\"twitch\":{\"state\":\"connected\"},\"kick\":{\"state\":\"connected\"}}}\n\n",
            "event: history\n",
            "data: [{\"platform\":\"twitch\",\"id\":\"twitch-1\",\"displayName\":\"Dana\",\"user\":\"dana\",\"text\":\"hello there\",\"color\":\"#ff0000\",\"badges\":[{\"type\":\"moderator\",\"text\":\"moderator\"}]}]\n\n",
            "event: msg\n",
            "data: {\"msg\":{\"platform\":\"kick\",\"id\":\"kick-9\",\"displayName\":\"Lee\",\"user\":\"lee\",\"text\":\"hello kick\",\"badges\":[\"moderator\"]},\"tts\":\"queued\"}\n\n",
            "event:chat\n",
            "data:{\"platform\":\"youtube\",\"id\":\"yt-3\",\"user\":\"sam\",\"text\":\"hello youtube\"}\n\n",
            "event: message\n",
            "data: {\"platform\":\"rumble\",\"id\":\"rumble-4\",\"user\":\"rae\",\"text\":\"hello rumble\"}\n\n",
            "data: {\"platform\":\"x\",\"id\":\"x-5\",\"user\":\"xena\",\"text\":\"hello x\"}\n\n",
            "event: ping\n",
            "data: {\"platform\":\"antislave\",\"id\":\"as-6\",\"user\":\"ash\",\"text\":\"hello antislave\"}\n\n",
        );
        let events = parse_sse_events(stream);
        assert!(events.iter().any(|(e, _)| e == "status"));
        assert!(events.iter().any(|(e, _)| e == "history"));
        assert!(events.iter().any(|(e, _)| e == "msg"));
        assert!(events.iter().any(|(e, _)| e == "chat"));
        assert!(events.iter().any(|(e, _)| e == "message"));
        let hub = hub_with(&CHAT_PLATFORMS);
        for (event, data) in &events {
            ingest_sse_event(&hub, event, data);
        }
        hub.push(parse_twitch_privmsg("@id=1;display-name=Dana;color=#ff0000 :dana!dana@dana.tmi.twitch.tv PRIVMSG #dankc :hello there").unwrap());
        hub.push(parse_kick_pusher_chat(r#"{"event":"App\\Events\\ChatMessageEvent","data":"{\"id\":\"9\",\"content\":\"hello kick\",\"sender\":{\"username\":\"Lee\"}}"}"#).unwrap());
        let lines = hub.snapshot();
        assert_eq!(lines.len(), 6);
        assert_eq!(lines.iter().filter(|l| l.platform == "Twitch").count(), 1);
        assert_eq!(lines.iter().filter(|l| l.platform == "Kick").count(), 1);
        assert!(lines.iter().any(|l| l.platform == "YouTube" && l.text == "hello youtube"));
        assert!(lines.iter().any(|l| l.platform == "Rumble"));
        assert!(lines.iter().any(|l| l.platform == "X"));
        assert!(lines.iter().any(|l| l.platform == "AntiSlave"));
        assert_eq!(lines[0].badges, vec!["moderator".to_string()]);
        assert_eq!(hub.status(), "Twitch connected · Kick connected · YouTube waiting · Rumble waiting · X waiting · AntiSlave waiting");
    }

    #[test]
    fn session_platforms_resolve_all_six_plus_legacy_channels() {
        let mut session = session_all();
        session.platforms.get_mut("rumble").unwrap().access_token.clear();
        session.platforms.get_mut("rumble").unwrap().rumble_url = "https://rumble.test/api".into();
        let ids: Vec<_> = resolve_chat_targets(&session).into_iter().map(|t| t.id).collect();
        assert_eq!(ids, CHAT_PLATFORMS);
        let mut legacy = StoredSession::default();
        legacy.twitch_channel = "dank".into();
        legacy.kick_channel = "lee".into();
        let legacy_ids: Vec<_> = resolve_chat_targets(&legacy).into_iter().map(|t| t.id).collect();
        assert_eq!(legacy_ids, vec!["twitch".to_string(), "kick".to_string()]);
        assert_eq!(resolve_chat_targets(&legacy)[0].login, "dank");
        session.platforms.get_mut("twitch").unwrap().login = "from-link".into();
        assert_eq!(
            resolve_chat_targets(&session)
                .into_iter()
                .find(|t| t.id == "twitch")
                .unwrap()
                .login,
            "from-link"
        );
    }

    #[test]
    fn enabled_destination_filter_covers_all_six_platforms() {
        let session = session_all();
        let platforms = enabled_chat_platforms(&session, &dests(&[]));
        assert_eq!(platforms.len(), CHAT_PLATFORMS.len() - 1);
        for id in CHAT_PLATFORMS {
            if id == "antislave" {
                assert!(!platforms.iter().any(|row| row == id));
                continue;
            }
            assert!(platforms.iter().any(|row| row == id), "{id}");
            let hub = ChatHub::default();
            *hub.enabled.lock() = vec![id.to_string()];
            for other in CHAT_PLATFORMS {
                hub.push(ChatLine {
                    platform: platform_label(other).into(),
                    user: "viewer".into(),
                    text: format!("from {other}"),
                    id: format!("{other}-1"),
                    color: String::new(),
                    badges: Vec::new(),
                    ts_ms: 0,
                });
            }
            let shown = hub.snapshot();
            assert_eq!(shown.len(), 1, "{id}");
            assert_eq!(platform_id(&shown[0].platform), id);
        }
        let none = enabled_chat_platforms(&session, &dests(&[]));
        assert_eq!(none.len(), CHAT_PLATFORMS.len() - 1);
        assert!(!none.iter().any(|id| id == "antislave"));
        let mut unsynced = StoredSession::default();
        unsynced.platforms.insert("twitch".into(), linked("twitch"));
        let filtered = enabled_chat_platforms(&unsynced, &dests(&[]));
        assert_eq!(filtered, vec!["twitch".to_string()]);
        let mut x_login = StoredSession::default();
        x_login.platforms.insert(
            "x".into(),
            PlatformLink {
                login: "mattdank3eyes".into(),
                ..PlatformLink::default()
            },
        );
        let x_chat = enabled_chat_platforms(&x_login, &dests(&[]));
        assert!(x_chat.iter().any(|id| id == "x"));
    }

    #[test]
    fn repeated_chat_from_the_same_user_is_kept_when_ids_differ() {
        let hub = ChatHub::default();
        *hub.enabled.lock() = vec!["twitch".into()];
        for id in ["twitch-1", "twitch-2"] {
            hub.push(ChatLine {
                platform: "Twitch".into(),
                user: "lee".into(),
                text: "gg".into(),
                id: id.into(),
                color: String::new(),
                badges: Vec::new(),
                ts_ms: 0,
            });
        }
        assert_eq!(hub.snapshot().len(), 1);
    }

    #[test]
    fn duplicate_kick_delivery_is_dropped_and_a_later_repeat_is_kept() {
        let hub = ChatHub::default();
        *hub.enabled.lock() = vec!["kick".into()];
        let line = |id: &str, user: &str, text: &str| ChatLine {
            platform: "Kick".into(),
            user: user.into(),
            text: text.into(),
            id: id.into(),
            color: String::new(),
            badges: Vec::new(),
            ts_ms: 0,
        };
        hub.push(line("kick-1", "mattdank3eyes", "Test"));
        hub.push(line("hosted-9", "mattdank3eyes", "Test"));
        hub.push(line("", "KickBot", "Follow me on X!"));
        hub.push(line("kick-2", "KickBot", "Follow me on X!"));
        assert_eq!(hub.snapshot().len(), 2);
        thread::sleep(Duration::from_millis(2100));
        hub.push(line("kick-3", "mattdank3eyes", "Test"));
        assert_eq!(hub.snapshot().len(), 3);
        hub.mark("hosted", true);
        assert!(hub.hosted_delivering_kick());
        hub.mark("hosted", false);
        assert!(!hub.hosted_delivering_kick());
        let mut seen = HashSet::new();
        let mut order = VecDeque::new();
        assert!(remember_rumble_key(&mut seen, &mut order, "a".into(), 2));
        assert!(remember_rumble_key(&mut seen, &mut order, "b".into(), 2));
        assert!(remember_rumble_key(&mut seen, &mut order, "c".into(), 2));
        assert!(!seen.contains("a"));
        assert!(seen.contains("b"));
        assert!(seen.contains("c"));
        assert!(destination_push_live("Live"));
        assert!(!destination_push_live("Connecting"));
    }

    #[test]
    fn viewers_sse_and_status_viewers_store_platform_live_flags() {
        let hub = ChatHub::default();
        ingest_sse_event(
            &hub,
            "viewers",
            r#"{"type":"viewers","total":15,"platforms":{"kick":{"live":true,"count":12},"twitch":{"live":false,"count":9},"antislave":{"live":true,"count":3}}}"#,
        );
        assert_eq!(hub.platform_live("kick"), PlatformLive { live: true, count: 12 });
        assert_eq!(hub.platform_live("twitch"), PlatformLive { live: false, count: 0 });
        assert_eq!(hub.platform_live("antislave"), PlatformLive { live: true, count: 3 });
        ingest_sse_event(
            &hub,
            "status",
            r#"{"adapters":{},"viewers":{"platforms":{"youtube":{"live":true,"count":4}}}}"#,
        );
        assert_eq!(hub.platform_live("youtube"), PlatformLive { live: true, count: 4 });
        assert!(!hub.platform_live("kick").live);
        assert!(platform_shows_live(true, false));
        assert!(platform_shows_live(false, true));
        assert!(!platform_shows_live(false, false));
    }

    #[test]
    fn antislave_is_not_a_standalone_chat_platform() {
        let session = session_all();
        let platforms = enabled_chat_platforms(&session, &dests(&CHAT_PLATFORMS));
        assert!(!platforms.iter().any(|id| id == "antislave"));
        let hub = ChatHub::default();
        *hub.enabled.lock() = platforms;
        assert!(!hub.status().contains("AntiSlave"));
    }

    #[test]
    fn antislave_destination_counts_without_a_session_key_and_reconnect_clears_the_note() {
        let session = StoredSession::default();
        let only = enabled_chat_platforms(&session, &dests(&[]));
        assert!(only.is_empty());
        let hub = ChatHub::default();
        *hub.enabled.lock() = only;
        hub.push(ChatLine {
            platform: "Kick".into(),
            user: "lee".into(),
            text: "hosted".into(),
            id: "kick-hosted".into(),
            color: String::new(),
            badges: Vec::new(),
            ts_ms: 0,
        });
        hub.push(ChatLine {
            platform: "AntiSlave".into(),
            user: "ash".into(),
            text: "native".into(),
            id: "as-hosted".into(),
            color: String::new(),
            badges: Vec::new(),
            ts_ms: 0,
        });
        let shown = hub.snapshot();
        assert!(shown.is_empty());
        assert_eq!(
            note_after_reconnect("", "Hosted chat reconnecting."),
            ""
        );
        assert_eq!(
            note_after_reconnect("AntiSlave connected", "Hosted chat reconnecting."),
            "AntiSlave connected"
        );
    }
}
