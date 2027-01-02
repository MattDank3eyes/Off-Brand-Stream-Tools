use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::redact::redact;

pub const ACCOUNT_ORIGIN: &str = "https://offbrandstreamertools.stream";

#[derive(Clone, Debug, Default)]
pub struct AccountStatus {
    pub signed_in: bool,
    pub name: String,
    pub note: String,
    pub platforms: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DeviceLink {
    pub device_id: String,
    pub device_secret: String,
    pub login: String,
    pub id: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PlatformLink {
    pub login: String,
    pub id: String,
    pub device_id: String,
    pub device_secret: String,
    pub access_token: String,
    pub rumble_url: String,
    #[serde(default)]
    pub rumble_studio_url: String,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub scope: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StoredSession {
    pub cookie: String,
    pub account: Option<DeviceLink>,
    pub platforms: std::collections::BTreeMap<String, PlatformLink>,
    pub kick_channel: String,
    pub twitch_channel: String,
    #[serde(default)]
    pub signed_out: bool,
}

pub fn session_path(profile: &Path) -> PathBuf {
    profile.join("account-session.json")
}

fn keep_corrupt(path: &Path) {
    if !path.exists() {
        return;
    }
    let bak = path.with_extension("json.bad");
    let _ = fs::rename(path, bak);
}

pub fn load_session(profile: &Path) -> StoredSession {
    let path = session_path(profile);
    let Ok(text) = fs::read_to_string(&path) else {
        return StoredSession::default();
    };
    match serde_json::from_str(&text) {
        Ok(session) => session,
        Err(_) => {
            keep_corrupt(&path);
            StoredSession::default()
        }
    }
}

pub fn save_session(profile: &Path, session: &StoredSession) -> anyhow::Result<()> {
    fs::create_dir_all(profile)?;
    private_dir(profile)?;
    let path = session_path(profile);
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(session)?)?;
    private_file(&tmp)?;
    fs::rename(tmp, path)?;
    Ok(())
}

pub fn probe_account(origin: &str) -> AccountStatus {
    let url = format!("{origin}/health");
    match ureq::get(&url).timeout(Duration::from_secs(4)).call() {
        Ok(res) if res.status() == 200 => AccountStatus {
            signed_in: false,
            name: String::new(),
            note: "Account server answered. Sign in to restore the saved desktop session.".into(),
            platforms: Vec::new(),
        },
        Ok(res) => AccountStatus {
            signed_in: false,
            name: String::new(),
            note: format!("Account server returned {}.", res.status()),
            platforms: Vec::new(),
        },
        Err(err) => AccountStatus {
            signed_in: false,
            name: String::new(),
            note: redact(&format!("Account server was not reached: {err}")),
            platforms: Vec::new(),
        },
    }
}

pub fn login_url(origin: &str) -> String {
    format!("{origin}/login")
}

pub fn open_account(profile: &Path, origin: &str) -> AccountStatus {
    restore(profile, origin)
}

pub fn restore(profile: &Path, origin: &str) -> AccountStatus {
    let existing = load_session(profile);
    if existing.signed_out {
        return AccountStatus {
            signed_in: false,
            name: String::new(),
            note: "Signed out on this computer. Sign in to use an account here.".into(),
            platforms: Vec::new(),
        };
    }
    if existing.account.as_ref().map(|a| a.login.is_empty()).unwrap_or(true) && existing.cookie.is_empty() {
        if let Some(mut status) = crate::electron_session::import_existing(profile, origin) {
            let _ = crate::ingest::sync_signed_in(profile, origin, false);
            let session = load_session(profile);
            status.platforms = linked_platforms(&session);
            return status;
        }
    }
    let mut session = load_session(profile);
    if let Some(account) = session.account.clone() {
        if !account.login.is_empty() {
            if !account.device_id.is_empty() && !account.device_secret.is_empty() {
                let _ = refresh_device(origin, "account", &account.device_id, &account.device_secret);
            }
            if session_can_import_bundle(&session) {
                let _ = refresh_platform_tokens(profile, origin);
            }
            let _ = crate::ingest::sync_signed_in(profile, origin, false);
            session = load_session(profile);
            return signed_in_status(
                &session,
                &account.login,
                &format!("Signed in as {}. The desktop session was restored from this computer.", account.login),
            );
        }
    }
    if !session.cookie.is_empty() {
        if let Some(name) = probe_dashboard(origin, &session.cookie) {
            let cookie = session.cookie.clone();
            let _ = import_bundle(origin, &cookie, &mut session);
            session.account = Some(DeviceLink {
                device_id: String::new(),
                device_secret: String::new(),
                login: name.clone(),
                id: "web".into(),
            });
            let _ = save_session(profile, &session);
            let _ = crate::ingest::sync_signed_in(profile, origin, false);
            session = load_session(profile);
            return signed_in_status(&session, &name, &format!("Signed in as {name}. The website cookie session was restored."));
        }
    }
    probe_account(origin)
}

pub fn sign_out(profile: &Path) -> AccountStatus {
    let mut session = StoredSession::default();
    session.signed_out = true;
    let _ = save_session(profile, &session);
    login_log(profile, "signed out on this computer");
    AccountStatus {
        signed_in: false,
        name: String::new(),
        note: "Signed out on this computer. The other app's login was left alone.".into(),
        platforms: Vec::new(),
    }
}

fn signed_in_status(session: &StoredSession, name: &str, note: &str) -> AccountStatus {
    AccountStatus {
        signed_in: true,
        name: name.to_string(),
        note: note.to_string(),
        platforms: linked_platforms(session),
    }
}

pub fn platform_linked(link: &PlatformLink) -> bool {
    !link.access_token.is_empty() || !link.rumble_url.is_empty()
}

pub fn platform_is_linked(id: &str, link: &PlatformLink) -> bool {
    platform_linked(link)
        || !link.rumble_studio_url.trim().is_empty()
        || (id == "x" && !link.login.trim().is_empty())
}

pub fn linked_platforms(session: &StoredSession) -> Vec<String> {
    let mut platforms: Vec<String> = session
        .platforms
        .iter()
        .filter(|(name, link)| platform_is_linked(name, link))
        .map(|(name, _)| name.clone())
        .collect();
    platforms.sort();
    platforms
}

pub fn destination_login(session: &StoredSession, id: &str) -> String {
    let Some(link) = session.platforms.get(id) else {
        return "not linked".into();
    };
    if !platform_is_linked(id, link) {
        return "not linked".into();
    }
    if id == "rumble" && link.access_token.is_empty() {
        return "stream link saved".into();
    }
    if link.login.is_empty() {
        "linked".into()
    } else {
        link.login.clone()
    }
}

pub fn sign_in(profile: &Path, origin: &str, platform: &str) -> Result<AccountStatus, String> {
    let (verifier, challenge) = pkce_pair();
    let state = random_token(24);
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let mut url = url::Url::parse(&format!("{origin}/auth/desktop/go")).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("desktop", "1")
        .append_pair("platform", platform)
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("port", &port.to_string());
    login_log(profile, "opened the website sign-in and waiting for the localhost callback");
    open_browser(url.as_str())?;
    let (code, got_state) = wait_callback(&listener, Duration::from_secs(180)).map_err(|err| {
        login_log(profile, "sign-in callback did not arrive");
        err
    })?;
    if got_state != state {
        return Err("The sign-in state did not match.".into());
    }
    let body = redeem(origin, &code, &verifier, &state)?;
    let mut session = load_session(profile);
    let login = body
        .get("account")
        .and_then(|a| a.get("login"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let id = body
        .get("account")
        .and_then(|a| a.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let link = DeviceLink {
        device_id: json_str(&body, "device_id"),
        device_secret: json_str(&body, "device_secret"),
        login: login.clone(),
        id,
    };
    if platform == "account" {
        session.account = Some(link);
        if session.kick_channel.is_empty() {
            session.kick_channel = login.clone();
        }
    } else {
        session.platforms.insert(
            platform.to_string(),
            PlatformLink {
                login: login.clone(),
                id: body.get("account").and_then(|a| a.get("id")).and_then(|v| v.as_str()).unwrap_or("").into(),
                device_id: json_str(&body, "device_id"),
                device_secret: json_str(&body, "device_secret"),
                access_token: json_str(&body, "access_token"),
                rumble_url: String::new(),
                rumble_studio_url: String::new(),
                client_id: json_str(&body, "client_id"),
                scope: json_str(&body, "scope"),
            },
        );
        if platform == "kick" && session.kick_channel.is_empty() {
            session.kick_channel = login.clone();
        }
        if platform == "twitch" && session.twitch_channel.is_empty() {
            session.twitch_channel = login.clone();
        }
    }
    if session_can_import_bundle(&session) {
        let cookie = session.cookie.clone();
        let _ = import_bundle(origin, &cookie, &mut session);
    }
    session.signed_out = false;
    save_session(profile, &session).map_err(|e| e.to_string())?;
    login_log(profile, "session saved in this user's profile");
    let report = crate::ingest::sync_signed_in(profile, origin, false);
    session = load_session(profile);
    if login.is_empty() {
        return Ok(AccountStatus {
            signed_in: false,
            name: String::new(),
            note: "The website returned, but it did not include an account name.".into(),
            platforms: Vec::new(),
        });
    }
    Ok(signed_in_status(
        &session,
        &login,
        &format!(
            "Signed in as {login}. The session is stored only in this computer's profile. {}",
            crate::ingest::updated_keys_notice(&report.filled)
        ),
    ))
}

pub fn note_login(profile: &Path, line: &str) {
    login_log(profile, line);
}

fn private_dir(path: &Path) -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    let _ = path;
    Ok(())
}

fn private_file(path: &Path) -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    let _ = path;
    Ok(())
}

fn login_log(profile: &Path, line: &str) {
    let _ = fs::create_dir_all(profile);
    let path = profile.join("login.log");
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
        let _ = private_file(&path);
    }
}

pub fn refresh_platform_tokens(profile: &Path, origin: &str) -> Result<(), String> {
    let mut session = load_session(profile);
    if !session_can_import_bundle(&session) {
        return Err("No saved website session or desktop account credentials to refresh platform logins.".into());
    }
    let cookie = session.cookie.clone();
    import_bundle(origin, &cookie, &mut session)?;
    save_session(profile, &session).map_err(|e| e.to_string())?;
    Ok(())
}

fn session_can_import_bundle(session: &StoredSession) -> bool {
    if !session.cookie.is_empty() {
        return true;
    }
    session
        .account
        .as_ref()
        .is_some_and(|account| !account.device_id.is_empty() && !account.device_secret.is_empty())
}

pub fn import_bundle(origin: &str, cookie: &str, session: &mut StoredSession) -> Result<Vec<String>, String> {
    let mut req = ureq::post(&format!("{origin}/auth/desktop/bundle"))
        .set("accept", "application/json")
        .set("content-type", "application/json")
        .set("x-offbrand-desktop", "1")
        .timeout(Duration::from_secs(8));
    let payload = if !cookie.is_empty() {
        req = req.set("cookie", cookie);
        "{}".to_string()
    } else if let Some(account) = session.account.as_ref().filter(|account| {
        !account.device_id.is_empty() && !account.device_secret.is_empty()
    }) {
        serde_json::json!({
            "platform": "account",
            "device_id": account.device_id,
            "device_secret": account.device_secret,
        })
        .to_string()
    } else {
        return Err("No saved website session or desktop account credentials to import connections.".into());
    };
    let res = match req.send_string(&payload) {
        Ok(res) => res,
        Err(ureq::Error::Status(code, res)) => {
            let text = res.into_string().unwrap_or_default();
            if serde_json::from_str::<serde_json::Value>(&text).is_err() {
                return Err(format!(
                    "Bundle import returned {code} with a non-JSON response."
                ));
            }
            return Err(format!("Bundle import returned {code}."));
        }
        Err(err) => return Err(redact(&err.to_string())),
    };
    if res.status() != 200 {
        return Err(format!("Bundle import returned {}.", res.status()));
    }
    let text = res.into_string().map_err(|e| e.to_string())?;
    let body: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
        "Bundle import returned a page instead of connection data.".to_string()
    })?;
    Ok(apply_bundle(session, &body))
}

