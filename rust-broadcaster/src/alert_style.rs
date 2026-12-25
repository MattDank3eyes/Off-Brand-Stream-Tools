use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const THEMES: [&str; 7] = ["neon", "glass", "sunset", "cyber", "royal", "fire", "minimal"];
pub const ANIMATIONS: [&str; 6] = ["slide", "pop", "fade", "bounce", "zoom", "rise"];
pub const SOUNDS: [&str; 7] = ["none", "chime", "coin", "levelup", "fanfare", "bell", "whoosh"];
pub const VISUALS: [&str; 7] = [
    "none",
    "lib:confetti",
    "lib:coins",
    "lib:money",
    "lib:hearts",
    "lib:sparkles",
    "lib:fireworks",
];
pub const DON_TYPES: [&str; 5] = ["tip", "rant", "superchat", "kicks", "bits"];
pub const SIZES: [&str; 3] = ["normal", "big", "huge"];
pub const MAX_TIERS: usize = 5;
pub const THEME_LABELS: [(&str, &str); 7] = [
    ("neon", "Neon"),
    ("glass", "Glass"),
    ("sunset", "Sunset"),
    ("cyber", "Cyber"),
    ("royal", "Royal"),
    ("fire", "Fire"),
    ("minimal", "Minimal"),
];
pub const ANIMATION_LABELS: [(&str, &str); 6] = [
    ("slide", "Slide down"),
    ("pop", "Pop"),
    ("fade", "Fade"),
    ("bounce", "Bounce"),
    ("zoom", "Zoom"),
    ("rise", "Rise up"),
];
pub const SOUND_LABELS: [(&str, &str); 7] = [
    ("none", "No sound"),
    ("chime", "Chime"),
    ("coin", "Coin"),
    ("levelup", "Level up"),
    ("fanfare", "Fanfare"),
    ("bell", "Bell"),
    ("whoosh", "Whoosh"),
];
pub const VISUAL_LABELS: [(&str, &str); 7] = [
    ("none", "No visual"),
    ("lib:confetti", "Confetti"),
    ("lib:coins", "Coin shower"),
    ("lib:money", "Money rain"),
    ("lib:hearts", "Hearts"),
    ("lib:sparkles", "Sparkles"),
    ("lib:fireworks", "Fireworks"),
];

fn has(set: &[&str], value: &str) -> bool {
    set.iter().any(|item| *item == value)
}

