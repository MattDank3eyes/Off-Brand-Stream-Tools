//! Push the stream title and category to Kick, Twitch, and YouTube.
//! Uses the same platform calls as the website stream-info editor, with the
//! account connections already stored on this computer. Rumble and X cannot
//! take a title through their APIs, so those rows copy the title and open the dashboard.
//! Tokens are never written to the log.

use crate::account::{self, StoredSession};

pub const PLATFORMS: &[&str] = &["kick", "rumble", "twitch", "x", "youtube"];
pub const RUMBLE_URL: &str = "https://rumble.com/account/livestreaming";
pub const X_URL: &str = "https://studio.rumble.com";

#[derive(Clone, Debug)]
pub struct PlatformResult {
    pub platform: String,
    pub ok: bool,
    pub note: String,
    pub open_url: String,
}

pub fn apply(profile: &std::path::Path, title: &str, category: &str) -> Vec<PlatformResult> {
    let session = account::load_session(profile);
    let title = clean(title, 140);
    let category = clean(category, 100);
    let mut out = Vec::new();
    for platform in PLATFORMS {
        out.push(apply_one(&session, platform, &title, &category));
    }
    out
}

fn apply_one(session: &StoredSession, platform: &str, title: &str, category: &str) -> PlatformResult {
    match platform {
        "rumble" => PlatformResult {
            platform: "Rumble".into(),
            ok: true,
            note: "Title copied. Paste it on Rumble.".into(),
            open_url: RUMBLE_URL.into(),
        },
        "x" => PlatformResult {
            platform: "X".into(),
            ok: true,
            note: "Title copied. Set the X title in Rumble Studio.".into(),
            open_url: X_URL.into(),
        },
        "kick" => match token(session, "kick") {
            Some(token) => match write_kick(&token, title, category) {
                Ok(note) => ok("Kick", note),
                Err(err) => fail("Kick", err),
            },
            None => fail("Kick", "Kick is not connected.".into()),
        },
        "twitch" => match token(session, "twitch") {
            Some(token) => match write_twitch(&token, session, title, category) {
                Ok(note) => ok("Twitch", note),
                Err(err) => fail("Twitch", err),
            },
            None => fail("Twitch", "Twitch is not connected.".into()),
        },
        "youtube" => match token(session, "youtube") {
            Some(token) => match write_youtube(&token, title, category) {
                Ok(note) => ok("YouTube", note),
                Err(err) => fail("YouTube", err),
            },
            None => fail("YouTube", "YouTube is not connected.".into()),
        },
        other => fail(other, "Unknown platform.".into()),
    }
}

fn token(session: &StoredSession, platform: &str) -> Option<String> {
    session
        .platforms
        .get(platform)
        .map(|link| link.access_token.clone())
        .filter(|token| !token.is_empty())
}

fn write_kick(token: &str, title: &str, category: &str) -> Result<String, String> {
    let mut body = serde_json::Map::new();
    if !title.is_empty() {
        body.insert("stream_title".into(), title.into());
    }
    if !category.is_empty() {
        if let Some(id) = kick_category(token, category)? {
            body.insert("category_id".into(), id.into());
        }
    }
    if body.is_empty() {
        return Err("Enter a title or category.".into());
    }
    let res = ureq::request("PATCH", "https://api.kick.com/public/v1/channels")
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/json")
        .send_json(serde_json::Value::Object(body))
        .map_err(short_err)?;
    if res.status() >= 300 {
        return Err(format!("Kick returned {}.", res.status()));
    }
    Ok("Title and category updated.".into())
}

fn kick_category(token: &str, category: &str) -> Result<Option<i64>, String> {
    let url = format!(
        "https://api.kick.com/public/v2/categories?name={}&limit=10",
        urlencoding(category)
    );
    let res = ureq::get(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/json")
        .call()
        .map_err(short_err)?;
    let body: serde_json::Value = res.into_json().map_err(|e| e.to_string())?;
    let id = body
        .get("data")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("id"))
        .and_then(|v| v.as_i64());
    Ok(id)
}

