use crate::account::{self, StoredSession};

pub const PLATFORMS: &[&str] = &["kick", "rumble", "twitch", "x", "youtube"];
pub const RUMBLE_URL: &str = "https://rumble.com/account/livestreaming";

const CATEGORY_CATALOG: &[&str] = &[
    "Games",
    "Just Chatting",
    "World of Warcraft",
    "League of Legends",
    "Fortnite",
    "Grand Theft Auto V",
    "Minecraft",
    "VALORANT",
    "Counter-Strike",
    "Apex Legends",
    "Call of Duty: Warzone",
    "Dota 2",
    "Old School RuneScape",
    "Escape from Tarkov",
    "Baldur's Gate 3",
    "Elden Ring",
    "IRL",
    "Music",
    "Art",
    "Sports",
];

pub fn category_suggestions(query: &str, live: &[String]) -> Vec<String> {
    let needle = query.trim().to_lowercase();
    let mut out = Vec::new();
    let mut push = |name: &str| {
        if name.is_empty() {
            return;
        }
        if !needle.is_empty() && !name.to_lowercase().contains(&needle) {
            return;
        }
        if !out.iter().any(|row: &String| row.eq_ignore_ascii_case(name)) {
            out.push(name.to_string());
        }
    };
    for name in CATEGORY_CATALOG {
        push(name);
    }
    for name in live {
        push(name);
    }
    out.truncate(12);
    out
}

pub fn category_popup_visible(
    suggestion_count: usize,
    category_focused: bool,
    popup_engaged: bool,
) -> bool {
    suggestion_count > 0 && (category_focused || popup_engaged)
}

pub fn category_live_result_is_current(
    requested_query: &str,
    current_query: &str,
    requested_gen: u64,
    current_gen: u64,
) -> bool {
    requested_gen == current_gen && requested_query == current_query
}

pub fn category_live_debounce() -> std::time::Duration {
    std::time::Duration::from_millis(180)
}