fn media_id_ok(id: &str) -> bool {
    let len = id.len();
    (16..=64).contains(&len) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn sound_ok(value: &str) -> bool {
    has(&SOUNDS, value) || value.strip_prefix("media:").is_some_and(media_id_ok)
}

fn visual_ok(value: &str) -> bool {
    has(&VISUALS, value) || value.strip_prefix("media:").is_some_and(media_id_ok)
}

fn default_theme() -> String {
    "neon".into()
}
fn default_animation() -> String {
    "slide".into()
}
fn default_duration() -> u32 {
    6000
}
fn default_sound() -> String {
    "none".into()
}
fn default_visual() -> String {
    "none".into()
}
fn default_volume() -> u8 {
    80
}
fn default_tier_theme() -> String {
    "neon".into()
}
fn default_tier_animation() -> String {
    "pop".into()
}
fn default_tier_size() -> String {
    "big".into()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TypeOverride {
    #[serde(default)]
    pub visual: String,
    #[serde(default)]
    pub sound: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AlertTier {
    pub min: f64,
    #[serde(default = "default_tier_theme")]
    pub theme: String,
    #[serde(default = "default_tier_animation")]
    pub animation: String,
    #[serde(default = "default_sound")]
    pub sound: String,
    #[serde(default)]
    pub visual: String,
    #[serde(default = "default_tier_size")]
    pub size: String,
    #[serde(default)]
    pub duration_ms: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AlertStyle {
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_animation")]
    pub animation: String,
    #[serde(default = "default_duration")]
    pub duration_ms: u32,
    #[serde(default = "default_sound")]
    pub sound: String,
    #[serde(default = "default_visual")]
    pub visual: String,
    #[serde(default = "default_volume")]
    pub volume: u8,
    #[serde(default)]
    pub tiers: Vec<AlertTier>,
    #[serde(default)]
    pub types: BTreeMap<String, TypeOverride>,
}

impl Default for AlertStyle {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            animation: default_animation(),
            duration_ms: default_duration(),
            sound: default_sound(),
            visual: default_visual(),
            volume: default_volume(),
            tiers: Vec::new(),
            types: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct AlertLook {
    pub theme: String,
    pub animation: String,
    pub sound: String,
    pub visual: String,
    pub size: String,
    pub duration_ms: u32,
}

#[derive(Clone, Debug, Default)]
pub struct StyleEvent {
    pub event_type: String,
    pub platform: String,
    pub amount: f64,
    pub bits: u32,
}

pub fn normalize(value: &Value) -> AlertStyle {
    let obj = value.as_object();
    let get = |key: &str| obj.and_then(|map| map.get(key));
    let theme = get("theme")
        .and_then(Value::as_str)
        .filter(|s| has(&THEMES, s))
        .unwrap_or("neon")
        .to_string();
    let animation = get("animation")
        .and_then(Value::as_str)
        .filter(|s| has(&ANIMATIONS, s))
        .unwrap_or("slide")
        .to_string();
    let duration_ms = get("duration_ms")
        .and_then(Value::as_u64)
        .filter(|n| (2000..=30000).contains(n))
        .unwrap_or(6000) as u32;
    let sound = match get("sound") {
        None => "none".into(),
        Some(Value::String(s)) if sound_ok(s) => s.clone(),
        _ => "none".into(),
    };
    let visual = match get("visual") {
        None => "none".into(),
        Some(Value::String(s)) if visual_ok(s) => s.clone(),
        Some(other) => visual_from_overlay(other),
    };
    let volume = get("volume")
        .and_then(Value::as_u64)
        .filter(|n| *n <= 100)
        .unwrap_or(80) as u8;
    let mut types = BTreeMap::new();
    if let Some(map) = get("types").and_then(Value::as_object) {
        for key in DON_TYPES {
            if let Some(row) = map.get(key).and_then(Value::as_object) {
                let visual = inherit_visual(row.get("visual"));
                let sound = inherit_sound(row.get("sound"));
                if !visual.is_empty() || !sound.is_empty() {
                    types.insert(key.to_string(), TypeOverride { visual, sound });
                }
            }
        }
    }
    let mut tiers = Vec::new();
    if let Some(rows) = get("tiers").and_then(Value::as_array) {
        for row in rows.iter().take(MAX_TIERS) {
            let Some(obj) = row.as_object() else { continue };
            let min = obj.get("min").and_then(Value::as_f64).unwrap_or(0.0);
            if min <= 0.0 {
                continue;
            }
            let min = (min * 100.0).round() / 100.0;
            let theme = obj
                .get("theme")
                .and_then(Value::as_str)
                .filter(|s| has(&THEMES, s))
                .unwrap_or("neon")
                .to_string();
            let animation = obj
                .get("animation")
                .and_then(Value::as_str)
                .filter(|s| has(&ANIMATIONS, s))
                .unwrap_or("pop")
                .to_string();
            let sound = obj
                .get("sound")
                .map(sound_from_overlay)
                .unwrap_or_else(|| "none".into());
            let visual = inherit_visual(obj.get("visual"));
            let size = obj
                .get("size")
                .and_then(Value::as_str)
                .filter(|s| has(&SIZES, s))
                .unwrap_or("big")
                .to_string();
            let duration_ms = obj
                .get("duration_ms")
                .and_then(Value::as_u64)
                .filter(|n| (2000..=30000).contains(n))
                .map(|n| n as u32);
            tiers.push(AlertTier {
                min,
                theme,
                animation,
                sound,
                visual,
                size,
                duration_ms,
            });
        }
    }
    tiers.sort_by(|a, b| a.min.partial_cmp(&b.min).unwrap_or(std::cmp::Ordering::Equal));
    AlertStyle {
        theme,
        animation,
        duration_ms,
        sound,
        visual: if visual_ok(&visual) { visual } else { "none".into() },
        volume,
        tiers,
        types,
    }
}

pub fn normalize_style(style: &AlertStyle) -> AlertStyle {
    normalize(&serde_json::to_value(style).unwrap_or(Value::Null))
}

fn inherit_sound(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) if s.is_empty() => String::new(),
        Some(other) => {
            let sound = sound_from_overlay(other);
            if sound_ok(&sound) {
                sound
            } else {
                String::new()
            }
        }
    }
}

fn inherit_visual(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) if s.is_empty() => String::new(),
        Some(other) => {
            let visual = visual_from_overlay(other);
            if visual.is_empty() || visual == "none" {
                if matches!(other, Value::String(s) if s.is_empty()) {
                    String::new()
                } else if visual_ok(&visual) {
                    visual
                } else {
                    String::new()
                }
            } else if visual_ok(&visual) {
                visual
            } else {
                String::new()
            }
        }
    }
}

fn sound_from_overlay(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        if sound_ok(s) {
            return s.to_string();
        }
        if let Some(id) = s.strip_prefix("/media/") {
            if media_id_ok(id) {
                return format!("media:{id}");
            }
        }
        return "none".into();
    }
    "none".into()
}