fn write_twitch(
    token: &str,
    session: &StoredSession,
    title: &str,
    category: &str,
) -> Result<String, String> {
    let (client_id, user_id) = twitch_identity(token, session)?;
    let mut body = serde_json::Map::new();
    if !title.is_empty() {
        body.insert("title".into(), title.into());
    }
    if !category.is_empty() {
        if let Some(id) = twitch_category(token, &client_id, category)? {
            body.insert("game_id".into(), id.into());
        }
    }
    if body.is_empty() {
        return Err("Enter a title or category.".into());
    }
    let url = format!("https://api.twitch.tv/helix/channels?broadcaster_id={user_id}");
    let res = ureq::request("PATCH", &url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Client-Id", &client_id)
        .send_json(serde_json::Value::Object(body))
        .map_err(short_err)?;
    if res.status() >= 300 {
        return Err(format!("Twitch returned {}.", res.status()));
    }
    Ok("Title and category updated.".into())
}

fn twitch_identity(token: &str, session: &StoredSession) -> Result<(String, String), String> {
    let res = ureq::get("https://id.twitch.tv/oauth2/validate")
        .set("Authorization", &format!("OAuth {token}"))
        .call()
        .map_err(short_err)?;
    let body: serde_json::Value = res.into_json().map_err(|e| e.to_string())?;
    let client_id = body
        .get("client_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut user_id = body
        .get("user_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if user_id.is_empty() {
        user_id = session
            .platforms
            .get("twitch")
            .map(|link| link.id.clone())
            .unwrap_or_default();
    }
    if client_id.is_empty() || user_id.is_empty() {
        return Err("Twitch did not return the channel id.".into());
    }
    Ok((client_id, user_id))
}

fn twitch_category(token: &str, client_id: &str, category: &str) -> Result<Option<String>, String> {
    let url = format!(
        "https://api.twitch.tv/helix/search/categories?first=10&query={}",
        urlencoding(category)
    );
    let res = ureq::get(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Client-Id", client_id)
        .call()
        .map_err(short_err)?;
    let body: serde_json::Value = res.into_json().map_err(|e| e.to_string())?;
    Ok(body
        .get("data")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("id"))
        .and_then(|v| v.as_str())
        .map(|id| id.to_string()))
}

fn write_youtube(token: &str, title: &str, category: &str) -> Result<String, String> {
    let broadcast = youtube_broadcast(token)?;
    let video = youtube_get(
        token,
        &format!("https://www.googleapis.com/youtube/v3/videos?part=snippet&id={broadcast}"),
    )?;
    let snippet = video
        .get("items")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("snippet"))
        .cloned()
        .ok_or_else(|| "YouTube did not return the broadcast video.".to_string())?;
    let mut next = snippet.as_object().cloned().unwrap_or_default();
    if !title.is_empty() {
        next.insert("title".into(), title.into());
    }
    if !category.is_empty() {
        let id = youtube_category(token, category)?.unwrap_or_else(|| "20".into());
        next.insert("categoryId".into(), id.into());
    }
    let payload = serde_json::json!({ "id": broadcast, "snippet": next });
    let res = ureq::put("https://www.googleapis.com/youtube/v3/videos?part=snippet")
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(payload)
        .map_err(short_err)?;
    if res.status() >= 300 {
        return Err(format!("YouTube returned {}.", res.status()));
    }
    Ok("Title and category updated.".into())
}

fn youtube_broadcast(token: &str) -> Result<String, String> {
    for status in ["active", "upcoming"] {
        let url = format!(
            "https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id&broadcastStatus={status}&broadcastType=all&maxResults=5"
        );
        let body = youtube_get(token, &url)?;
        if let Some(id) = body
            .get("items")
            .and_then(|v| v.as_array())
            .and_then(|rows| rows.first())
            .and_then(|row| row.get("id"))
            .and_then(|v| v.as_str())
        {
            return Ok(id.to_string());
        }
    }
    Err("No live or scheduled YouTube broadcast to update.".into())
}

fn youtube_category(token: &str, category: &str) -> Result<Option<String>, String> {
    let body = youtube_get(
        token,
        "https://www.googleapis.com/youtube/v3/videoCategories?part=snippet&regionCode=US",
    )?;
    let want = category.to_lowercase();
    Ok(body.get("items").and_then(|v| v.as_array()).and_then(|rows| {
        rows.iter().find_map(|row| {
            let name = row
                .get("snippet")
                .and_then(|s| s.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if name.to_lowercase() == want || name.to_lowercase().contains(&want) {
                row.get("id").and_then(|v| v.as_str()).map(|id| id.to_string())
            } else {
                None
            }
        })
    }))
}

fn youtube_get(token: &str, url: &str) -> Result<serde_json::Value, String> {
    let res = ureq::get(url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(short_err)?;
    res.into_json().map_err(|e| e.to_string())
}

fn clean(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect::<String>()
        .trim()
        .to_string()
}

fn urlencoding(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn short_err(err: ureq::Error) -> String {
    crate::redact::redact(&err.to_string())
}

fn ok(platform: &str, note: String) -> PlatformResult {
    PlatformResult {
        platform: platform.into(),
        ok: true,
        note,
        open_url: String::new(),
    }
}

fn fail(platform: &str, note: String) -> PlatformResult {
    PlatformResult {
        platform: platform.into(),
        ok: false,
        note,
        open_url: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platforms_stay_alphabetical_and_manual_rows_name_the_dashboard() {
        let mut names = PLATFORMS.to_vec();
        names.sort();
        assert_eq!(names, PLATFORMS);
        let rumble = apply_one(&StoredSession::default(), "rumble", "Night stream", "Just Chatting");
        assert!(rumble.note.contains("copied"));
        assert_eq!(rumble.open_url, RUMBLE_URL);
        let kick = apply_one(&StoredSession::default(), "kick", "Night stream", "");
        assert!(!kick.ok);
        assert!(kick.note.contains("not connected"));
    }
}
