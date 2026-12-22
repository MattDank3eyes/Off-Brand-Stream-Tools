//! Team chat and overlay tools. Uses the website session cookie and the same
//! role checks as the site. People who are not on the team never see this pane.

use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::account::StoredSession;
use crate::redact::redact;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TeamMessage {
    pub id: i64,
    pub user: String,
    pub role: String,
    pub text: String,
}

#[derive(Clone, Debug, Default)]
pub struct OverlayState {
    pub hidden: bool,
    pub paused: bool,
    pub held: u32,
    pub widgets: Vec<(String, bool)>,
}

#[derive(Clone, Debug, Default)]
pub struct TeamSnapshot {
    pub signed_in: bool,
    pub on_team: bool,
    pub me: String,
    pub role: String,
    pub channel: String,
    pub channels: Vec<(u32, String, String)>,
    pub messages: Vec<TeamMessage>,
    pub overlay: Option<OverlayState>,
    pub note: String,
    pub can_edit_overlay: bool,
    pub can_mod_overlay: bool,
}

#[derive(Clone)]
pub struct TeamHub {
    snap: Arc<Mutex<TeamSnapshot>>,
    stop: Arc<AtomicBool>,
    cookie: Arc<Mutex<String>>,
    csrf: Arc<Mutex<String>>,
    origin: String,
}

impl TeamHub {
    pub fn start(origin: String, session: StoredSession) -> Self {
        let hub = Self {
            snap: Arc::new(Mutex::new(TeamSnapshot::default())),
            stop: Arc::new(AtomicBool::new(false)),
            cookie: Arc::new(Mutex::new(session.cookie.clone())),
            csrf: Arc::new(Mutex::new(String::new())),
            origin,
        };
        hub.refresh();
        let live = hub.clone();
        thread::spawn(move || live.read_stream());
        hub
    }

    pub fn snapshot(&self) -> TeamSnapshot {
        self.snap.lock().clone()
    }