fn visual_from_overlay(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        if visual_ok(s) {
            return s.to_string();
        }
        return visual_from_url(s);
    }
    if let Some(obj) = value.as_object() {
        if obj.get("type").and_then(Value::as_str) == Some("none") {
            return "none".into();
        }
        if let Some(url) = obj.get("url").and_then(Value::as_str) {
            return visual_from_url(url);
        }
    }
    "none".into()
}

fn visual_from_url(url: &str) -> String {
    if url.is_empty() {
        return "none".into();
    }
    if let Some(name) = url.strip_prefix("/static/am-").and_then(|rest| rest.strip_suffix(".svg")) {
        let key = format!("lib:{name}");
        if visual_ok(&key) {
            return key;
        }
    }
    if let Some(id) = url.strip_prefix("/media/") {
        if media_id_ok(id) {
            return format!("media:{id}");
        }
    }
    "none".into()
}

pub fn don_type(event: &StyleEvent) -> Option<&'static str> {
    let kind = if event.event_type.is_empty() {
        "tip"
    } else {
        event.event_type.as_str()
    };
    if kind == "rant" || kind == "kicks" {
        return Some(if kind == "rant" { "rant" } else { "kicks" });
    }
    if kind != "tip" {
        return None;
    }
    if event.bits > 0 {
        return Some("bits");
    }
    if event.platform == "youtube" {
        return Some("superchat");
    }
    Some("tip")
}

pub fn style_for(style: &AlertStyle, event: &StyleEvent) -> AlertLook {
    let money = {
        let kind = if event.event_type.is_empty() {
            "tip"
        } else {
            event.event_type.as_str()
        };
        kind == "tip" || kind == "rant"
    };
    let mut look = AlertLook {
        theme: style.theme.clone(),
        animation: style.animation.clone(),
        sound: style.sound.clone(),
        visual: style.visual.clone(),
        size: "normal".into(),
        duration_ms: style.duration_ms,
    };
    if let Some(kind) = don_type(event) {
        if let Some(over) = style.types.get(kind) {
            if !over.visual.is_empty() {
                look.visual = over.visual.clone();
            }
            if !over.sound.is_empty() {
                look.sound = over.sound.clone();
            }
        }
    }
    if money {
        let mut tier = None;
        for row in &style.tiers {
            if event.amount >= row.min {
                tier = Some(row);
            }
        }
        if let Some(row) = tier {
            look.theme = row.theme.clone();
            look.animation = row.animation.clone();
            if !row.sound.is_empty() && row.sound != "none" {
                look.sound = row.sound.clone();
            }
            if !row.visual.is_empty() {
                look.visual = row.visual.clone();
            }
            look.size = row.size.clone();
            if let Some(duration) = row.duration_ms {
                look.duration_ms = duration;
            }
        }
    }
    look
}

pub fn enter_ms(animation: &str) -> u32 {
    if animation == "bounce" {
        900
    } else {
        600
    }
}

pub const EXIT_MS: u32 = 450;

pub fn total_ms(look: &AlertLook) -> u32 {
    look.duration_ms.saturating_add(EXIT_MS)
}

