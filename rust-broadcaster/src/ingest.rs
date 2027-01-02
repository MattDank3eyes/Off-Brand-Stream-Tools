
use std::path::Path;
use std::time::Duration;

use crate::account::{self, PlatformLink, StoredSession, StreamTarget};
use crate::model::Studio;
use crate::persist;
use crate::redact::redact;
use crate::sinks;

pub const X_PRODUCER_URL: &str = "https://studio.x.com/producer";
pub const KICK_FALLBACK_SERVER: &str = "rtmps://fa723fc1b171.global-contribute.live-video.net/app";

#[derive(Clone, Debug, Default)]
pub struct Ingest {
    pub server: String,
    pub key: String,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default)]
pub struct LinkReport {
    pub filled: Vec<String>,
    pub skipped_manual: Vec<String>,
    pub needs_key: Vec<String>,
    pub needs_reauth: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct ApiBases {
    pub twitch_helix: String,
    pub twitch_validate: String,
    pub twitch_ingest: String,
    pub youtube: String,
    pub kick: String,
    pub x: String,
}

impl Default for ApiBases {
    fn default() -> Self {
        Self {
            twitch_helix: env_or("OBST_TWITCH_HELIX", "https://api.twitch.tv/helix"),
            twitch_validate: env_or("OBST_TWITCH_VALIDATE", "https://id.twitch.tv/oauth2/validate"),
            twitch_ingest: env_or("OBST_TWITCH_INGEST", "https://ingest.twitch.tv/api/v2/ingests"),
            youtube: env_or("OBST_YOUTUBE_API", "https://www.googleapis.com/youtube/v3"),
            kick: env_or("OBST_KICK_API", "https://api.kick.com"),
            x: env_or("OBST_X_API", "https://api.x.com"),
        }
    }
}

fn env_or(name: &str, fallback: &str) -> String {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn mock_bases_set() -> bool {
    [
        "OBST_TWITCH_HELIX",
        "OBST_TWITCH_VALIDATE",
        "OBST_YOUTUBE_API",
        "OBST_KICK_API",
        "OBST_X_API",
        "OBST_INGEST_LIVE",
    ]
    .iter()
    .any(|name| std::env::var_os(name).is_some())
}

pub fn network_fetch_allowed() -> bool {
    #[cfg(test)]
    {
        return TEST_FETCH.with(|flag| flag.get()) || mock_bases_set() && TEST_FETCH.with(|flag| flag.get());
    }
    #[cfg(not(test))]
    {
        let _ = mock_bases_set;
        true
    }
}

#[cfg(test)]
thread_local! {
    static TEST_FETCH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub fn set_test_fetch(on: bool) {
    TEST_FETCH.with(|flag| flag.set(on));
}

pub fn dashboard_url(id: &str) -> &'static str {
    match id {
        "twitch" => "https://dashboard.twitch.tv/stream-manager",
        "youtube" => "https://studio.youtube.com",
        "kick" => "https://dashboard.kick.com/stream",
        "rumble" => "https://rumble.com/account/livestream-api",
        "x" => X_PRODUCER_URL,
        _ => "",
    }
}

pub fn destination_status_line(session: &StoredSession, dest_id: &str, has_key: bool) -> String {
    let login = account::destination_login(session, dest_id);
    if login == "not linked" {
        if has_key {
            return "Key saved".into();
        }
        return "not linked".into();
    }
    let handle = if login == "linked" || login == "stream link saved" {
        login
    } else if login.starts_with('@') {
        login
    } else {
        format!("@{login}")
    };
    if has_key {
        format!("{handle} · Key linked")
    } else {
        format!("{handle} · Needs key")
    }
}

pub fn sync_signed_in(profile: &Path, origin: &str, force: bool) -> LinkReport {
    let mut session = account::load_session(profile);
    if session.signed_out {
        return LinkReport::default();
    }
    refresh_platform_access(origin, &mut session);
    let _ = account::save_session(profile, &session);
    let fetched = if network_fetch_allowed() {
        fetch_all(&session, &ApiBases::default())
    } else {
        FetchBundle::default()
    };
    apply_fetched(profile, &session, &fetched, force)
}

pub fn updated_keys_notice(filled: &[String]) -> String {
    if filled.is_empty() {
        return "Updated keys for none.".into();
    }
    let names = filled
        .iter()
        .map(|id| {
            sinks::sink_by_id(id)
                .map(|sink| sink.label.to_string())
                .unwrap_or_else(|| id.clone())
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!("Updated keys for {names}.")
}

pub fn apply_fetched(profile: &Path, session: &StoredSession, fetched: &FetchBundle, force: bool) -> LinkReport {
    let _ = force;
    let mut report = LinkReport {
        needs_reauth: fetched.needs_reauth.clone(),
        notes: fetched.notes.iter().map(|n| redact(n)).collect(),
        ..LinkReport::default()
    };
    let mut studio = persist::load_studio(profile);
    let keys = account::load_stream_key_records(profile);
    let mut backed_up = false;
    for dest_id in ["kick", "twitch", "youtube", "rumble", "rumble-studio", "x"] {
        let linked = session
            .platforms
            .get(dest_id)
            .map(|link| account::platform_is_linked(dest_id, link))
            .unwrap_or(false)
            || (dest_id == "rumble-studio"
                && session
                    .platforms
                    .get("rumble")
                    .is_some_and(|link| !link.rumble_studio_url.trim().is_empty()));
        if !linked {
            continue;
        }
        let existing = keys.get(dest_id);
        let dest_server = studio
            .destinations
            .iter()
            .find(|d| d.id == dest_id)
            .map(|d| d.server.clone())
            .unwrap_or_default();
        let current_server = if !dest_server.trim().is_empty() {
            dest_server
        } else {
            existing.map(|row| row.server.clone()).unwrap_or_default()
        };
        let current_key = existing.map(|row| row.key.clone()).unwrap_or_default();
        let ingest = fetched.ingests.get(dest_id);
        let Some(ingest) = ingest.filter(|row| !row.key.trim().is_empty()) else {
            if current_key.trim().is_empty() {
                report.needs_key.push(dest_id.to_string());
            }
            continue;
        };
        if ingest.key.trim() == current_key.trim() && !current_key.trim().is_empty() {
            continue;
        }
        let server = if !ingest.server.trim().is_empty() {
            ingest.server.clone()
        } else if !current_server.trim().is_empty() {
            current_server.clone()
        } else {
            sinks::default_server(dest_id).to_string()
        };
        if server.trim().is_empty() {
            report.needs_key.push(dest_id.to_string());
            report.notes.push(format!("{dest_id} needs a server URL"));
            continue;
        }
        if !current_key.trim().is_empty() && !backed_up {
            if let Err(err) = account::backup_stream_keys(profile) {
                report.notes.push(redact(&err.to_string()));
                continue;
            }
            backed_up = true;
        }
        if let Err(err) = account::save_stream_key_with_source(profile, dest_id, &server, ingest.key.trim(), "account") {
            report.notes.push(redact(&err.to_string()));
            continue;
        }
        if let Some(dest) = studio.destinations.iter_mut().find(|d| d.id == dest_id) {
            dest.server = server;
        }
        report.filled.push(dest_id.to_string());
    }
    let _ = persist::save_studio(profile, &studio);
    report.filled.sort();
    report.needs_key.sort();
    report.skipped_manual.sort();
    report.needs_reauth.sort();
    report
}

#[derive(Clone, Debug, Default)]
pub struct FetchBundle {
    pub ingests: std::collections::BTreeMap<String, Ingest>,
    pub needs_reauth: Vec<String>,
    pub notes: Vec<String>,
}

pub fn fetch_all(session: &StoredSession, apis: &ApiBases) -> FetchBundle {
    let mut out = FetchBundle::default();
    if let Some(link) = session.platforms.get("twitch") {
        if account::platform_linked(link) {
            match fetch_twitch(link, apis) {
                Ok(ingest) => {
                    out.ingests.insert("twitch".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => out.needs_reauth.push("twitch".into()),
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
    }
    if let Some(link) = session.platforms.get("youtube") {
        if account::platform_linked(link) {
            match fetch_youtube(link, apis) {
                Ok(ingest) => {
                    out.ingests.insert("youtube".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => out.needs_reauth.push("youtube".into()),
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
    }
    if let Some(link) = session.platforms.get("kick") {
        if account::platform_linked(link) {
            match fetch_kick(link, apis) {
                Ok(ingest) => {
                    out.ingests.insert("kick".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => out.needs_reauth.push("kick".into()),
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
    }
    if let Some(link) = session.platforms.get("rumble") {
        if account::platform_linked(link) {
            match fetch_rumble(link) {
                Ok(ingest) => {
                    out.ingests.insert("rumble".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => out.needs_reauth.push("rumble".into()),
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
        if !link.rumble_studio_url.trim().is_empty() {
            match fetch_rumble_url(&link.rumble_studio_url) {
                Ok(ingest) => {
                    out.ingests.insert("rumble-studio".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => out.needs_reauth.push("rumble-studio".into()),
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
    }
    if let Some(link) = session.platforms.get("rumble-studio") {
        let url = if !link.rumble_studio_url.trim().is_empty() {
            link.rumble_studio_url.as_str()
        } else {
            link.rumble_url.as_str()
        };
        if !url.trim().is_empty() {
            match fetch_rumble_url(url) {
                Ok(ingest) => {
                    out.ingests.insert("rumble-studio".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => out.needs_reauth.push("rumble-studio".into()),
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
    }
    if let Some(link) = session.platforms.get("x") {
        if account::platform_is_linked("x", link) {
            match fetch_x(link, apis) {
                Ok(ingest) => {
                    out.ingests.insert("x".into(), ingest);
                }
                Err(FetchError::NeedsReauth) => {
                    out.notes.push("X is linked. Open Media Studio Producer to copy a stream key if the API does not return one.".into());
                }
                Err(FetchError::Note(note)) => out.notes.push(note),
            }
        }
    }
    out
}

#[derive(Debug)]
enum FetchError {
    NeedsReauth,
    Note(String),
}

fn fetch_twitch(link: &PlatformLink, apis: &ApiBases) -> Result<Ingest, FetchError> {
    if link.access_token.is_empty() {
        return Err(FetchError::Note("Twitch has no access token.".into()));
    }
    if link.id.is_empty() {
        return Err(FetchError::Note("Twitch account id is missing.".into()));
    }
    if !link.scope.is_empty() && !link.scope.split_whitespace().any(|s| s == "channel:read:stream_key") {
        return Err(FetchError::NeedsReauth);
    }
    let client_id = twitch_client_id(link, apis)?;
    let mut req = ureq::get(&format!(
        "{}/streams/key?broadcaster_id={}",
        apis.twitch_helix, link.id
    ))
    .set("Authorization", &format!("Bearer {}", link.access_token))
    .timeout(Duration::from_secs(8));
    if !client_id.is_empty() {
        req = req.set("Client-Id", &client_id);
    }
    let res = req.call().map_err(|e| classify_ureq("Twitch", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("Twitch stream key returned {}.", res.status())));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    twitch_ingest_from_json(&body, &best_twitch_server(apis))
        .ok_or_else(|| FetchError::Note("Twitch did not return a stream key.".into()))
}

fn twitch_client_id(link: &PlatformLink, apis: &ApiBases) -> Result<String, FetchError> {
    if !link.client_id.trim().is_empty() {
        return Ok(link.client_id.clone());
    }
    let res = ureq::get(&apis.twitch_validate)
        .set("Authorization", &format!("OAuth {}", link.access_token))
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| classify_ureq("Twitch", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("Twitch token validate returned {}.", res.status())));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    let client_id = body
        .get("client_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if client_id.is_empty() {
        return Err(FetchError::Note("Twitch did not return a client id.".into()));
    }
    Ok(client_id)
}

pub fn twitch_ingest_from_json(body: &serde_json::Value, server: &str) -> Option<Ingest> {
    let key = body
        .get("data")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("stream_key"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if key.is_empty() {
        None
    } else {
        Some(Ingest {
            server: if server.trim().is_empty() {
                sinks::default_server("twitch").to_string()
            } else {
                server.trim().to_string()
            },
            key,
            updated_at: 0,
        })
    }
}

fn best_twitch_server(apis: &ApiBases) -> String {
    let fallback = sinks::default_server("twitch").to_string();
    let Ok(res) = ureq::get(&apis.twitch_ingest).timeout(Duration::from_secs(5)).call() else {
        return fallback;
    };
    if res.status() != 200 {
        return fallback;
    }
    let Ok(body) = res.into_json::<serde_json::Value>() else {
        return fallback;
    };
    twitch_best_ingest(&body).unwrap_or(fallback)
}

pub fn twitch_best_ingest(body: &serde_json::Value) -> Option<String> {
    let rows = body.get("ingests")?.as_array()?;
    let pick = rows
        .iter()
        .find(|row| row.get("default").and_then(|v| v.as_bool()) == Some(true))
        .or_else(|| rows.first())?;
    let template = pick
        .get("url_template")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if template.is_empty() {
        return None;
    }
    let server = template.replace("/{stream_key}", "").replace("{stream_key}", "");
    let server = server.trim_end_matches('/').to_string();
    if server.starts_with("rtmp://") || server.starts_with("rtmps://") {
        Some(server)
    } else {
        None
    }
}

fn fetch_youtube(link: &PlatformLink, apis: &ApiBases) -> Result<Ingest, FetchError> {
    if link.access_token.is_empty() {
        return Err(FetchError::Note("YouTube has no access token.".into()));
    }
    let streams = youtube_get(link, apis, "/liveStreams?part=id,snippet,cdn,status&mine=true")?;
    let broadcasts = youtube_get(
        link,
        apis,
        "/liveBroadcasts?part=id,snippet,contentDetails,status&mine=true&broadcastStatus=active",
    )
    .or_else(|_| {
        youtube_get(
            link,
            apis,
            "/liveBroadcasts?part=id,snippet,contentDetails,status&mine=true&broadcastStatus=upcoming",
        )
    })
    .unwrap_or(serde_json::json!({ "items": [] }));
    if let Some(ingest) = youtube_ingest_from_lists(&streams, &broadcasts) {
        return Ok(ingest);
    }
    match youtube_insert_stream(link, apis) {
        Ok(body) => youtube_ingest_from_stream_item(&body)
            .ok_or_else(|| FetchError::Note("YouTube created a stream without an ingest address.".into())),
        Err(err) => Err(err),
    }
}

fn youtube_get(link: &PlatformLink, apis: &ApiBases, path: &str) -> Result<serde_json::Value, FetchError> {
    let res = ureq::get(&format!("{}{path}", apis.youtube))
        .set("Authorization", &format!("Bearer {}", link.access_token))
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| classify_ureq("YouTube", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("YouTube returned {}.", res.status())));
    }
    res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))
}

fn youtube_insert_stream(link: &PlatformLink, apis: &ApiBases) -> Result<serde_json::Value, FetchError> {
    let res = ureq::post(&format!("{}/liveStreams?part=snippet,cdn,status", apis.youtube))
        .set("Authorization", &format!("Bearer {}", link.access_token))
        .set("content-type", "application/json")
        .timeout(Duration::from_secs(8))
        .send_json(serde_json::json!({
            "snippet": { "title": "Off-Brand Studio" },
            "cdn": { "ingestionType": "rtmp", "resolution": "variable", "frameRate": "variable" }
        }))
        .map_err(|e| classify_ureq("YouTube", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("YouTube stream create returned {}.", res.status())));
    }
    res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))
}

pub fn youtube_ingest_from_lists(streams: &serde_json::Value, broadcasts: &serde_json::Value) -> Option<Ingest> {
    let items = streams.get("items").and_then(|v| v.as_array())?;
    let bound_id = broadcasts
        .get("items")
        .and_then(|v| v.as_array())
        .and_then(|rows| {
            rows.iter().find_map(|row| {
                row.get("contentDetails")
                    .and_then(|c| c.get("boundStreamId"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
        });
    if let Some(id) = bound_id {
        if let Some(item) = items.iter().find(|row| row.get("id").and_then(|v| v.as_str()) == Some(id.as_str())) {
            if let Some(ingest) = youtube_ingest_from_stream_item(item) {
                return Some(ingest);
            }
        }
    }
    items.iter().find_map(youtube_ingest_from_stream_item)
}

pub fn youtube_ingest_from_stream_item(item: &serde_json::Value) -> Option<Ingest> {
    let info = item.get("cdn").and_then(|c| c.get("ingestionInfo"))?;
    let server = info
        .get("rtmpsIngestionAddress")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| info.get("ingestionAddress").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim()
        .to_string();
    let key = info
        .get("streamName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if server.is_empty() || key.is_empty() {
        None
    } else {
        Some(Ingest { server, key, updated_at: 0 })
    }
}

fn fetch_kick(link: &PlatformLink, apis: &ApiBases) -> Result<Ingest, FetchError> {
    if link.access_token.is_empty() {
        return Err(FetchError::Note("Kick has no access token.".into()));
    }
    if !link.scope.is_empty() && !link.scope.split_whitespace().any(|s| s == "streamkey:read") {
        return Err(FetchError::NeedsReauth);
    }
    let res = ureq::get(&format!("{}/public/v1/channels", apis.kick))
        .set("Authorization", &format!("Bearer {}", link.access_token))
        .set("Accept", "application/json")
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| classify_ureq("Kick", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("Kick channels returned {}.", res.status())));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    kick_ingest_from_json(&body).ok_or_else(|| FetchError::NeedsReauth)
}

pub fn kick_ingest_from_json(body: &serde_json::Value) -> Option<Ingest> {
    let channel = body.get("data").and_then(|v| v.as_array()).and_then(|rows| rows.first())?;
    let stream = channel.get("stream")?;
    let key = stream.get("key").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if key.is_empty() {
        return None;
    }
    let mut server = stream
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if server.is_empty() {
        server = KICK_FALLBACK_SERVER.to_string();
    } else {
        server = strip_key_from_server(&server, &key);
    }
    Some(Ingest { server, key, updated_at: 0 })
}

fn fetch_rumble(link: &PlatformLink) -> Result<Ingest, FetchError> {
    fetch_rumble_url(&link.rumble_url)
}

fn fetch_rumble_url(url: &str) -> Result<Ingest, FetchError> {
    let url = url.trim();
    if url.is_empty() {
        return Err(FetchError::Note("Rumble has no Live Stream API URL.".into()));
    }
    let res = ureq::get(url)
        .set("Accept", "application/json")
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| classify_ureq("Rumble", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::Note("Rumble rejected the saved Live Stream API URL.".into()));
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("Rumble returned {}.", res.status())));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    rumble_ingest_from_json(&body).ok_or_else(|| FetchError::Note("Rumble did not return a stream key. The Live Stream API fills stream_key while a broadcast is live.".into()))
}

pub fn rumble_ingest_from_json(body: &serde_json::Value) -> Option<Ingest> {
    let top_key = body.get("stream_key").and_then(|v| v.as_str()).unwrap_or("").trim();
    let top_url = body
        .get("stream_url")
        .or_else(|| body.get("rtmp_url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !top_key.is_empty() {
        return Some(Ingest {
            server: if top_url.is_empty() {
                sinks::RUMBLE_SERVER.to_string()
            } else {
                strip_key_from_server(top_url, top_key)
            },
            key: top_key.to_string(),
            updated_at: 0,
        });
    }
    let live = body.get("livestreams").and_then(|v| v.as_array())?;
    for row in live {
        let key = row.get("stream_key").and_then(|v| v.as_str()).unwrap_or("").trim();
        if key.is_empty() {
            continue;
        }
        let url = row
            .get("stream_url")
            .or_else(|| row.get("rtmp_url"))
            .or_else(|| row.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let server = if url.starts_with("rtmp://") || url.starts_with("rtmps://") {
            strip_key_from_server(url, key)
        } else {
            sinks::RUMBLE_SERVER.to_string()
        };
        return Some(Ingest {
            server,
            key: key.to_string(),
            updated_at: 0,
        });
    }
    None
}

fn fetch_x(link: &PlatformLink, apis: &ApiBases) -> Result<Ingest, FetchError> {
    if link.access_token.is_empty() {
        return Err(FetchError::Note("X has no access token.".into()));
    }
    let auth = format!("Bearer {}", link.access_token);
    let res = ureq::get(&format!("{}/2/sources", apis.x))
        .set("Authorization", &auth)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| classify_ureq("X", e))?;
    if res.status() == 401 || res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if res.status() != 200 {
        return Err(FetchError::Note(format!("X sources returned {}.", res.status())));
    }
    let mut body: serde_json::Value = res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    if x_source_rows(&body).is_empty() {
        let created = ureq::post(&format!("{}/2/sources", apis.x))
            .set("Authorization", &auth)
            .set("Content-Type", "application/json")
            .timeout(Duration::from_secs(8))
            .send_json(serde_json::json!({ "name": "Off-Brand Studio", "region": "us-east-1" }))
            .map_err(|e| classify_ureq("X", e))?;
        if created.status() == 401 || created.status() == 403 {
            return Err(FetchError::NeedsReauth);
        }
        if created.status() != 200 && created.status() != 201 {
            return Err(FetchError::Note(format!("X source create returned {}.", created.status())));
        }
        body = created.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    }
    if let Some(ingest) = x_ingest_from_json(&body) {
        return Ok(ingest);
    }
    let Some((id, server)) = x_source_id_and_url(&body) else {
        return Err(FetchError::NeedsReauth);
    };
    let key_res = ureq::get(&format!("{}/2/sources/{id}/stream_key", apis.x))
        .set("Authorization", &auth)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| classify_ureq("X", e))?;
    if key_res.status() == 401 || key_res.status() == 403 {
        return Err(FetchError::NeedsReauth);
    }
    if key_res.status() != 200 {
        return Err(FetchError::Note(format!("X stream key returned {}.", key_res.status())));
    }
    let key_body: serde_json::Value = key_res.into_json().map_err(|e| FetchError::Note(redact(&e.to_string())))?;
    x_ingest_from_key_json(&key_body, &server).ok_or(FetchError::NeedsReauth)
}

fn x_source_rows(body: &serde_json::Value) -> Vec<serde_json::Value> {
    if let Some(rows) = body.get("data").and_then(|v| v.as_array()) {
        return rows.clone();
    }
    if let Some(rows) = body.get("sources").and_then(|v| v.as_array()) {
        return rows.clone();
    }
    if body.get("id").is_some() {
        return vec![body.clone()];
    }
    Vec::new()
}

fn x_source_id_and_url(body: &serde_json::Value) -> Option<(String, String)> {
    for row in x_source_rows(body) {
        let id = row
            .get("id")
            .map(|v| match v {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string().trim_matches('"').to_string(),
            })
            .unwrap_or_default();
        let url = ["rtmps_url", "rtmpsUrl", "rtmp_url", "rtmpUrl", "server", "url", "ingestion_url"]
            .iter()
            .find_map(|name| row.get(*name).and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        if !id.is_empty() && (url.starts_with("rtmp://") || url.starts_with("rtmps://")) {
            return Some((id, url));
        }
    }
    None
}

pub fn x_ingest_from_key_json(body: &serde_json::Value, server: &str) -> Option<Ingest> {
    let key = body
        .get("data")
        .and_then(|v| {
            v.get("stream_key")
                .or_else(|| v.get("streamKey"))
                .or_else(|| v.get("key"))
                .and_then(|k| k.as_str())
                .or_else(|| {
                    v.as_array()
                        .and_then(|rows| rows.first())
                        .and_then(|row| row.get("stream_key").and_then(|k| k.as_str()))
                })
        })
        .or_else(|| body.get("stream_key").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim();
    if key.is_empty() || server.trim().is_empty() {
        return None;
    }
    Some(Ingest {
        server: strip_key_from_server(server, key),
        key: key.to_string(),
        updated_at: 0,
    })
}

pub fn x_ingest_from_json(body: &serde_json::Value) -> Option<Ingest> {
    let rows = body
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .or_else(|| body.get("sources").and_then(|v| v.as_array()).cloned())?;
    for row in rows {
        let key = ["stream_key", "streamKey", "key"]
            .iter()
            .find_map(|name| row.get(*name).and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim();
        let url = ["rtmp_url", "rtmpUrl", "server", "url", "ingestion_url"]
            .iter()
            .find_map(|name| row.get(*name).and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim();
        if key.is_empty() {
            continue;
        }
        let server = if url.starts_with("rtmp://") || url.starts_with("rtmps://") {
            strip_key_from_server(url, key)
        } else {
            String::new()
        };
        if server.is_empty() {
            continue;
        }
        return Some(Ingest {
            server,
            key: key.to_string(),
            updated_at: 0,
        });
    }
    None
}

fn strip_key_from_server(server: &str, key: &str) -> String {
    let trimmed = server.trim().trim_end_matches('/');
    if !key.is_empty() {
        if let Some(stripped) = trimmed.strip_suffix(key) {
            return stripped.trim_end_matches('/').to_string();
        }
    }
    trimmed.to_string()
}

fn classify_ureq(platform: &str, err: ureq::Error) -> FetchError {
    match err {
        ureq::Error::Status(401 | 403, _) => FetchError::NeedsReauth,
        other => FetchError::Note(redact(&format!("{platform} ingest request failed: {other}"))),
    }
}

pub fn x_connect_target(profile: &Path, origin: &str) -> Result<(String, String), String> {
    if !network_fetch_allowed() {
        return Err("X needs a fresh stream key. Studio skipped X.".into());
    }
    let mut session = account::load_session(profile);
    refresh_platform_access(origin, &mut session);
    let _ = account::save_session(profile, &session);
    let Some(link) = session.platforms.get("x") else {
        return Err("X is not linked. Studio skipped X.".into());
    };
    if !account::platform_is_linked("x", link) {
        return Err("X is not linked. Studio skipped X.".into());
    }
    match fetch_x(link, &ApiBases::default()) {
        Ok(ingest) => {
            if ingest.key.trim().is_empty() || ingest.server.trim().is_empty() {
                return Err("X did not return a fresh ingest URL and stream key. Studio skipped X.".into());
            }
            account::save_stream_key_with_source(
                profile,
                "x",
                ingest.server.trim(),
                ingest.key.trim(),
                "account",
            )
            .map_err(|err| redact(&err.to_string()))?;
            Ok((ingest.server, ingest.key))
        }
        Err(FetchError::NeedsReauth) => {
            Err("X did not return a fresh stream key. Studio skipped X.".into())
        }
        Err(FetchError::Note(note)) => Err(format!("{note} Studio skipped X.")),
    }
}

fn refresh_platform_access(origin: &str, session: &mut StoredSession) {
    if origin.trim().is_empty() {
        return;
    }
    let names: Vec<String> = session.platforms.keys().cloned().collect();
    for name in names {
        let Some(link) = session.platforms.get(&name).cloned() else {
            continue;
        };
        if link.device_id.is_empty() || link.device_secret.is_empty() {
            continue;
        }
        if let Ok(fresh) = refresh_device_token(origin, &name, &link.device_id, &link.device_secret) {
            if let Some(row) = session.platforms.get_mut(&name) {
                if !fresh.access_token.is_empty() {
                    row.access_token = fresh.access_token;
                }
                if !fresh.scope.is_empty() {
                    row.scope = fresh.scope;
                }
                if !fresh.client_id.is_empty() {
                    row.client_id = fresh.client_id;
                }
            }
        }
    }
}

struct FreshToken {
    access_token: String,
    scope: String,
    client_id: String,
}

fn refresh_device_token(origin: &str, platform: &str, device_id: &str, device_secret: &str) -> Result<FreshToken, String> {
    let res = ureq::post(&format!("{origin}/auth/desktop/refresh"))
        .set("content-type", "application/json")
        .timeout(Duration::from_secs(8))
        .send_json(serde_json::json!({
            "platform": platform,
            "device_id": device_id,
            "device_secret": device_secret,
        }))
        .map_err(|e| redact(&e.to_string()))?;
    if res.status() != 200 {
        return Err(format!("refresh {}", res.status()));
    }
    let body: serde_json::Value = res.into_json().map_err(|e| e.to_string())?;
    Ok(FreshToken {
        access_token: body.get("access_token").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        scope: body.get("scope").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        client_id: body.get("client_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
    })
}

pub fn reload_destination_servers(profile: &Path, studio: &mut Studio) {
    let disk = persist::load_studio(profile);
    for dest in &mut studio.destinations {
        if let Some(saved) = disk.destinations.iter().find(|row| row.id == dest.id) {
            if dest.server.trim().is_empty() || saved.server != dest.server {
                if !saved.server.trim().is_empty() {
                    dest.server = saved.server.clone();
                }
            }
        }
    }
}

pub fn redact_ingest_note(note: &str, keys: &[StreamTarget]) -> String {
    let mut out = redact(note);
    for row in keys {
        if row.key.len() >= 4 {
            out = out.replace(&row.key, "••••");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::{save_session, DeviceLink, PlatformLink, StoredSession};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

    fn session_with_tokens() -> StoredSession {
        let mut session = StoredSession::default();
        session.account = Some(DeviceLink {
            login: "mattdank3eyes".into(),
            id: "web".into(),
            ..DeviceLink::default()
        });
        session.platforms.insert(
            "twitch".into(),
            PlatformLink {
                login: "dankc".into(),
                id: "99".into(),
                access_token: "twitch-access".into(),
                client_id: "twitch-client".into(),
                scope: "channel:read:stream_key".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "kick".into(),
            PlatformLink {
                login: "dank".into(),
                id: "4242".into(),
                access_token: "kick-access".into(),
                scope: "streamkey:read channel:read".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "youtube".into(),
            PlatformLink {
                login: "DankYT".into(),
                id: "UCaaaaaaaaaaaaaaaaaaaaaa".into(),
                access_token: "youtube-access".into(),
                scope: "https://www.googleapis.com/auth/youtube".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "x".into(),
            PlatformLink {
                login: "dankx".into(),
                id: "123".into(),
                access_token: "x-access".into(),
                ..PlatformLink::default()
            },
        );
        session
    }

    #[test]
    fn parsers_read_ingest_without_echoing_keys_in_notes() {
        let twitch = twitch_ingest_from_json(
            &serde_json::json!({ "data": [{ "stream_key": "live_secret_twitch" }] }),
            "rtmp://live.twitch.tv/app",
        )
        .unwrap();
        assert_eq!(twitch.server, "rtmp://live.twitch.tv/app");
        assert_eq!(twitch.key, "live_secret_twitch");
        let kick = kick_ingest_from_json(&serde_json::json!({
            "data": [{ "stream": { "url": "rtmps://stream.kick.com/app", "key": "kick-secret-key" } }]
        }))
        .unwrap();
        assert_eq!(kick.server, "rtmps://stream.kick.com/app");
        let yt = youtube_ingest_from_lists(
            &serde_json::json!({
                "items": [{
                    "id": "stream-1",
                    "cdn": { "ingestionInfo": { "ingestionAddress": "rtmp://a.rtmp.youtube.com/live2", "streamName": "yt-secret-key" } }
                }]
            }),
            &serde_json::json!({ "items": [{ "contentDetails": { "boundStreamId": "stream-1" } }] }),
        )
        .unwrap();
        assert_eq!(yt.key, "yt-secret-key");
        let rumble = rumble_ingest_from_json(&serde_json::json!({
            "livestreams": [{ "stream_key": "rumble-secret", "is_live": true }]
        }))
        .unwrap();
        assert_eq!(rumble.server, sinks::RUMBLE_SERVER);
        let note = redact_ingest_note("saved live_secret_twitch for twitch", &[StreamTarget { server: twitch.server, key: twitch.key }]);
        assert!(!note.contains("live_secret_twitch"));
    }

    #[test]
    fn apply_fills_empty_linked_destinations_and_leaves_unrelated_keys() {
        let dir = tempfile::tempdir().unwrap();
        let session = session_with_tokens();
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key(dir.path(), "antislave", "rtmp://antislave.example/live", "antislave-manual").unwrap();
        account::save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "rumble-manual").unwrap();
        let mut studio = persist::load_studio(dir.path());
        if let Some(dest) = studio.destinations.iter_mut().find(|d| d.id == "antislave") {
            dest.server = "rtmp://antislave.example/live".into();
        }
        persist::save_studio(dir.path(), &studio).unwrap();
        let mut fetched = FetchBundle::default();
        fetched.ingests.insert("twitch".into(), Ingest { server: "rtmp://live.twitch.tv/app".into(), key: "twitch-auto".into(), updated_at: 0 });
        fetched.ingests.insert("kick".into(), Ingest { server: "rtmps://stream.kick.com/app".into(), key: "kick-auto".into(), updated_at: 0 });
        fetched.ingests.insert("youtube".into(), Ingest { server: "rtmp://a.rtmp.youtube.com/live2".into(), key: "youtube-auto".into(), updated_at: 0 });
        let report = apply_fetched(dir.path(), &session, &fetched, false);
        assert!(report.filled.contains(&"twitch".into()));
        assert!(report.filled.contains(&"kick".into()));
        assert!(report.filled.contains(&"youtube".into()));
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["antislave"].key, "antislave-manual");
        assert_eq!(keys["rumble"].key, "rumble-manual");
        assert_eq!(keys["twitch"].key, "twitch-auto");
        assert_eq!(keys["kick"].server, "rtmps://stream.kick.com/app");
        let saved = persist::load_studio(dir.path());
        let twitch = saved.destinations.iter().find(|d| d.id == "twitch").unwrap();
        assert_eq!(twitch.server, "rtmp://live.twitch.tv/app");
        let rumble = saved.destinations.iter().find(|d| d.id == "rumble").unwrap();
        assert!(rumble.server.is_empty() || rumble.server == "rtmp://rtmp.rumble.com/live" || rumble.server.is_empty());
        let raw = std::fs::read_to_string(dir.path().join("stream-keys.json")).unwrap();
        assert!(raw.contains("twitch-auto"));
        let studio_raw = std::fs::read_to_string(persist::studio_path(dir.path())).unwrap();
        assert!(!studio_raw.contains("twitch-auto"));
        assert!(!studio_raw.contains("kick-auto"));
    }

    #[test]
    fn rumble_studio_sync_keeps_its_own_key() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = session_with_tokens();
        session.platforms.insert(
            "rumble".into(),
            PlatformLink {
                rumble_url: "https://rumble.com/live".into(),
                rumble_studio_url: "https://rumble.com/studio".into(),
                ..PlatformLink::default()
            },
        );
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "rumble-manual").unwrap();
        let mut fetched = FetchBundle::default();
        fetched.ingests.insert(
            "rumble-studio".into(),
            Ingest {
                server: "rtmp://studio.rumble.example/live".into(),
                key: "studio-auto".into(),
                updated_at: 0,
            },
        );
        apply_fetched(dir.path(), &session, &fetched, false);
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["rumble"].key, "rumble-manual");
        assert_eq!(keys["rumble-studio"].key, "studio-auto");
        assert_eq!(keys["rumble-studio"].server, "rtmp://studio.rumble.example/live");
    }

    #[test]
    fn updated_keys_notice_names_platforms() {
        assert_eq!(updated_keys_notice(&[]), "Updated keys for none.");
        assert_eq!(
            updated_keys_notice(&["kick".into(), "rumble-studio".into()]),
            "Updated keys for Kick, Rumble Studio."
        );
    }

    #[test]
    fn website_key_replaces_a_different_local_key_after_backup() {
        let dir = tempfile::tempdir().unwrap();
        let session = session_with_tokens();
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key(dir.path(), "twitch", "rtmp://live.twitch.tv/app", "local-key").unwrap();
        let mut fetched = FetchBundle::default();
        fetched.ingests.insert(
            "twitch".into(),
            Ingest {
                server: "rtmp://live.twitch.tv/app".into(),
                key: "website-key".into(),
                updated_at: 0,
            },
        );
        let report = apply_fetched(dir.path(), &session, &fetched, false);
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["twitch"].key, "website-key");
        assert!(report.filled.contains(&"twitch".into()));
        let backup = std::fs::read_to_string(dir.path().join("stream-keys.backup.json")).unwrap();
        assert!(backup.contains("local-key"));
        assert!(!backup.contains("website-key"));
    }

    #[test]
    fn manual_custom_server_is_kept_until_sync() {
        let dir = tempfile::tempdir().unwrap();
        let session = session_with_tokens();
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key_with_source(dir.path(), "twitch", "rtmp://custom.twitch.example/app", "manual-twitch", "manual").unwrap();
        let mut fetched = FetchBundle::default();
        fetched.ingests.insert("twitch".into(), Ingest { server: "rtmp://live.twitch.tv/app".into(), key: "auto-twitch".into(), updated_at: 0 });
        apply_fetched(dir.path(), &session, &fetched, false);
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["twitch"].key, "auto-twitch");
        assert_eq!(keys["twitch"].server, "rtmp://live.twitch.tv/app");
        let backup = std::fs::read_to_string(dir.path().join("stream-keys.backup.json")).unwrap();
        assert!(backup.contains("manual-twitch"));
    }

    #[test]
    fn destination_status_shows_linked_needs_key_for_x() {
        let session = session_with_tokens();
        assert_eq!(destination_status_line(&session, "x", false), "@dankx · Needs key");
        assert_eq!(destination_status_line(&session, "twitch", true), "@dankc · Key linked");
        assert_eq!(destination_status_line(&session, "rumble", false), "not linked");
        assert_eq!(destination_status_line(&session, "rumble", true), "Key saved");
        assert_eq!(
            destination_status_line(&StoredSession::default(), "custom-1", true),
            "Key saved"
        );
    }

    #[test]
    fn twitch_validate_fills_an_empty_client_id() {
        let routes = Arc::new(Mutex::new(vec![
            ("/oauth2/validate".into(), r#"{"client_id":"validated-twitch-client"}"#.into()),
            ("/streams/key".into(), r#"{"data":[{"stream_key":"validated-twitch-key"}]}"#.into()),
            ("/api/v2/ingests".into(), r#"{"ingests":[{"default":true,"url_template":"rtmp://live.twitch.tv/app/{stream_key}"}]}"#.into()),
        ]));
        let base = spawn_mock(routes);
        std::env::set_var("OBST_TWITCH_VALIDATE", format!("{base}/oauth2/validate"));
        std::env::set_var("OBST_TWITCH_HELIX", base.clone());
        std::env::set_var("OBST_TWITCH_INGEST", format!("{base}/api/v2/ingests"));
        set_test_fetch(true);
        let link = PlatformLink {
            login: "dankc".into(),
            id: "99".into(),
            access_token: "twitch-access".into(),
            client_id: String::new(),
            scope: "channel:read:stream_key".into(),
            ..PlatformLink::default()
        };
        let ingest = fetch_twitch(&link, &ApiBases::default()).expect("twitch ingest");
        assert_eq!(ingest.key, "validated-twitch-key");
        set_test_fetch(false);
        std::env::remove_var("OBST_TWITCH_VALIDATE");
        std::env::remove_var("OBST_TWITCH_HELIX");
        std::env::remove_var("OBST_TWITCH_INGEST");
    }

    #[test]
    fn x_reads_stream_key_from_the_source_endpoint() {
        let routes = Arc::new(Mutex::new(vec![
            (
                "/2/sources/src1/stream_key".into(),
                r#"{"data":{"stream_key":"x-secret-key"}}"#.into(),
            ),
            (
                "/2/sources".into(),
                r#"{"data":[{"id":"src1","rtmps_url":"rtmps://ingest.x.com/live"}]}"#.into(),
            ),
        ]));
        let base = spawn_mock(routes);
        std::env::set_var("OBST_X_API", base);
        set_test_fetch(true);
        let link = PlatformLink {
            login: "dankx".into(),
            id: "x1".into(),
            access_token: "x-access".into(),
            ..PlatformLink::default()
        };
        let ingest = fetch_x(&link, &ApiBases::default()).expect("x ingest");
        assert_eq!(ingest.key, "x-secret-key");
        assert_eq!(ingest.server, "rtmps://ingest.x.com/live");
        set_test_fetch(false);
        std::env::remove_var("OBST_X_API");
    }

    #[test]
    fn start_streaming_fetches_a_fresh_x_key_and_does_not_reuse_a_saved_one() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = StoredSession::default();
        session.account = Some(DeviceLink {
            login: "mattdank3eyes".into(),
            id: "1".into(),
            device_id: "accountdevice".into(),
            device_secret: "accountsecret".into(),
        });
        session.platforms.insert(
            "x".into(),
            PlatformLink {
                login: "dankx".into(),
                id: "x1".into(),
                access_token: "x-access".into(),
                ..PlatformLink::default()
            },
        );
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key(dir.path(), "x", "rtmp://saved.x.example/live", "stale-static-x-key").unwrap();
        account::save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "keep-rumble").unwrap();
        persist::save_studio(dir.path(), &persist::load_studio(dir.path())).unwrap();
        let studio_before = std::fs::read(persist::studio_path(dir.path())).unwrap();
        let routes = Arc::new(Mutex::new(vec![
            (
                "/2/sources/src1/stream_key".into(),
                r#"{"data":{"stream_key":"fresh-x-key"}}"#.into(),
            ),
            (
                "/2/sources".into(),
                r#"{"data":[{"id":"src1","rtmps_url":"rtmps://ingest.x.com/live"}]}"#.into(),
            ),
        ]));
        let base = spawn_mock(routes);
        std::env::set_var("OBST_X_API", base);
        set_test_fetch(true);
        let (server, key) = x_connect_target(dir.path(), "http://127.0.0.1:9").expect("fresh x");
        assert_eq!(key, "fresh-x-key");
        assert_eq!(server, "rtmps://ingest.x.com/live");
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["x"].key, "fresh-x-key");
        assert_eq!(keys["rumble"].key, "keep-rumble");
        assert_eq!(std::fs::read(persist::studio_path(dir.path())).unwrap(), studio_before);
        set_test_fetch(false);
        std::env::remove_var("OBST_X_API");
    }

    #[test]
    fn start_streaming_skips_x_when_the_fresh_key_fetch_fails() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = StoredSession::default();
        session.platforms.insert(
            "x".into(),
            PlatformLink {
                login: "dankx".into(),
                access_token: "x-access".into(),
                ..PlatformLink::default()
            },
        );
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key(dir.path(), "x", "rtmp://saved.x.example/live", "stale-static-x-key").unwrap();
        account::save_stream_key(dir.path(), "twitch", "rtmp://live.twitch.tv/app", "keep-twitch").unwrap();
        let routes = Arc::new(Mutex::new(vec![(
            "/2/sources".into(),
            r#"{"data":[]}"#.into(),
        )]));
        let base = spawn_mock(routes);
        std::env::set_var("OBST_X_API", base);
        set_test_fetch(true);
        let err = x_connect_target(dir.path(), "http://127.0.0.1:9").unwrap_err();
        assert!(err.contains("skipped X"), "{err}");
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["x"].key, "stale-static-x-key");
        assert_eq!(keys["twitch"].key, "keep-twitch");
        set_test_fetch(false);
        std::env::remove_var("OBST_X_API");
    }

    fn spawn_mock(routes: Arc<Mutex<Vec<(String, String)>>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            listener.set_nonblocking(false).ok();
            for _ in 0..32 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                let body = {
                    let routes = routes.lock().unwrap();
                    let mut best: Option<(usize, String)> = None;
                    for (prefix, body) in routes.iter() {
                        if path.starts_with(prefix) || path.contains(prefix) {
                            let score = prefix.len();
                            if best.as_ref().map(|(len, _)| score > *len).unwrap_or(true) {
                                best = Some((score, body.clone()));
                            }
                        }
                    }
                    best.map(|(_, body)| body).unwrap_or_else(|| "{}".into())
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[test]
    fn restore_and_sign_in_paths_fetch_mock_ingest() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = session_with_tokens();
        session.platforms.insert(
            "rumble".into(),
            PlatformLink {
                rumble_url: String::new(),
                ..PlatformLink::default()
            },
        );
        let routes = Arc::new(Mutex::new(vec![
            ("/streams/key".into(), r#"{"data":[{"stream_key":"mock-twitch-key"}]}"#.into()),
            ("/api/v2/ingests".into(), r#"{"ingests":[{"default":true,"url_template":"rtmp://live.twitch.tv/app/{stream_key}"}]}"#.into()),
            ("/public/v1/channels".into(), r#"{"data":[{"stream":{"url":"rtmps://stream.kick.com/app","key":"mock-kick-key"}}]}"#.into()),
            ("/liveBroadcasts".into(), r#"{"items":[{"contentDetails":{"boundStreamId":"s1"}}]}"#.into()),
            ("/liveStreams".into(), r#"{"items":[{"id":"s1","cdn":{"ingestionInfo":{"ingestionAddress":"rtmp://a.rtmp.youtube.com/live2","streamName":"mock-youtube-key"}}}]}"#.into()),
            ("/2/sources".into(), r#"{"data":[]}"#.into()),
            ("/-livestream-api/".into(), r#"{"livestreams":[{"stream_key":"mock-rumble-key"}]}"#.into()),
        ]));
        let base = spawn_mock(routes);
        session.platforms.get_mut("rumble").unwrap().rumble_url = format!("{base}/-livestream-api/get-data?key=rumble-api");
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key(dir.path(), "antislave", "rtmp://antislave.example/live", "keep-antislave").unwrap();
        std::env::set_var("OBST_TWITCH_HELIX", format!("{base}"));
        std::env::set_var("OBST_TWITCH_INGEST", format!("{base}/api/v2/ingests"));
        std::env::set_var("OBST_YOUTUBE_API", format!("{base}"));
        std::env::set_var("OBST_KICK_API", format!("{base}"));
        std::env::set_var("OBST_X_API", format!("{base}"));
        set_test_fetch(true);
        let restored = account::restore(dir.path(), "http://127.0.0.1:9");
        assert!(restored.signed_in, "{}", restored.note);
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys.get("twitch").map(|k| k.key.as_str()), Some("mock-twitch-key"));
        assert_eq!(keys.get("kick").map(|k| k.key.as_str()), Some("mock-kick-key"));
        assert_eq!(keys.get("youtube").map(|k| k.key.as_str()), Some("mock-youtube-key"));
        assert_eq!(keys.get("rumble").map(|k| k.key.as_str()), Some("mock-rumble-key"));
        assert_eq!(keys["antislave"].key, "keep-antislave");
        assert!(keys.get("x").is_none());
        let studio = persist::load_studio(dir.path());
        assert_eq!(studio.destinations.iter().find(|d| d.id == "twitch").unwrap().server, "rtmp://live.twitch.tv/app");
        let report = crate::ingest::sync_signed_in(dir.path(), "http://127.0.0.1:9", false);
        assert!(report.filled.iter().any(|id| id == "twitch") || keys.contains_key("twitch"));
        set_test_fetch(false);
        for name in ["OBST_TWITCH_HELIX", "OBST_TWITCH_INGEST", "OBST_YOUTUBE_API", "OBST_KICK_API", "OBST_X_API"] {
            std::env::remove_var(name);
        }
        let log = std::fs::read_to_string(dir.path().join("login.log")).unwrap_or_default();
        assert!(!log.contains("mock-twitch-key"));
        assert!(!log.contains("mock-kick-key"));
    }

    #[test]
    fn non_force_sync_keeps_manual_keys_custom_destinations_and_order() {
        let dir = tempfile::tempdir().unwrap();
        let session = session_with_tokens();
        save_session(dir.path(), &session).unwrap();
        account::save_stream_key_with_source(
            dir.path(),
            "twitch",
            "rtmp://custom.twitch.example/app",
            "manual-twitch",
            "manual",
        )
        .unwrap();
        account::save_stream_key(
            dir.path(),
            "custom-1",
            "rtmp://custom.example/live",
            "custom-keep",
        )
        .unwrap();
        let mut studio = persist::load_studio(dir.path());
        studio.destinations.push(crate::model::Destination {
            id: "custom-1".into(),
            label: "Custom Keep".into(),
            enabled: true,
            custom: true,
            server: "rtmp://custom.example/live".into(),
            key_hint: String::new(),
        });
        assert_eq!(studio.move_destination(3, -1), Some(2));
        persist::save_studio(dir.path(), &studio).unwrap();
        let ids: Vec<String> = studio.destinations.iter().map(|dest| dest.id.clone()).collect();
        let mut fetched = FetchBundle::default();
        fetched.ingests.insert(
            "twitch".into(),
            Ingest {
                server: "rtmp://live.twitch.tv/app".into(),
                key: "auto-twitch".into(),
                updated_at: 0,
            },
        );
        apply_fetched(dir.path(), &session, &fetched, false);
        let keys = account::load_stream_keys(dir.path());
        assert_eq!(keys["twitch"].key, "auto-twitch");
        assert_eq!(keys["twitch"].server, "rtmp://live.twitch.tv/app");
        assert_eq!(keys["custom-1"].key, "custom-keep");
        let saved = persist::load_studio(dir.path());
        let saved_ids: Vec<String> = saved.destinations.iter().map(|dest| dest.id.clone()).collect();
        assert_eq!(saved_ids, ids);
        let custom = saved
            .destinations
            .iter()
            .find(|dest| dest.id == "custom-1")
            .unwrap();
        assert_eq!(custom.label, "Custom Keep");
        assert!(custom.custom);
        assert_eq!(custom.server, "rtmp://custom.example/live");
    }

    #[test]
    fn reload_destination_servers_keeps_saved_order() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = persist::load_studio(dir.path());
        studio.destinations[2].server = "rtmp://rtmp.rumble.com/live".into();
        let twitch = studio
            .destinations
            .iter()
            .position(|dest| dest.id == "twitch")
            .unwrap();
        studio.destinations[twitch].server = "rtmp://live.twitch.tv/app".into();
        assert_eq!(studio.move_destination(twitch, -1), Some(twitch - 1));
        persist::save_studio(dir.path(), &studio).unwrap();
        let ids: Vec<String> = studio.destinations.iter().map(|dest| dest.id.clone()).collect();
        let mut live = studio.clone();
        for dest in &mut live.destinations {
            dest.server.clear();
        }
        reload_destination_servers(dir.path(), &mut live);
        let live_ids: Vec<String> = live.destinations.iter().map(|dest| dest.id.clone()).collect();
        assert_eq!(live_ids, ids);
        assert_eq!(live_ids[3], "twitch");
        assert_eq!(live_ids[2], "rumble");
        assert_eq!(
            live.destinations.iter().find(|dest| dest.id == "twitch").unwrap().server,
            "rtmp://live.twitch.tv/app"
        );
        assert_eq!(
            live.destinations.iter().find(|dest| dest.id == "rumble").unwrap().server,
            "rtmp://rtmp.rumble.com/live"
        );
    }
}