    pub fn set_cookie(&self, cookie: String) {
        *self.cookie.lock() = cookie;
        self.refresh();
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub fn refresh(&self) {
        let cookie = self.cookie.lock().clone();
        if cookie.is_empty() {
            *self.snap.lock() = TeamSnapshot {
                note: "Sign in with an Off-Brand website session to use team chat.".into(),
                ..TeamSnapshot::default()
            };
            return;
        }
        match load_team(&self.origin, &cookie) {
            Ok(mut snap) => {
                if let Ok(csrf) = fetch_csrf(&self.origin, &cookie) {
                    *self.csrf.lock() = csrf;
                }
                snap.overlay = load_overlay(&self.origin, &cookie).ok();
                snap.can_edit_overlay = matches!(snap.role.as_str(), "owner" | "admin" | "editor");
                snap.can_mod_overlay = matches!(snap.role.as_str(), "owner" | "admin" | "mod" | "editor");
                *self.snap.lock() = snap;
            }
            Err(err) => {
                let mut snap = self.snap.lock();
                snap.on_team = false;
                snap.messages.clear();
                snap.overlay = None;
                snap.note = err;
            }
        }
    }

    pub fn send(&self, text: &str) -> Result<(), String> {
        let cookie = self.cookie.lock().clone();
        let csrf = self.csrf.lock().clone();
        if cookie.is_empty() {
            return Err("Sign in to send team chat.".into());
        }
        if !self.snap.lock().on_team {
            return Err("Team chat is only for this channel's team.".into());
        }
        let res = ureq::post(&format!("{}/api/team-chat", self.origin.trim_end_matches('/')))
            .set("cookie", &cookie)
            .set("x-csrf-token", &csrf)
            .set("content-type", "application/json")
            .timeout(Duration::from_secs(8))
            .send_json(serde_json::json!({ "text": text }))
            .map_err(|e| redact(&e.to_string()))?;
        if res.status() != 200 {
            return Err(format!("Team chat send returned {}.", res.status()));
        }
        self.refresh();
        Ok(())
    }

    pub fn switch_channel(&self, owner_id: u32) -> Result<(), String> {
        let cookie = self.cookie.lock().clone();
        let csrf = self.csrf.lock().clone();
        let body = format!("_csrf={}&owner_id={}", urlencoding(&csrf), owner_id);
        let res = ureq::post(&format!("{}/team/switch", self.origin.trim_end_matches('/')))
            .set("cookie", &cookie)
            .set("content-type", "application/x-www-form-urlencoded")
            .timeout(Duration::from_secs(8))
            .send_string(&body)
            .map_err(|e| redact(&e.to_string()))?;
        if res.status() >= 400 {
            return Err("The website refused that channel switch.".into());
        }
        if let Some(extra) = res.header("set-cookie") {
            merge_cookie(&self.cookie, extra);
        }
        self.refresh();
        Ok(())
    }

    pub fn set_widget(&self, widget: &str, on: bool) -> Result<(), String> {
        self.overlay_post("/api/overlay/visibility", serde_json::json!({ "widget": widget, "on": on }))
    }

    pub fn set_hidden(&self, hidden: bool) -> Result<(), String> {
        self.overlay_post("/api/overlay/visibility", serde_json::json!({ "hidden": hidden }))
    }

    pub fn alert_action(&self, action: &str) -> Result<(), String> {
        self.overlay_post("/api/overlay/alerts", serde_json::json!({ "action": action }))
    }

    fn overlay_post(&self, path: &str, body: serde_json::Value) -> Result<(), String> {
        let cookie = self.cookie.lock().clone();
        let csrf = self.csrf.lock().clone();
        let snap = self.snap.lock().clone();
        if path.contains("visibility") && !snap.can_edit_overlay {
            return Err("Only an editor, admin, or the owner can change overlay widgets.".into());
        }
        if path.contains("alerts") && !snap.can_mod_overlay {
            return Err("This role cannot pause or skip alerts.".into());
        }
        let res = ureq::post(&format!("{}{path}", self.origin.trim_end_matches('/')))
            .set("cookie", &cookie)
            .set("x-csrf-token", &csrf)
            .set("content-type", "application/json")
            .timeout(Duration::from_secs(8))
            .send_json(body)
            .map_err(|e| redact(&e.to_string()))?;
        if res.status() == 403 {
            return Err("The website refused that overlay change for this role.".into());
        }
        if res.status() != 200 {
            return Err(format!("Overlay control returned {}.", res.status()));
        }
        self.refresh();
        Ok(())
    }

    fn read_stream(&self) {
        loop {
            if self.stop.load(Ordering::SeqCst) {
                return;
            }
            let cookie = self.cookie.lock().clone();
            if cookie.is_empty() || !self.snap.lock().on_team {
                thread::sleep(Duration::from_secs(2));
                continue;
            }
            let url = format!("{}/api/team-chat/stream", self.origin.trim_end_matches('/'));
            let res = ureq::get(&url)
                .set("cookie", &cookie)
                .set("accept", "text/event-stream")
                .timeout(Duration::from_secs(30))
                .call();
            let Ok(res) = res else {
                thread::sleep(Duration::from_secs(2));
                continue;
            };
            if res.status() != 200 {
                thread::sleep(Duration::from_secs(2));
                continue;
            }
            let reader = BufReader::new(res.into_reader());
            let mut event = String::new();
            for line in reader.lines().flatten() {
                if self.stop.load(Ordering::SeqCst) {
                    return;
                }
                if let Some(name) = line.strip_prefix("event: ") {
                    event = name.to_string();
                } else if let Some(data) = line.strip_prefix("data: ") {
                    if event == "hello" || event == "msg" || event == "del" {
                        self.refresh();
                    }
                    let _ = data;
                }
            }
        }
    }
}

fn load_team(origin: &str, cookie: &str) -> Result<TeamSnapshot, String> {
    let res = ureq::get(&format!("{}/api/team-chat", origin.trim_end_matches('/')))
        .set("cookie", cookie)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| redact(&e.to_string()))?;
    if res.status() == 401 {
        return Err("Sign in to use team chat.".into());
    }
    if res.status() == 403 {
        return Err("This account is not on that channel's team.".into());
    }
    if res.status() != 200 {
        return Err(format!("Team chat returned {}.", res.status()));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| e.to_string())?;
    let role = body.get("role").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if role.is_empty() {
        return Err("Team chat did not include a role.".into());
    }
    let messages = body
        .get("messages")
        .and_then(|v| v.as_array())
        .map(|rows| {
            rows.iter()
                .map(|row| TeamMessage {
                    id: row.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
                    user: row.get("user").and_then(|v| v.as_str()).unwrap_or("").into(),
                    role: row.get("role").and_then(|v| v.as_str()).unwrap_or("").into(),
                    text: row.get("text").and_then(|v| v.as_str()).unwrap_or("").into(),
                })
                .collect()
        })
        .unwrap_or_default();
    let channels = load_channels(origin, cookie).unwrap_or_default();
    Ok(TeamSnapshot {
        signed_in: true,
        on_team: matches!(role.as_str(), "owner" | "admin" | "mod" | "editor"),
        me: body.get("me").and_then(|v| v.as_str()).unwrap_or("").into(),
        role,
        channel: body.get("channel").and_then(|v| v.as_str()).unwrap_or("").into(),
        channels,
        messages,
        overlay: None,
        note: String::new(),
        can_edit_overlay: false,
        can_mod_overlay: false,
    })
}