pub fn apply_bundle(session: &mut StoredSession, body: &serde_json::Value) -> Vec<String> {
    let mut saved = Vec::new();
    let Some(platforms) = body.get("platforms").and_then(|v| v.as_object()) else {
        return saved;
    };
    for (name, row) in platforms {
        let login = row.get("account").and_then(|a| a.get("login")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let id = row.get("account").and_then(|a| a.get("id")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        session.platforms.insert(
            name.clone(),
            PlatformLink {
                login: login.clone(),
                id,
                device_id: row.get("device_id").and_then(|v| v.as_str()).unwrap_or("").into(),
                device_secret: row.get("device_secret").and_then(|v| v.as_str()).unwrap_or("").into(),
                access_token: row.get("access_token").and_then(|v| v.as_str()).unwrap_or("").into(),
                rumble_url: row.get("rumble_url").and_then(|v| v.as_str()).unwrap_or("").into(),
                rumble_studio_url: row
                    .get("rumble_studio_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .into(),
                client_id: row.get("client_id").and_then(|v| v.as_str()).unwrap_or("").into(),
                scope: row.get("scope").and_then(|v| v.as_str()).unwrap_or("").into(),
            },
        );
        if name == "kick" && session.kick_channel.is_empty() {
            session.kick_channel = login.clone();
        }
        if name == "twitch" && session.twitch_channel.is_empty() {
            session.twitch_channel = login;
        }
        saved.push(name.clone());
    }
    saved.sort();
    saved
}

pub(crate) fn probe_dashboard(origin: &str, cookie: &str) -> Option<String> {
    let res = ureq::get(&format!("{origin}/dashboard"))
        .set("cookie", cookie)
        .timeout(Duration::from_secs(6))
        .call()
        .ok()?;
    if res.status() != 200 {
        return None;
    }
    let html = res.into_string().ok()?;
    let marker = "class=\"who-name\">";
    let start = html.find(marker)? + marker.len();
    let end = html[start..].find('<')? + start;
    let name = html[start..end].replace("&amp;", "&").replace("&lt;", "<");
    let name = name.trim().chars().take(80).collect::<String>();
    if name.is_empty() { None } else { Some(name) }
}

fn refresh_device(origin: &str, platform: &str, device_id: &str, device_secret: &str) -> Result<(), String> {
    if device_id.is_empty() || device_secret.is_empty() {
        return Err("no device".into());
    }
    let res = ureq::post(&format!("{origin}/auth/desktop/refresh"))
        .set("content-type", "application/json")
        .timeout(Duration::from_secs(8))
        .send_json(serde_json::json!({
            "platform": platform,
            "device_id": device_id,
            "device_secret": device_secret,
        }))
        .map_err(|e| redact(&e.to_string()))?;
    if res.status() == 200 { Ok(()) } else { Err(format!("refresh {}", res.status())) }
}

fn redeem(origin: &str, code: &str, verifier: &str, state: &str) -> Result<serde_json::Value, String> {
    let res = ureq::post(&format!("{origin}/auth/desktop/token"))
        .set("content-type", "application/json")
        .set("accept", "application/json")
        .timeout(Duration::from_secs(12))
        .send_json(serde_json::json!({ "code": code, "verifier": verifier, "state": state }))
        .map_err(|e| redact(&e.to_string()))?;
    if res.status() != 200 {
        return Err("The website refused the desktop sign-in.".into());
    }
    res.into_json().map_err(|e| e.to_string())
}

fn wait_callback(listener: &TcpListener, timeout: Duration) -> Result<(String, String), String> {
    let start = Instant::now();
    while start.elapsed() < timeout {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                while buf.len() < 8192 {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let req = String::from_utf8_lossy(&buf);
                let line = req.lines().next().unwrap_or("");
                let path = line.split_whitespace().nth(1).unwrap_or("");
                let parsed = url::Url::parse(&format!("http://127.0.0.1{path}")).ok();
                let code = parsed.as_ref().and_then(|u| u.query_pairs().find(|(k, _)| k == "code").map(|(_, v)| v.to_string()));
                let state = parsed.as_ref().and_then(|u| u.query_pairs().find(|(k, _)| k == "state").map(|(_, v)| v.to_string()));
                let ok = code.is_some() && state.is_some();
                let body = if ok {
                    "<html><body style='background:#14110e;color:#f3eadc;font-family:sans-serif;padding:40px'>Sign-in returned to Off-Brand Studio. You can close this tab.</body></html>"
                } else {
                    "<html><body style='background:#14110e;color:#f3eadc;font-family:sans-serif;padding:40px'>This tab is not the sign-in return. Keep the Off-Brand Studio window open.</body></html>"
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                if let (Some(code), Some(state)) = (code, state) {
                    return Ok((code, state));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(err) => return Err(err.to_string()),
        }
    }
    Err("Sign-in timed out. The website login did not return to this app.".into())
}

fn open_browser(url: &str) -> Result<(), String> {
    crate::open_url::open_http_url(url).map_err(|err| {
        if err.contains("http or https") {
            "Could not open the sign-in page.".into()
        } else {
            err.replace("dock URL", "sign-in page")
        }
    })
}

fn pkce_pair() -> (String, String) {
    let mut bytes = [0u8; 48];
    rand::thread_rng().fill_bytes(&mut bytes);
    let verifier = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn random_token(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn json_str(body: &serde_json::Value, key: &str) -> String {
    body.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

#[derive(Clone, Debug, Default)]
pub struct StreamTarget {
    pub server: String,
    pub key: String,
}

#[derive(Clone, Debug, Default)]
pub struct StreamKeyRecord {
    pub server: String,
    pub key: String,
    pub source: String,
    pub saved_at: u64,
}

pub fn load_stream_keys(profile: &Path) -> std::collections::HashMap<String, StreamTarget> {
    load_stream_key_records(profile)
        .into_iter()
        .map(|(dest, row)| (dest, StreamTarget { server: row.server, key: row.key }))
        .collect()
}

pub fn load_stream_key_records(profile: &Path) -> std::collections::HashMap<String, StreamKeyRecord> {
    let path = profile.join("stream-keys.json");
    let Ok(text) = fs::read_to_string(path) else { return std::collections::HashMap::new() };
    let Ok(map) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&text) else {
        return std::collections::HashMap::new();
    };
    let mut out = std::collections::HashMap::new();
    for (dest, value) in map {
        let server = value.get("server").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let key = value.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let source = value.get("source").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let saved_at = value.get("saved_at").and_then(|v| v.as_u64()).unwrap_or(0);
        if !key.is_empty() {
            out.insert(dest, StreamKeyRecord { server, key, source, saved_at });
        }
    }
    out
}

pub fn backup_stream_keys(profile: &Path) -> anyhow::Result<()> {
    let path = profile.join("stream-keys.json");
    if !path.is_file() {
        return Ok(());
    }
    let backup = profile.join("stream-keys.backup.json");
    fs::copy(&path, &backup)?;
    private_file(&backup)?;
    Ok(())
}

pub fn save_stream_key(profile: &Path, dest: &str, server: &str, key: &str) -> anyhow::Result<()> {
    save_stream_key_with_source(profile, dest, server, key, "manual")
}

pub fn save_stream_key_with_source(profile: &Path, dest: &str, server: &str, key: &str, source: &str) -> anyhow::Result<()> {
    let key = key.trim();
    if key.is_empty() {
        anyhow::bail!("Enter a stream key before saving.");
    }
    let mut server = server.trim().to_string();
    if server.is_empty() {
        server = crate::sinks::default_server(dest).to_string();
    }
    if server.is_empty() {
        anyhow::bail!("Enter a server URL before saving. This destination has no default ingest.");
    }
    let path = profile.join("stream-keys.json");
    let mut map: serde_json::Map<String, serde_json::Value> = match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str(&text) {
            Ok(map) => map,
            Err(_) => {
                keep_corrupt(&path);
                serde_json::Map::new()
            }
        },
        Err(_) => serde_json::Map::new(),
    };
    let saved_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    map.insert(
        dest.to_string(),
        serde_json::json!({ "server": server, "key": key, "source": source, "saved_at": saved_at }),
    );
    fs::create_dir_all(profile)?;
    crate::persist::write_atomic(&path, &serde_json::to_vec_pretty(&map)?)?;
    private_file(&path)?;
    Ok(())
}

pub fn remove_stream_key(profile: &Path, dest: &str) -> anyhow::Result<()> {
    let path = profile.join("stream-keys.json");
    let Ok(text) = fs::read_to_string(&path) else {
        return Ok(());
    };
    let mut map: serde_json::Map<String, serde_json::Value> = match serde_json::from_str(&text) {
        Ok(map) => map,
        Err(_) => {
            keep_corrupt(&path);
            return Ok(());
        }
    };
    if map.remove(dest).is_none() {
        return Ok(());
    }
    if map.is_empty() {
        let _ = fs::remove_file(&path);
        return Ok(());
    }
    crate::persist::write_atomic(&path, &serde_json::to_vec_pretty(&map)?)?;
    private_file(&path)?;
    Ok(())
}

pub fn sync_relink(profile: &Path, origin: &str) -> crate::ingest::LinkReport {
    crate::ingest::sync_signed_in(profile, origin, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_url_stays_on_the_account_origin() {
        assert!(login_url(ACCOUNT_ORIGIN).starts_with(ACCOUNT_ORIGIN));
        assert!(!login_url(ACCOUNT_ORIGIN).contains("token"));
    }

    #[test]
    fn session_file_is_private_and_bundle_lists_platforms() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = StoredSession::default();
        let body = serde_json::json!({
            "platforms": {
                "twitch": { "device_id": "devicetwitch", "device_secret": "secrettwitch", "account": { "id": "99", "login": "dankc" }, "access_token": "tw-access" },
                "kick": { "device_id": "devicekick", "device_secret": "secretkick", "account": { "id": "4242", "login": "dank" }, "access_token": "kick-access" }
            }
        });
        let saved = apply_bundle(&mut session, &body);
        assert_eq!(saved, vec!["kick".to_string(), "twitch".to_string()]);
        save_session(dir.path(), &session).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(session_path(dir.path())).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let loaded = load_session(dir.path());
        assert_eq!(loaded.platforms["twitch"].login, "dankc");
        assert_eq!(loaded.kick_channel, "dank");
        let mut stale = loaded;
        stale.platforms.get_mut("kick").unwrap().access_token = "old-kick".into();
        apply_bundle(&mut stale, &body);
        assert_eq!(stale.platforms["kick"].access_token, "kick-access");
        assert_eq!(stale.platforms["twitch"].access_token, "tw-access");
    }

    #[test]
    fn a_rumble_key_saved_without_a_server_loads_and_gets_the_default_ingest() {
        let dir = tempfile::tempdir().unwrap();
        save_stream_key(dir.path(), "rumble", "", "rumble-only-key").unwrap();
        let loaded = load_stream_keys(dir.path());
        let row = loaded.get("rumble").expect("rumble key");
        assert_eq!(row.key, "rumble-only-key");
        assert_eq!(row.server, crate::sinks::RUMBLE_SERVER);
        let refused = save_stream_key(dir.path(), "custom-1", "", "custom-key");
        assert!(refused.is_err());
    }

    #[test]
    fn corrupt_stream_keys_are_kept_aside_before_a_new_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stream-keys.json");
        fs::write(&path, b"{broken").unwrap();
        save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "fresh-key").unwrap();
        assert!(dir.path().join("stream-keys.json.bad").exists());
        let loaded = load_stream_keys(dir.path());
        assert_eq!(loaded["rumble"].key, "fresh-key");
        fs::write(session_path(dir.path()), b"{broken").unwrap();
        let session = load_session(dir.path());
        assert!(session.cookie.is_empty());
        assert!(session_path(dir.path()).with_extension("json.bad").exists());
    }

    #[test]
    fn removing_a_stream_key_drops_only_that_destination() {
        let dir = tempfile::tempdir().unwrap();
        save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "rumble-keep").unwrap();
        save_stream_key(dir.path(), "custom-1", "rtmp://example.test/live", "custom-keep").unwrap();
        remove_stream_key(dir.path(), "custom-1").unwrap();
        let keys = load_stream_keys(dir.path());
        assert!(keys.get("custom-1").is_none());
        assert_eq!(keys["rumble"].key, "rumble-keep");
        let raw = fs::read_to_string(dir.path().join("stream-keys.json")).unwrap();
        assert!(!raw.contains("custom-keep"));
        assert!(!raw.contains("custom-1"));
        remove_stream_key(dir.path(), "rumble").unwrap();
        assert!(load_stream_keys(dir.path()).is_empty());
        assert!(!dir.path().join("stream-keys.json").exists());
    }

    #[test]
    fn removing_a_stream_key_keeps_a_corrupt_file_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stream-keys.json");
        fs::write(&path, b"{broken").unwrap();
        remove_stream_key(dir.path(), "custom-1").unwrap();
        assert!(dir.path().join("stream-keys.json.bad").exists());
        assert!(!path.exists());
    }

    #[test]
    fn opening_account_after_restore_keeps_signed_in() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = StoredSession::default();
        session.account = Some(DeviceLink {
            login: "mattdank3eyes".into(),
            id: "web".into(),
            ..DeviceLink::default()
        });
        session.platforms.insert(
            "kick".into(),
            PlatformLink {
                login: "dank".into(),
                access_token: "kick-access".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "twitch".into(),
            PlatformLink {
                login: "dankc".into(),
                access_token: "twitch-access".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "youtube".into(),
            PlatformLink {
                access_token: "youtube-access".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert("x".into(), PlatformLink::default());
        save_session(dir.path(), &session).unwrap();
        let restored = restore(dir.path(), "http://127.0.0.1:9");
        assert!(restored.signed_in, "{}", restored.note);
        assert_eq!(restored.name, "mattdank3eyes");
        let opened = open_account(dir.path(), "http://127.0.0.1:9");
        assert!(opened.signed_in, "{}", opened.note);
        assert_eq!(opened.name, "mattdank3eyes");
        assert!(opened.platforms.iter().any(|name| name == "kick"));
        assert!(opened.platforms.iter().any(|name| name == "twitch"));
        assert!(opened.platforms.iter().any(|name| name == "youtube"));
        assert!(!opened.platforms.iter().any(|name| name == "x"));
        assert!(!opened.note.contains("Sign in to restore the saved desktop session"));
    }

    #[test]
    fn destination_login_names_the_account_and_ignores_an_empty_platform_row() {
        let mut session = StoredSession::default();
        session.platforms.insert(
            "kick".into(),
            PlatformLink {
                login: "mattdank3eyes".into(),
                access_token: "kick-access".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "youtube".into(),
            PlatformLink {
                access_token: "youtube-access".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert(
            "rumble".into(),
            PlatformLink {
                rumble_url: "https://rumble.com/live".into(),
                ..PlatformLink::default()
            },
        );
        session.platforms.insert("x".into(), PlatformLink::default());
        assert_eq!(destination_login(&session, "kick"), "mattdank3eyes");
        assert_eq!(destination_login(&session, "youtube"), "linked");
        assert_eq!(destination_login(&session, "rumble"), "stream link saved");
        assert_eq!(destination_login(&session, "x"), "not linked");
        assert_eq!(destination_login(&session, "twitch"), "not linked");
        assert_eq!(linked_platforms(&session), vec!["kick", "rumble", "youtube"]);
        session.platforms.insert(
            "x".into(),
            PlatformLink {
                login: "mattdank3eyes".into(),
                ..PlatformLink::default()
            },
        );
        assert!(platform_is_linked("x", session.platforms.get("x").unwrap()));
        assert_eq!(destination_login(&session, "x"), "mattdank3eyes");
        assert_eq!(
            linked_platforms(&session),
            vec!["kick", "rumble", "x", "youtube"]
        );
    }

    #[test]
    fn stream_keys_save_replaces_the_file_atomically() {
        let dir = tempfile::tempdir().unwrap();
        save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "first-key").unwrap();
        save_stream_key(dir.path(), "twitch", "rtmp://live.twitch.tv/app", "second-key").unwrap();
        let path = dir.path().join("stream-keys.json");
        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains("first-key"));
        assert!(raw.contains("second-key"));
        assert!(!dir.path().join("stream-keys.tmp").exists());
        assert!(!dir.path().join("stream-keys.json.tmp").exists());
    }

    #[test]
    fn saving_one_destination_leaves_the_others() {
        let dir = tempfile::tempdir().unwrap();
        save_stream_key(dir.path(), "antislave", "rtmp://anti.example/live", "anti-key").unwrap();
        save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "rumble-key").unwrap();
        save_stream_key(dir.path(), "rumble-studio", "rtmp://studio.rumble.example/live", "studio-key").unwrap();
        let keys = load_stream_keys(dir.path());
        assert_eq!(keys.get("antislave").map(|row| row.key.as_str()), Some("anti-key"));
        assert_eq!(keys.get("rumble").map(|row| row.key.as_str()), Some("rumble-key"));
        assert_eq!(keys.get("rumble-studio").map(|row| row.key.as_str()), Some("studio-key"));
        assert_eq!(keys.len(), 3);
    }

    #[test]
    fn pkce_challenge_is_sha256_of_verifier() {
        let (verifier, challenge) = pkce_pair();
        let expect = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, expect);
        assert!(verifier.len() >= 43);
    }

    fn spawn_bundle_mock(status: u16, content_type: &'static str, body: &'static str) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for _ in 0..8 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let reply = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes());
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[test]
    fn import_bundle_uses_account_device_credentials_when_cookie_is_empty() {
        let origin = spawn_bundle_mock(
            200,
            "application/json",
            r#"{"platforms":{"kick":{"device_id":"devicekick","device_secret":"secretkick","account":{"id":"4242","login":"dank"},"access_token":"kick-access"},"x":{"device_id":"devicex","device_secret":"secretx","account":{"id":"123456","login":"dankx"},"access_token":"x-access"}}}"#,
        );
        let mut session = StoredSession::default();
        session.account = Some(DeviceLink {
            device_id: "accountdevice".into(),
            device_secret: "accountsecret".into(),
            login: "matt".into(),
            id: "1".into(),
        });
        let saved = import_bundle(&origin, "", &mut session).expect("device bundle");
        assert_eq!(saved, vec!["kick".to_string(), "x".to_string()]);
        assert_eq!(session.platforms["kick"].login, "dank");
        assert_eq!(session.platforms["x"].access_token, "x-access");
        assert!(session.cookie.is_empty());
    }

    #[test]
    fn import_bundle_rejects_html_and_refresh_works_without_a_cookie() {
        let html = spawn_bundle_mock(200, "text/html", "<html>login</html>");
        let mut session = StoredSession::default();
        session.account = Some(DeviceLink {
            device_id: "accountdevice".into(),
            device_secret: "accountsecret".into(),
            login: "matt".into(),
            id: "1".into(),
        });
        let err = import_bundle(&html, "", &mut session).unwrap_err();
        assert!(err.contains("page instead of connection data"), "{err}");

        let dir = tempfile::tempdir().unwrap();
        save_session(dir.path(), &session).unwrap();
        let origin = spawn_bundle_mock(
            200,
            "application/json",
            r#"{"platforms":{"twitch":{"device_id":"devicetwitch","device_secret":"secrettwitch","account":{"id":"99","login":"dankc"},"access_token":"tw-access"}}}"#,
        );
        refresh_platform_tokens(dir.path(), &origin).expect("refresh with device creds");
        let loaded = load_session(dir.path());
        assert_eq!(loaded.platforms["twitch"].login, "dankc");
        assert!(loaded.cookie.is_empty());
        let keys_path = dir.path().join("stream-keys.json");
        let studio_path = crate::persist::studio_path(dir.path());
        fs::create_dir_all(studio_path.parent().unwrap()).unwrap();
        fs::write(&keys_path, br#"{"rumble":{"server":"rtmp://rtmp.rumble.com/live","key":"keep-rumble","source":"manual","saved_at":1}}"#).unwrap();
        fs::write(&studio_path, br#"{"keep":true}"#).unwrap();
        refresh_platform_tokens(dir.path(), &origin).unwrap();
        assert_eq!(fs::read_to_string(&keys_path).unwrap().contains("keep-rumble"), true);
        assert_eq!(fs::read_to_string(&studio_path).unwrap(), r#"{"keep":true}"#);
    }
}
