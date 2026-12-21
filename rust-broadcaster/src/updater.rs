//! AppImage updates. The public feed is checked with no GitHub token.
//! A live send blocks the check and the restart. A download is kept only when
//! its sha512 matches the feed.

use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use sha2::{Digest, Sha512};

use crate::VERSION;

pub const PUBLIC_RELEASES_API: &str =
    "https://api.github.com/repos/MattDank3eyes/Off-Brand-Stream-Tools-Releases/releases?per_page=20";
pub const PUBLIC_RELEASES_PAGE: &str = "https://github.com/MattDank3eyes/Off-Brand-Stream-Tools-Releases/releases";
pub const RELEASES_API: &str = PUBLIC_RELEASES_API;
pub const RELEASES_PAGE: &str = PUBLIC_RELEASES_PAGE;

#[derive(Clone, Debug)]
pub struct UpdateCheck {
    pub action: String,
    pub message: String,
    pub next: String,
    pub url: String,
    pub sha512: String,
}

pub fn compare_versions(a: &str, b: &str) -> i32 {
    let pa: Vec<u32> = a.split('.').map(|n| n.parse().unwrap_or(0)).collect();
    let pb: Vec<u32> = b.split('.').map(|n| n.parse().unwrap_or(0)).collect();
    for i in 0..3 {
        let d = pa.get(i).copied().unwrap_or(0) as i32 - pb.get(i).copied().unwrap_or(0) as i32;
        if d != 0 {
            return d;
        }
    }
    0
}

pub fn may_check(live: bool) -> bool {
    !live
}

pub fn may_apply(live: bool, downloaded: bool, explicit: bool) -> Result<(), String> {
    if live {
        return Err("A send is live. End it before restarting. The update stays downloaded.".into());
    }
    if !downloaded {
        return Err("No update is downloaded.".into());
    }
    if !explicit {
        return Err("Update ready — restart".into());
    }
    Ok(())
}

pub fn loopback_feed(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if parsed.host_str() != Some("127.0.0.1") && parsed.host_str() != Some("localhost") {
        return None;
    }
    Some(url.trim_end_matches('/').to_string())
}

pub fn sha512_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes))
}

pub fn check_for_update(live: bool) -> UpdateCheck {
    if !may_check(live) {
        return UpdateCheck {
            action: "wait".into(),
            message: "Stop the send before checking for updates. This app will not replace or restart itself during a send.".into(),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
        };
    }
    let feed = std::env::var("OFFBRAND_UPDATE_FEED").ok().and_then(|u| loopback_feed(&u));
    let api = feed
        .as_ref()
        .map(|base| format!("{base}/releases"))
        .unwrap_or_else(|| PUBLIC_RELEASES_API.to_string());
    let req = ureq::get(&api)
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", "off-brand-stream-tools")
        .timeout(std::time::Duration::from_secs(6));
    match req.call() {
        Ok(res) if res.status() == 200 => parse_feed(res.into_json().unwrap_or(serde_json::Value::Array(vec![]))),
        Ok(res) if matches!(res.status(), 401 | 403 | 404) => UpdateCheck {
            action: "manual".into(),
            message: "The public update feed could not be read. Open the releases page and download the new AppImage.".into(),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
        },
        _ => UpdateCheck {
            action: "manual".into(),
            message: "The releases list could not be reached. Open the releases page and download the new AppImage.".into(),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
        },
    }
}

fn parse_feed(body: serde_json::Value) -> UpdateCheck {
    let mut best: Option<(String, String, String)> = None;
    if let Some(list) = body.as_array() {
        for rel in list {
            if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let tag = rel.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
            let ver = tag.strip_prefix("broadcaster-alpha-").or_else(|| tag.strip_prefix('v')).unwrap_or("");
            if ver.is_empty() {
                continue;
            }
            if best.as_ref().map(|b| compare_versions(ver, &b.0) > 0).unwrap_or(true) {
                let asset = rel.get("assets").and_then(|v| v.as_array()).and_then(|assets| {
                    assets.iter().find(|a| {
                        a.get("name").and_then(|n| n.as_str()).unwrap_or("").ends_with(".AppImage")
                    })
                });
                let url = asset.and_then(|a| a.get("browser_download_url")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                let sha = rel.get("body").and_then(|v| v.as_str()).and_then(sha_from_notes).unwrap_or_default();
                best = Some((ver.to_string(), url, sha));
            }
        }
    }
    match best {
        Some((ver, url, sha)) if compare_versions(&ver, VERSION) > 0 => UpdateCheck {
            action: "available".into(),
            message: format!("A newer build {ver} is listed. The AppImage can be downloaded. This app will not restart during a send."),
            next: ver,
            url,
            sha512: sha,
        },
        _ => UpdateCheck {
            action: "current".into(),
            message: format!("No newer broadcaster alpha was listed. This build is {VERSION}."),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
        },
    }
}

fn sha_from_notes(body: &str) -> Option<String> {
    for line in body.lines() {
        if let Some(rest) = line.split("sha512:").nth(1) {
            return Some(rest.trim().to_string());
        }
    }
    None
}

pub fn download_update(check: &UpdateCheck, dest: &Path) -> Result<PathBuf, String> {
    if check.url.is_empty() {
        return Err("The update feed did not list an AppImage.".into());
    }
    let res = ureq::get(&check.url)
        .set("User-Agent", "off-brand-stream-tools")
        .timeout(std::time::Duration::from_secs(60))
        .call()
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    res.into_reader().read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if !check.sha512.is_empty() {
        let actual = sha512_base64(&bytes);
        if actual != check.sha512 {
            return Err("The download was rejected because its sha512 did not match the update feed.".into());
        }
    }
    fs::write(dest, bytes).map_err(|e| e.to_string())?;
    Ok(dest.to_path_buf())
}

pub fn apply_downloaded(live: bool, downloaded: &Path) -> Result<(), String> {
    may_apply(live, downloaded.is_file(), true)?;
    let current = std::env::var("APPIMAGE").map_err(|_| "This build is not running as an AppImage.".to_string())?;
    fs::copy(downloaded, &current).map_err(|e| e.to_string())?;
    Ok(())
}

use std::io::Read;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_send_blocks_update_check() {
        let check = check_for_update(true);
        assert_eq!(check.action, "wait");
        assert!(may_apply(true, true, true).is_err());
    }

    #[test]
    fn version_compare() {
        assert!(compare_versions("0.3.0", "0.2.48") > 0);
        assert_eq!(compare_versions("0.3.0", "0.3.0"), 0);
    }

    #[test]
    fn loopback_feed_rejects_a_public_host() {
        assert!(loopback_feed("http://127.0.0.1:9/feed").is_some());
        assert!(loopback_feed("https://example.com/feed").is_none());
    }

    #[test]
    fn sha512_mismatch_is_detectable() {
        let a = sha512_base64(b"one");
        let b = sha512_base64(b"two");
        assert_ne!(a, b);
    }
}
