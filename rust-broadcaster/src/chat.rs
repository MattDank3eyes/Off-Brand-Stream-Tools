//! Live chat. Signed-in sessions read the website SSE stream.
//! Without a cookie, Twitch is anonymous IRC and Kick is the public channel monitor.

use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use parking_lot::Mutex;

use crate::account::StoredSession;
use crate::model::ChatLine;

#[derive(Clone, Default)]
pub struct ChatHub {
    lines: Arc<Mutex<Vec<ChatLine>>>,
    note: Arc<Mutex<String>>,
    stop: Arc<AtomicBool>,
}

impl ChatHub {
    pub fn start(origin: String, session: StoredSession) -> Self {
        let hub = Self {
            lines: Arc::new(Mutex::new(Vec::new())),
            note: Arc::new(Mutex::new(String::new())),
            stop: Arc::new(AtomicBool::new(false)),
        };
        if !session.cookie.is_empty() {
            let hub2 = hub.clone();
            let cookie = session.cookie.clone();
            let origin2 = origin.clone();
            thread::spawn(move || hub2.read_sse(&origin2, &cookie));
        }
        if !session.twitch_channel.is_empty() {
            let hub2 = hub.clone();
            let channel = session.twitch_channel.clone();
            thread::spawn(move || hub2.read_twitch(&channel));
        }
        if !session.kick_channel.is_empty() {
            let hub2 = hub.clone();
            let channel = session.kick_channel.clone();
            thread::spawn(move || hub2.poll_kick(&channel));
        }
        if session.cookie.is_empty() && session.twitch_channel.is_empty() && session.kick_channel.is_empty() {
            *hub.note.lock() = "Sign in, or set a Kick or Twitch channel, to read live chat.".into();
        }
        hub
    }

    pub fn push(&self, line: ChatLine) {
        let mut lines = self.lines.lock();
        lines.push(line);
        if lines.len() > 80 {
            let extra = lines.len() - 80;
            lines.drain(0..extra);
        }
    }

    pub fn snapshot(&self) -> Vec<ChatLine> {
        self.lines.lock().clone()
    }

    pub fn note(&self) -> String {
        self.note.lock().clone()
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    fn read_sse(&self, origin: &str, cookie: &str) {
        let url = format!("{origin}/api/chat/stream");
        let res = ureq::get(&url)
            .set("cookie", cookie)
            .set("accept", "text/event-stream")
            .timeout(Duration::from_secs(30))
            .call();
        let Ok(res) = res else {
            *self.note.lock() = "Hosted chat stream did not open.".into();
            return;
        };
        if res.status() != 200 {
            *self.note.lock() = format!("Hosted chat stream returned {}.", res.status());
            return;
        }
        *self.note.lock() = "Reading hosted chat.".into();
        let reader = BufReader::new(res.into_reader());
        let mut event = String::new();
        for line in reader.lines().flatten() {
            if self.stop.load(Ordering::SeqCst) {
                break;
            }
            if let Some(name) = line.strip_prefix("event: ") {
                event = name.to_string();
            } else if let Some(data) = line.strip_prefix("data: ") {
                if event == "history" || event == "chat" || event == "message" {
                    ingest_json(self, data);
                }
            }
        }
    }

    fn read_twitch(&self, channel: &str) {
        let channel = channel.trim().trim_start_matches('#').to_ascii_lowercase();
        if channel.is_empty() {
            return;
        }
        crate::tls::install();
        let url = "wss://irc-ws.chat.twitch.tv:443";
        let Ok((mut socket, _)) = tungstenite::connect(url) else {
            *self.note.lock() = "Twitch chat did not connect.".into();
            return;
        };
        if let tungstenite::stream::MaybeTlsStream::Rustls(stream) = socket.get_mut() {
            let _ = stream.get_ref().set_read_timeout(Some(Duration::from_millis(500)));
        }
        let nick = format!("justinfan{}", 10000 + (std::process::id() % 80000));
        let _ = socket.send(tungstenite::Message::Text(format!("NICK {nick}").into()));
        let _ = socket.send(tungstenite::Message::Text(format!("JOIN #{channel}").into()));
        *self.note.lock() = format!("Reading Twitch chat for {channel}.");
        while !self.stop.load(Ordering::SeqCst) {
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
    }

    fn poll_kick(&self, channel: &str) {
        let slug = channel.trim().trim_start_matches('@').to_ascii_lowercase();
        let mut seen = std::collections::HashSet::new();
        while !self.stop.load(Ordering::SeqCst) {
            let url = format!("https://kick.com/api/v2/channels/{slug}/messages");
            match ureq::get(&url)
                .set("User-Agent", "OffBrandStreamTools/1.0")
                .set("Accept", "application/json")
                .timeout(Duration::from_secs(8))
                .call()
            {
                Ok(res) if res.status() == 200 => {
                    if let Ok(body) = res.into_json::<serde_json::Value>() {
                        let rows = body.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                        for row in rows {
                            let id = row.get("id").map(|v| v.to_string()).unwrap_or_default();
                            if !seen.insert(id) {
                                continue;
                            }
                            let user = row
                                .get("sender")
                                .and_then(|s| s.get("username"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("kick");
                            let text = row.get("content").and_then(|v| v.as_str()).unwrap_or("");
                            if !text.is_empty() {
                                self.push(ChatLine { platform: "Kick".into(), user: user.into(), text: text.into() });
                            }
                        }
                        *self.note.lock() = format!("Reading Kick chat for {slug}.");
                    }
                }
                Ok(res) => {
                    *self.note.lock() = format!("Kick chat returned {}.", res.status());
                }
                Err(_) => {
                    *self.note.lock() = "Kick chat was not reached.".into();
                }
            }
            thread::sleep(Duration::from_secs(4));
        }
    }
}

fn ingest_json(hub: &ChatHub, data: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else { return };
    let rows = if let Some(list) = value.as_array() {
        list.clone()
    } else {
        vec![value]
    };
    for row in rows {
        let platform = row.get("platform").and_then(|v| v.as_str()).unwrap_or("chat");
        let user = row
            .get("displayName")
            .or_else(|| row.get("user"))
            .and_then(|v| v.as_str())
            .unwrap_or("viewer");
        let text = row.get("text").and_then(|v| v.as_str()).unwrap_or("");
        if !text.is_empty() {
            hub.push(ChatLine {
                platform: platform.to_string(),
                user: user.to_string(),
                text: text.to_string(),
            });
        }
    }
}

pub fn parse_twitch_privmsg(line: &str) -> Option<ChatLine> {
    let privmsg = line.find(" PRIVMSG ")?;
    let text = line.split(" :").nth(1)?.to_string();
    let prefix = if line.starts_with('@') {
        line.split_whitespace().nth(1).unwrap_or("")
    } else {
        line.split_whitespace().next().unwrap_or("")
    };
    let user = prefix.trim_start_matches(':').split('!').next().unwrap_or("twitch");
    let _ = privmsg;
    Some(ChatLine { platform: "Twitch".into(), user: user.into(), text })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn twitch_privmsg_becomes_a_chat_line() {
        let line = ":dana!dana@dana.tmi.twitch.tv PRIVMSG #dankc :hello there";
        let parsed = parse_twitch_privmsg(line).unwrap();
        assert_eq!(parsed.user, "dana");
        assert_eq!(parsed.text, "hello there");
        assert_eq!(parsed.platform, "Twitch");
    }
}