pub fn fetch_website(origin: &str, cookie: &str) -> Result<AlertStyle, String> {
    if cookie.is_empty() {
        return Err("Sign in to sync alert style.".into());
    }
    crate::tls::install();
    let html = ureq::get(&format!("{origin}/alerts"))
        .set("cookie", cookie)
        .set("accept", "text/html")
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| e.to_string())?
        .into_string()
        .map_err(|e| e.to_string())?;
    if let Some(token) = overlay_token(&html) {
        if let Ok(style) = fetch_overlay_style(origin, &token) {
            return Ok(style);
        }
    }
    parse_alerts_html(&html).ok_or_else(|| "Alert style was not on the Alerts page.".into())
}

fn overlay_token(html: &str) -> Option<String> {
    let rest = html.split("/overlay/").nth(1)?;
    let token: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    if token.len() >= 20 {
        Some(token)
    } else {
        None
    }
}

fn fetch_overlay_style(origin: &str, token: &str) -> Result<AlertStyle, String> {
    let ws_origin = if let Some(rest) = origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        origin.to_string()
    };
    let url = format!("{}/ws/{token}", ws_origin.trim_end_matches('/'));
    let (mut socket, _) = tungstenite::connect(&url).map_err(|e| e.to_string())?;
    if let tungstenite::stream::MaybeTlsStream::Rustls(stream) = socket.get_mut() {
        let _ = stream
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(4)));
    }
    for _ in 0..8 {
        match socket.read() {
            Ok(tungstenite::Message::Text(text)) => {
                let value: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                if value.get("type").and_then(Value::as_str) == Some("config") {
                    let style = value.get("style").cloned().unwrap_or(Value::Null);
                    let _ = socket.close(None);
                    return Ok(normalize(&style));
                }
            }
            Ok(_) => {}
            Err(err) => return Err(err.to_string()),
        }
    }
    Err("Overlay config did not arrive.".into())
}

pub fn parse_alerts_html(html: &str) -> Option<AlertStyle> {
    let theme = checked_radio(html, "theme").unwrap_or_else(|| "neon".into());
    let animation = selected_option(html, "animation").unwrap_or_else(|| "slide".into());
    let duration_s = input_value(html, "duration_s")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(6.0);
    let duration_ms = ((duration_s * 1000.0).round() as u32).clamp(2000, 30000);
    let sound = selected_option(html, "sound").unwrap_or_else(|| "none".into());
    let visual = selected_option(html, "visual").unwrap_or_else(|| "none".into());
    let volume = input_value(html, "volume")
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(80)
        .min(100);
    let mut types = serde_json::Map::new();
    for key in DON_TYPES {
        let visual = selected_option(html, &format!("type_visual_{key}")).unwrap_or_default();
        let sound = selected_option(html, &format!("type_sound_{key}")).unwrap_or_default();
        if !visual.is_empty() || !sound.is_empty() {
            types.insert(
                key.to_string(),
                serde_json::json!({ "visual": visual, "sound": sound }),
            );
        }
    }
    let mut tiers = Vec::new();
    for i in 0..MAX_TIERS {
        let Some(raw) = input_value(html, &format!("tier_min_{i}")) else {
            continue;
        };
        if raw.trim().is_empty() {
            continue;
        }
        let Ok(min) = raw.parse::<f64>() else { continue };
        if min <= 0.0 {
            continue;
        }
        let duration = input_value(html, &format!("tier_duration_{i}")).unwrap_or_default();
        let duration_ms = duration
            .parse::<f64>()
            .ok()
            .map(|s| (s * 1000.0).round() as u32)
            .filter(|n| (2000..=30000).contains(n));
        tiers.push(serde_json::json!({
            "min": min,
            "theme": selected_option(html, &format!("tier_theme_{i}")).unwrap_or_else(|| "neon".into()),
            "animation": selected_option(html, &format!("tier_animation_{i}")).unwrap_or_else(|| "pop".into()),
            "sound": selected_option(html, &format!("tier_sound_{i}")).unwrap_or_else(|| "none".into()),
            "visual": selected_option(html, &format!("tier_visual_{i}")).unwrap_or_default(),
            "size": selected_option(html, &format!("tier_size_{i}")).unwrap_or_else(|| "big".into()),
            "duration_ms": duration_ms,
        }));
    }
    Some(normalize(&serde_json::json!({
        "theme": theme,
        "animation": animation,
        "duration_ms": duration_ms,
        "sound": sound,
        "visual": visual,
        "volume": volume,
        "types": types,
        "tiers": tiers,
    })))
}