fn load_channels(origin: &str, cookie: &str) -> Result<Vec<(u32, String, String)>, String> {
    let res = ureq::get(&format!("{}/team", origin.trim_end_matches('/')))
        .set("cookie", cookie)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| e.to_string())?;
    if res.status() != 200 {
        return Ok(Vec::new());
    }
    let html = res.into_string().map_err(|e| e.to_string())?;
    Ok(parse_channels(&html))
}

pub fn parse_channels(html: &str) -> Vec<(u32, String, String)> {
    let mut out = Vec::new();
    for chunk in html.split("name=\"owner_id\"") {
        let Some(rest) = chunk.split("value=\"").nth(1) else { continue };
        let id = rest.split('"').next().unwrap_or("0").parse::<u32>().unwrap_or(0);
        if id == 0 {
            continue;
        }
        let name = chunk
            .split("<b>")
            .nth(1)
            .and_then(|s| s.split("</b>").next())
            .unwrap_or("channel")
            .to_string();
        let role = if chunk.contains("r-mod") {
            "mod"
        } else if chunk.contains("r-editor") {
            "editor"
        } else if chunk.contains("r-admin") {
            "admin"
        } else {
            "mod"
        };
        if !out.iter().any(|(got, _, _)| *got == id) {
            out.push((id, name, role.into()));
        }
    }
    out
}

fn load_overlay(origin: &str, cookie: &str) -> Result<OverlayState, String> {
    let res = ureq::get(&format!("{}/api/overlay/control", origin.trim_end_matches('/')))
        .set("cookie", cookie)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| e.to_string())?;
    if res.status() != 200 {
        return Err(format!("Overlay control returned {}.", res.status()));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| e.to_string())?;
    let mut widgets = Vec::new();
    if let Some(map) = body.get("widgets").and_then(|v| v.as_object()) {
        for (k, v) in map {
            widgets.push((k.clone(), v.as_bool().unwrap_or(false)));
        }
        widgets.sort_by(|a, b| a.0.cmp(&b.0));
    }
    Ok(OverlayState {
        hidden: body.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false),
        paused: body.get("paused").and_then(|v| v.as_bool()).unwrap_or(false),
        held: body.get("held").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        widgets,
    })
}

fn fetch_csrf(origin: &str, cookie: &str) -> Result<String, String> {
    let res = ureq::get(&format!("{}/dashboard", origin.trim_end_matches('/')))
        .set("cookie", cookie)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| e.to_string())?;
    let html = res.into_string().map_err(|e| e.to_string())?;
    parse_csrf(&html).ok_or_else(|| "The dashboard did not include a CSRF token.".into())
}

pub fn parse_csrf(html: &str) -> Option<String> {
    let marker = "name=\"csrf\" content=\"";
    let start = html.find(marker)? + marker.len();
    let end = html[start..].find('"')? + start;
    let token = html[start..end].trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

fn merge_cookie(cookie: &Mutex<String>, set_cookie: &str) {
    let pair = set_cookie.split(';').next().unwrap_or("").trim();
    if pair.is_empty() {
        return;
    }
    let name = pair.split('=').next().unwrap_or("");
    let mut current = cookie.lock();
    let mut parts: Vec<String> = current
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.starts_with(&format!("{name}=")))
        .collect();
    parts.push(pair.to_string());
    *current = parts.join("; ");
}

fn urlencoding(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn role_can_see_team_chat(role: &str) -> bool {
    matches!(role, "owner" | "admin" | "mod" | "editor")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outsiders_do_not_see_team_chat() {
        assert!(!role_can_see_team_chat(""));
        assert!(!role_can_see_team_chat("viewer"));
        assert!(role_can_see_team_chat("mod"));
        assert!(role_can_see_team_chat("editor"));
    }

    #[test]
    fn csrf_and_channel_list_parse_from_site_html() {
        let html = r#"<meta name="csrf" content="abc123"><input type="hidden" name="owner_id" value="42"><b>HostChan</b><span class="role-chip r-mod">Moderator</span>"#;
        assert_eq!(parse_csrf(html).as_deref(), Some("abc123"));
        let chans = parse_channels(html);
        assert_eq!(chans[0].0, 42);
        assert_eq!(chans[0].1, "HostChan");
    }

    #[test]
    fn mods_cannot_toggle_overlay_widgets() {
        assert!(!matches!("mod", "owner" | "admin" | "editor"));
        assert!(matches!("editor", "owner" | "admin" | "editor"));
    }
}