pub fn live_category_matches(profile: &std::path::Path, query: &str) -> Vec<String> {
    let query = query.trim();
    if query.is_empty() {
        return Vec::new();
    }
    let session = account::load_session(profile);
    let mut out = Vec::new();
    if let Some(token) = token(&session, "kick") {
        out.extend(kick_category_names(&token, query).unwrap_or_default());
    }
    if let Some(token) = token(&session, "twitch") {
        if let Ok((client_id, _)) = twitch_identity(&token, &session) {
            out.extend(twitch_category_names(&token, &client_id, query).unwrap_or_default());
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct PlatformResult {
    pub platform: String,
    pub ok: bool,
    pub note: String,
    pub open_url: String,
}

pub fn apply(profile: &std::path::Path, title: &str, category: &str) -> Vec<PlatformResult> {
    let title = clean(title, 140);
    let category = clean(category, 100);
    let mut out = Vec::new();
    for platform in PLATFORMS {
        out.push(apply_one(profile, platform, &title, &category, true));
    }
    out
}

fn apply_one(
    profile: &std::path::Path,
    platform: &str,
    title: &str,
    category: &str,
    retry: bool,
) -> PlatformResult {
    let session = account::load_session(profile);
    let result = match platform {
        "rumble" => PlatformResult {
            platform: "Rumble".into(),
            ok: true,
            note: "Title copied. Paste it on Rumble.".into(),
            open_url: RUMBLE_URL.into(),
        },
        "x" => match token(&session, "x") {
            Some(token) => match write_x(&token, title, category) {
                Ok(note) => ok("X", note),
                Err(err) => fail("X", err),
            },
            None => fail("X", "X is not connected.".into()),
        },
        "kick" => match token(&session, "kick") {
            Some(token) => match write_kick(&token, title, category) {
                Ok(note) => ok("Kick", note),
                Err(err) => fail("Kick", err),
            },
            None => fail("Kick", "Kick is not connected.".into()),
        },
        "twitch" => match token(&session, "twitch") {
            Some(token) => match write_twitch(&token, &session, title, category) {
                Ok(note) => ok("Twitch", note),
                Err(err) => fail("Twitch", err),
            },
            None => fail("Twitch", "Twitch is not connected.".into()),
        },
        "youtube" => match token(&session, "youtube") {
            Some(token) => match write_youtube(&token, title, category) {
                Ok(note) => ok("YouTube", note),
                Err(err) => fail("YouTube", err),
            },
            None => fail("YouTube", "YouTube is not connected.".into()),
        },
        other => fail(other, "Unknown platform.".into()),
    };
    if retry && !result.ok && result.note.contains("401") {
        let _ = account::refresh_platform_tokens(profile, account::ACCOUNT_ORIGIN);
        return apply_one(profile, platform, title, category, false);
    }
    result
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

fn kick_category_names(token: &str, category: &str) -> Result<Vec<String>, String> {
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
    Ok(body
        .get("data")
        .and_then(|v| v.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row.get("name").and_then(|v| v.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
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

fn twitch_category_names(
    token: &str,
    client_id: &str,
    category: &str,
) -> Result<Vec<String>, String> {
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
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row.get("name").and_then(|v| v.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
}

fn write_x(token: &str, title: &str, category: &str) -> Result<String, String> {
    let id = x_broadcast(token)?;
    let mut body = serde_json::Map::new();
    if !title.is_empty() {
        body.insert("title".into(), title.into());
    }
    let mut category_note = String::new();
    if !category.is_empty() {
        match x_category(token, category)? {
            Some(category_id) => {
                body.insert("live_category_id".into(), category_id.into());
            }
            None => category_note = " No matching X category.".into(),
        }
    }
    if body.is_empty() {
        return Err("Enter a title or category.".into());
    }
    let res = ureq::put(&format!("https://api.x.com/2/broadcasts/{id}"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_json(serde_json::Value::Object(body))
        .map_err(short_err)?;
    if res.status() >= 300 {
        return Err(format!("X returned {}.", res.status()));
    }
    Ok(format!("Title and category updated.{category_note}"))
}

fn x_broadcast(token: &str) -> Result<String, String> {
    let live = x_get(
        token,
        "https://api.x.com/2/broadcasts?broadcast.fields=id,state&max_results=20",
    )?;
    if let Some(id) = live
        .get("data")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.iter().find_map(running_broadcast))
    {
        return Ok(id);
    }
    let scheduled = x_get(token, "https://api.x.com/2/broadcasts/scheduled?max_results=20")?;
    if let Some(id) = scheduled
        .get("data")
        .and_then(|v| v.as_array())
        .and_then(|rows| rows.iter().find_map(scheduled_broadcast))
    {
        return Ok(id);
    }
    Err("No live or scheduled X broadcast to update.".into())
}

fn running_broadcast(row: &serde_json::Value) -> Option<String> {
    let state = row.get("state").and_then(|v| v.as_str()).unwrap_or("");
    if state.eq_ignore_ascii_case("running") || state.eq_ignore_ascii_case("live") {
        row.get("id")
            .or_else(|| row.get("broadcast_id"))
            .and_then(|v| v.as_str())
            .map(|id| id.to_string())
    } else {
        None
    }
}

fn scheduled_broadcast(row: &serde_json::Value) -> Option<String> {
    let state = row.get("state").and_then(|v| v.as_str()).unwrap_or("");
    if state.eq_ignore_ascii_case("scheduled") || state.eq_ignore_ascii_case("created") {
        row.get("broadcast_id")
            .or_else(|| row.get("id"))
            .and_then(|v| v.as_str())
            .map(|id| id.to_string())
    } else {
        None
    }
}

fn x_category(token: &str, category: &str) -> Result<Option<String>, String> {
    let body = x_get(token, "https://api.x.com/2/broadcasts/categories")?;
    Ok(match_category(&body, category))
}

fn match_category(body: &serde_json::Value, category: &str) -> Option<String> {
    let want = category.to_lowercase();
    body.get("data").and_then(|v| v.as_array()).and_then(|rows| {
        rows.iter().find_map(|row| {
            let name = row.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if name.to_lowercase() == want || id.to_lowercase() == want {
                Some(id.to_string())
            } else {
                None
            }
        })
    })
}

fn x_get(token: &str, url: &str) -> Result<serde_json::Value, String> {
    let res = ureq::get(url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(short_err)?;
    if res.status() >= 300 {
        return Err(format!("X returned {}.", res.status()));
    }
    res.into_json().map_err(|e| e.to_string())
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
        let dir = tempfile::tempdir().unwrap();
        let rumble = apply_one(dir.path(), "rumble", "Night stream", "Just Chatting", false);
        assert!(rumble.note.contains("copied"));
        assert_eq!(rumble.open_url, RUMBLE_URL);
        let kick = apply_one(dir.path(), "kick", "Night stream", "", false);
        assert!(!kick.ok);
        assert!(kick.note.contains("not connected"));
        let x = apply_one(dir.path(), "x", "Night stream", "Gaming", false);
        assert!(!x.ok);
        assert!(x.note.contains("not connected"));
        assert!(x.open_url.is_empty());
        assert!(!x.note.to_lowercase().contains("rumble"));
    }

    #[test]
    fn x_category_matches_the_live_category_name_or_id() {
        let body = serde_json::json!({
            "data": [
                { "id": "gaming", "name": "Gaming" },
                { "id": "music", "name": "Music" }
            ]
        });
        assert_eq!(match_category(&body, "Gaming").as_deref(), Some("gaming"));
        assert_eq!(match_category(&body, "music").as_deref(), Some("music"));
        assert_eq!(match_category(&body, "Just Chatting"), None);
    }

    #[test]
    fn category_suggestions_include_games_and_world_of_warcraft() {
        let games = category_suggestions("Games", &[]);
        assert!(games.iter().any(|row| row == "Games"));
        let wow = category_suggestions("World of Warcraft", &["WoW Classic".into()]);
        assert!(wow.iter().any(|row| row == "World of Warcraft"));
        let live = category_suggestions("Games", &["Games + Drops".into()]);
        assert!(live.iter().any(|row| row == "Games"));
        assert!(live.iter().any(|row| row == "Games + Drops"));
    }

    #[test]
    fn category_popup_stays_closed_unless_focused_or_picking() {
        assert!(!category_popup_visible(12, false, false));
        assert!(category_popup_visible(12, true, false));
        assert!(category_popup_visible(3, false, true));
        assert!(!category_popup_visible(0, true, true));
        assert!(category_live_result_is_current("Games", "Games", 4, 4));
        assert!(!category_live_result_is_current("Game", "Games", 4, 4));
        assert!(!category_live_result_is_current("Games", "Games", 3, 4));
        assert_eq!(category_live_debounce(), std::time::Duration::from_millis(180));
        let catalog = category_suggestions("", &[]);
        assert_eq!(catalog.len(), 12);
        assert!(catalog.iter().any(|row| row == "Games"));
    }

    #[test]
    fn x_picks_a_running_broadcast_before_a_scheduled_one() {
        let live = serde_json::json!({ "id": "live1", "state": "Running" });
        let ended = serde_json::json!({ "id": "old1", "state": "Ended" });
        let scheduled = serde_json::json!({
            "broadcast_id": "soon1",
            "state": "Scheduled"
        });
        assert_eq!(running_broadcast(&live).as_deref(), Some("live1"));
        assert_eq!(running_broadcast(&ended), None);
        assert_eq!(scheduled_broadcast(&scheduled).as_deref(), Some("soon1"));
    }
}