fn checked_radio(html: &str, name: &str) -> Option<String> {
    let needle = format!("name=\"{name}\"");
    let mut rest = html;
    while let Some(at) = rest.find(&needle) {
        let start = rest[..at].rfind('<').unwrap_or(0);
        let tag = &rest[start..];
        let end = tag.find('>').unwrap_or(tag.len());
        let tag = &tag[..end];
        if tag.contains("checked") {
            if let Some(value) = attr(tag, "value") {
                return Some(value);
            }
        }
        rest = &rest[at + needle.len()..];
    }
    None
}

fn selected_option(html: &str, name: &str) -> Option<String> {
    let needle = format!("name=\"{name}\"");
    let at = html.find(&needle)?;
    let after = &html[at..];
    let end = after.find("</select>").unwrap_or(after.len());
    let block = &after[..end];
    let mut rest = block;
    while let Some(opt) = rest.find("<option") {
        let tag_end = rest[opt..].find('>').unwrap_or(rest[opt..].len());
        let tag = &rest[opt..opt + tag_end];
        if tag.contains("selected") {
            return attr(tag, "value");
        }
        rest = &rest[opt + 7..];
    }
    None
}

fn input_value(html: &str, name: &str) -> Option<String> {
    let needle = format!("name=\"{name}\"");
    let at = html.find(&needle)?;
    let start = html[..at].rfind('<').unwrap_or(0);
    let tag = &html[start..];
    let end = tag.find('>').unwrap_or(tag.len());
    attr(&tag[..end], "value")
}

