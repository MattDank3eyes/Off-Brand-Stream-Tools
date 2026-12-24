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
            let origin2 = origin.clone();
            thread::spawn(move || hub2.read_kick(&channel, &origin2));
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
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(8))
            .build();
        while !self.stop.load(Ordering::SeqCst) {
            let res = agent
                .get(&url)
                .set("cookie", cookie)
                .set("accept", "text/event-stream")
                .call();
            let Ok(res) = res else {
                *self.note.lock() = "Hosted chat stream did not open.".into();
                self.wait_reconnect();
                continue;
            };
            if res.status() != 200 {
                *self.note.lock() = format!("Hosted chat stream returned {}.", res.status());
                self.wait_reconnect();
                continue;
            }
            *self.note.lock() = "Reading hosted chat.".into();
            let mut reader = BufReader::new(res.into_reader());
            let mut event = String::new();
            loop {
                if self.stop.load(Ordering::SeqCst) {
                    return;
                }
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let line = line.trim_end_matches(['\r', '\n']);
                        if let Some(name) = line.strip_prefix("event: ") {
                            event = name.to_string();
                        } else if let Some(data) = line.strip_prefix("data: ") {
                            if event == "history" || event == "chat" || event == "message" {
                                ingest_json(self, data);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            if self.stop.load(Ordering::SeqCst) {
                return;
            }
            *self.note.lock() = "Hosted chat reconnecting.".into();
            self.wait_reconnect();
        }
    }

    fn wait_reconnect(&self) {
        for _ in 0..20 {
            if self.stop.load(Ordering::SeqCst) {
                return;
            }
            thread::sleep(Duration::from_millis(250));
        }
    }

    fn read_twitch(&self, channel: &str) {
        let channel = channel.trim().trim_start_matches('#').to_ascii_lowercase();
        if channel.is_empty() {
            return;
        }
        crate::tls::install();
        let url = "wss://irc-ws.chat.twitch.tv:443";
        while !self.stop.load(Ordering::SeqCst) {
            let Ok((mut socket, _)) = tungstenite::connect(url) else {
                *self.note.lock() = "Twitch chat did not connect.".into();
                self.wait_reconnect();
                continue;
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
            if self.stop.load(Ordering::SeqCst) {
                return;
            }
            *self.note.lock() = "Twitch chat reconnecting.".into();
            self.wait_reconnect();
        }
    }

    fn read_kick(&self, channel: &str, origin: &str) {
        let slug = channel.trim().trim_start_matches('@').to_ascii_lowercase();
        if slug.is_empty() {
            return;
        }
        crate::tls::install();
        while !self.stop.load(Ordering::SeqCst) {
            match kick_chatroom(&slug, origin) {
                Ok((chatroom_id, channel_id)) => {
                    *self.note.lock() = format!("Reading Kick chat for {slug}.");
                    if self.pump_kick_pusher(chatroom_id, channel_id).is_ok() {
                        continue;
                    }
                    *self.note.lock() = "Kick chat reconnecting.".into();
                }
                Err(note) => {
                    *self.note.lock() = note;
                }
            }
            for _ in 0..20 {
                if self.stop.load(Ordering::SeqCst) {
                    return;
                }
                thread::sleep(Duration::from_millis(250));
            }
        }
    }

    fn pump_kick_pusher(&self, chatroom_id: u64, channel_id: u64) -> Result<(), ()> {
        let url = kick_pusher_url(channel_id);
        let Ok((mut socket, _)) = tungstenite::connect(&url) else {
            return Err(());
        };
        if let tungstenite::stream::MaybeTlsStream::Rustls(stream) = socket.get_mut() {
            let _ = stream.get_ref().set_read_timeout(Some(Duration::from_millis(500)));
        }
        let mut subscribed = false;
        while !self.stop.load(Ordering::SeqCst) {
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
    Some(ChatLine {
        platform: "Kick".into(),
        user: user.into(),
        text: body.into(),
    })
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
}