fn attr(tag: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=\"");
    let at = tag.find(&needle)? + needle.len();
    let end = tag[at..].find('"')? + at;
    Some(tag[at..end].to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(kind: &str, platform: &str, amount: f64, bits: u32) -> StyleEvent {
        StyleEvent {
            event_type: kind.into(),
            platform: platform.into(),
            amount,
            bits,
        }
    }

    #[test]
    fn normalize_defaults_and_rejects_unknown_values() {
        let style = normalize(&serde_json::json!({}));
        assert_eq!(style.theme, "neon");
        assert_eq!(style.animation, "slide");
        assert_eq!(style.duration_ms, 6000);
        assert_eq!(style.sound, "none");
        assert_eq!(style.visual, "none");
        assert_eq!(style.volume, 80);
        let bad = normalize(&serde_json::json!({
            "theme": "<x>",
            "animation": "spin",
            "sound": "javascript:1",
            "visual": "lib:../../etc",
            "duration_ms": 100,
            "volume": 140
        }));
        assert_eq!(bad.theme, "neon");
        assert_eq!(bad.animation, "slide");
        assert_eq!(bad.sound, "none");
        assert_eq!(bad.visual, "none");
        assert_eq!(bad.duration_ms, 6000);
        assert_eq!(bad.volume, 80);
    }

    #[test]
    fn don_type_matches_website_mapping() {
        assert_eq!(don_type(&ev("tip", "stripe", 5.0, 0)), Some("tip"));
        assert_eq!(don_type(&ev("tip", "youtube", 5.0, 0)), Some("superchat"));
        assert_eq!(don_type(&ev("tip", "twitch", 0.0, 100)), Some("bits"));
        assert_eq!(don_type(&ev("rant", "rumble", 10.0, 0)), Some("rant"));
        assert_eq!(don_type(&ev("kicks", "kick", 0.0, 0)), Some("kicks"));
        assert_eq!(don_type(&ev("follow", "twitch", 0.0, 0)), None);
    }

    #[test]
    fn types_and_highest_tier_resolve_like_the_overlay() {
        let style = normalize(&serde_json::json!({
            "theme": "cyber",
            "animation": "pop",
            "sound": "coin",
            "visual": "lib:coins",
            "duration_ms": 7000,
            "types": {
                "rant": { "visual": "lib:hearts", "sound": "bell" },
                "superchat": { "visual": "lib:sparkles", "sound": "" }
            },
            "tiers": [
                { "min": 50, "theme": "fire", "animation": "zoom", "sound": "fanfare", "visual": "lib:fireworks", "size": "huge", "duration_ms": 9000 },
                { "min": 10, "theme": "royal", "animation": "bounce", "sound": "none", "visual": "", "size": "big" }
            ]
        }));
        assert_eq!(style.tiers[0].min, 10.0);
        let small = style_for(&style, &ev("tip", "stripe", 5.0, 0));
        assert_eq!(small.theme, "cyber");
        assert_eq!(small.sound, "coin");
        assert_eq!(small.visual, "lib:coins");
        assert_eq!(small.size, "normal");
        let mid = style_for(&style, &ev("tip", "stripe", 12.0, 0));
        assert_eq!(mid.theme, "royal");
        assert_eq!(mid.animation, "bounce");
        assert_eq!(mid.sound, "coin");
        assert_eq!(mid.visual, "lib:coins");
        assert_eq!(mid.size, "big");
        let high = style_for(&style, &ev("tip", "stripe", 50.0, 0));
        assert_eq!(high.theme, "fire");
        assert_eq!(high.sound, "fanfare");
        assert_eq!(high.visual, "lib:fireworks");
        assert_eq!(high.size, "huge");
        assert_eq!(high.duration_ms, 9000);
        let rant = style_for(&style, &ev("rant", "rumble", 4.0, 0));
        assert_eq!(rant.sound, "bell");
        assert_eq!(rant.visual, "lib:hearts");
        let superchat = style_for(&style, &ev("tip", "youtube", 5.0, 0));
        assert_eq!(superchat.visual, "lib:sparkles");
        assert_eq!(superchat.sound, "coin");
        let kicks = style_for(&style, &ev("kicks", "kick", 0.0, 0));
        assert_eq!(kicks.theme, "cyber");
        assert_eq!(kicks.size, "normal");
    }

    #[test]
    fn overlay_style_urls_round_trip_to_schema_keys() {
        let style = normalize(&serde_json::json!({
            "theme": "glass",
            "animation": "rise",
            "sound": "chime",
            "visual": { "url": "/static/am-confetti.svg", "type": "image" },
            "types": { "bits": { "visual": { "url": "/static/am-hearts.svg", "type": "image" }, "sound": "whoosh" } },
            "tiers": [{ "min": 25, "theme": "royal", "animation": "zoom", "sound": "fanfare", "visual": { "url": "/static/am-fireworks.svg", "type": "image" }, "size": "huge", "duration_ms": null }]
        }));
        assert_eq!(style.visual, "lib:confetti");
        assert_eq!(style.types["bits"].visual, "lib:hearts");
        assert_eq!(style.tiers[0].visual, "lib:fireworks");
        assert_eq!(style.theme, "glass");
        assert_eq!(style.animation, "rise");
    }

    #[test]
    fn alerts_html_form_parses_saved_style() {
        let html = r#"
            <input type="radio" name="theme" value="neon">
            <input type="radio" name="theme" value="sunset" checked>
            <select name="animation"><option value="slide">Slide</option><option value="fade" selected>Fade</option></select>
            <input type="number" name="duration_s" value="7.5">
            <input type="range" name="volume" value="60">
            <select name="sound"><option value="none">No sound</option><option value="coin" selected>Coin</option></select>
            <select name="visual"><option value="none">No visual</option><option value="lib:coins" selected>Coin shower</option></select>
            <select name="type_visual_rant"><option value="" selected>Same as default</option></select>
            <select name="type_sound_rant"><option value="" selected>Same as default</option><option value="bell">Bell</option></select>
            <input type="number" name="tier_min_0" value="25">
            <select name="tier_theme_0"><option value="royal" selected>Royal</option></select>
            <select name="tier_animation_0"><option value="zoom" selected>Zoom</option></select>
            <select name="tier_sound_0"><option value="fanfare" selected>Fanfare</option></select>
            <select name="tier_visual_0"><option value="" selected>Same as default</option></select>
            <select name="tier_size_0"><option value="huge" selected>Huge</option></select>
            <input type="number" name="tier_duration_0" value="">
        "#;
        let style = parse_alerts_html(html).unwrap();
        assert_eq!(style.theme, "sunset");
        assert_eq!(style.animation, "fade");
        assert_eq!(style.duration_ms, 7500);
        assert_eq!(style.volume, 60);
        assert_eq!(style.sound, "coin");
        assert_eq!(style.visual, "lib:coins");
        assert_eq!(style.tiers[0].min, 25.0);
        assert_eq!(style.tiers[0].theme, "royal");
        assert_eq!(style.tiers[0].size, "huge");
    }
}
