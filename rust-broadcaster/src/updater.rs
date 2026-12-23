//! AppImage updates for the Rust studio.
//! The public feed is checked with no GitHub token.
//! A newer release tagged `studio-*`, `broadcaster-alpha-*`, or `v*` is offered
//! when it carries the matching Linux AppImage. A download is kept only when
//! its sha512 matches the notes, or when an older release matches SHA256SUMS.
//! A live send or a recording blocks the restart.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use base64::Engine;
use sha2::{Digest, Sha256, Sha512};

use crate::VERSION;

pub const PUBLIC_RELEASES_API: &str =
    "https://api.github.com/repos/Shard-Works-Studios/Off-Brand-Stream-Tools-Releases/releases?per_page=20";
pub const PUBLIC_RELEASES_PAGE: &str =
    "https://github.com/Shard-Works-Studios/Off-Brand-Stream-Tools-Releases/releases";
pub const RELEASES_API: &str = PUBLIC_RELEASES_API;
pub const RELEASES_PAGE: &str = PUBLIC_RELEASES_PAGE;
/// Future studio releases use this tag prefix. Example: `studio-0.3.1`.
pub const STUDIO_TAG_PREFIX: &str = "studio-";
/// Future studio AppImages use this name prefix. Example: `Off-Brand-Studio-0.3.1-x86_64.AppImage`.
pub const STUDIO_ASSET_PREFIX: &str = "Off-Brand-Studio-";
/// Older public Linux builds use this name prefix.
pub const ALPHA_ASSET_PREFIX: &str = "Off-Brand-Stream-Tools-broadcaster-alpha-";

#[derive(Clone, Debug)]
pub struct UpdateCheck {
    pub action: String,
    pub message: String,
    pub next: String,
    pub url: String,
    pub sha512: String,
    pub sha256: String,
    pub sums_url: String,
    pub asset: String,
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

pub fn may_apply(
    live: bool,
    recording: bool,
    downloaded: bool,
    explicit: bool,
) -> Result<(), String> {
    if live {
        return Err(
            "A send is live. End it before restarting. The update stays downloaded.".into(),
        );
    }
    if recording {
        return Err(
            "A recording is running. Stop it before restarting. The update stays downloaded."
                .into(),
        );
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

fn three_part_version(ver: &str) -> Option<String> {
    if ver.is_empty() || !ver.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    if ver.split('.').count() != 3 || ver.split('.').any(|part| part.is_empty()) {
        return None;
    }
    Some(ver.to_string())
}

pub fn studio_version_from_tag(tag: &str) -> Option<String> {
    three_part_version(tag.strip_prefix(STUDIO_TAG_PREFIX)?)
}

pub fn release_version_from_tag(tag: &str) -> Option<(String, ReleaseKind)> {
    if let Some(ver) = tag.strip_prefix(STUDIO_TAG_PREFIX) {
        return three_part_version(ver).map(|ver| (ver, ReleaseKind::Studio));
    }
    if let Some(ver) = tag.strip_prefix("broadcaster-alpha-") {
        return three_part_version(ver).map(|ver| (ver, ReleaseKind::Alpha));
    }
    if let Some(ver) = tag.strip_prefix('v') {
        return three_part_version(ver).map(|ver| (ver, ReleaseKind::Plain));
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReleaseKind {
    Studio,
    Alpha,
    Plain,
}

pub fn studio_asset_name(name: &str) -> bool {
    name.starts_with(STUDIO_ASSET_PREFIX) && name.ends_with(".AppImage")
}

pub fn alpha_asset_name(name: &str) -> bool {
    name.starts_with(ALPHA_ASSET_PREFIX) && name.ends_with(".AppImage")
}

fn asset_matches(kind: ReleaseKind, name: &str) -> bool {
    match kind {
        ReleaseKind::Studio => studio_asset_name(name),
        ReleaseKind::Alpha => alpha_asset_name(name),
        ReleaseKind::Plain => studio_asset_name(name) || alpha_asset_name(name),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn sha256_from_sums(sums: &str, asset: &str) -> Option<String> {
    for line in sums.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next().unwrap_or("").trim_start_matches('*');
        if name == asset && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn check_for_update(live: bool) -> UpdateCheck {
    if !may_check(live) {
        return UpdateCheck {
            action: "wait".into(),
            message: "Stop the send before checking for updates. This app will not replace or restart itself during a send.".into(),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
            sha256: String::new(),
            sums_url: String::new(),
            asset: String::new(),
        };
    }
    let feed = std::env::var("OFFBRAND_UPDATE_FEED")
        .ok()
        .and_then(|u| loopback_feed(&u));
    let api = feed
        .as_ref()
        .map(|base| format!("{base}/releases"))
        .unwrap_or_else(|| PUBLIC_RELEASES_API.to_string());
    let req = ureq::get(&api)
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", "off-brand-stream-tools")
        .timeout(std::time::Duration::from_secs(12));
    match req.call() {
        Ok(res) if res.status() == 200 => {
            choose_update(&res.into_json().unwrap_or(serde_json::Value::Array(vec![])), VERSION)
        }
        Ok(res) if matches!(res.status(), 401 | 403 | 404) => UpdateCheck {
            action: "error".into(),
            message: "The public update feed could not be read. Open the releases page and download the new AppImage.".into(),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
            sha256: String::new(),
            sums_url: String::new(),
            asset: String::new(),
        },
        _ => UpdateCheck {
            action: "error".into(),
            message: "The releases list could not be reached. Open the releases page and download the new AppImage.".into(),
            next: String::new(),
            url: String::new(),
            sha512: String::new(),
            sha256: String::new(),
            sums_url: String::new(),
            asset: String::new(),
        },
    }
}

pub fn choose_update(body: &serde_json::Value, current: &str) -> UpdateCheck {
    let mut best: Option<UpdateCheck> = None;
    if let Some(list) = body.as_array() {
        for rel in list {
            if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let tag = rel.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
            let Some((ver, kind)) = release_version_from_tag(tag) else {
                continue;
            };
            if compare_versions(&ver, current) <= 0 {
                continue;
            }
            if best
                .as_ref()
                .map(|b| compare_versions(&ver, &b.next) <= 0)
                .unwrap_or(false)
            {
                continue;
            }
            let assets = rel.get("assets").and_then(|v| v.as_array());
            let Some(assets) = assets else {
                continue;
            };
            let asset = assets
                .iter()
                .find(|a| {
                    let name = a.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    if kind == ReleaseKind::Plain && studio_asset_name(name) {
                        return true;
                    }
                    asset_matches(kind, name)
                })
                .or_else(|| {
                    if kind == ReleaseKind::Plain {
                        assets.iter().find(|a| {
                            alpha_asset_name(a.get("name").and_then(|n| n.as_str()).unwrap_or(""))
                        })
                    } else {
                        None
                    }
                });
            let Some(asset) = asset else {
                continue;
            };
            let asset_name = asset
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let url = asset
                .get("browser_download_url")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if url.is_empty() || asset_name.is_empty() {
                continue;
            }
            let sha = rel
                .get("body")
                .and_then(|v| v.as_str())
                .and_then(sha_from_notes)
                .unwrap_or_default();
            let sums_url = assets
                .iter()
                .find(|a| a.get("name").and_then(|n| n.as_str()) == Some("SHA256SUMS"))
                .and_then(|a| a.get("browser_download_url"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if sha.is_empty() && sums_url.is_empty() {
                continue;
            }
            best = Some(UpdateCheck {
                action: "available".into(),
                message: format!("Update available: {ver}."),
                next: ver,
                url,
                sha512: sha,
                sha256: String::new(),
                sums_url,
                asset: asset_name,
            });
        }
    }
    best.unwrap_or_else(|| UpdateCheck {
        action: "current".into(),
        message: format!("No newer release is listed. This build is {current}."),
        next: String::new(),
        url: String::new(),
        sha512: String::new(),
        sha256: String::new(),
        sums_url: String::new(),
        asset: String::new(),
    })
}

fn fetch_text(url: &str) -> Result<String, String> {
    let res = ureq::get(url)
        .set("User-Agent", "off-brand-stream-tools")
        .timeout(std::time::Duration::from_secs(30))
        .call()
        .map_err(|e| e.to_string())?;
    res.into_string().map_err(|e| e.to_string())
}

fn sha_from_notes(body: &str) -> Option<String> {
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("sha512:") {
            let hash = rest.trim();
            if !hash.is_empty() {
                return Some(hash.to_string());
            }
        }
        if let Some(rest) = trimmed.split("sha512:").nth(1) {
            let hash = rest.trim();
            if !hash.is_empty() {
                return Some(hash.to_string());
            }
        }
    }
    None
}

pub fn download_update(check: &UpdateCheck, dest: &Path) -> Result<PathBuf, String> {
    download_update_with_progress(check, dest, |_, _| {})
}

pub fn download_update_with_progress(
    check: &UpdateCheck,
    dest: &Path,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> Result<PathBuf, String> {
    if check.url.is_empty() {
        return Err("The update feed did not list a studio AppImage.".into());
    }
    if check.sha512.is_empty() && check.sha256.is_empty() && check.sums_url.is_empty() {
        return Err(
            "The update feed did not list a sha512 or SHA256SUMS for this AppImage.".into(),
        );
    }
    if compare_versions(&check.next, VERSION) <= 0 {
        return Err("That build is not newer than this studio.".into());
    }
    let res = ureq::get(&check.url)
        .set("User-Agent", "off-brand-stream-tools")
        .timeout(std::time::Duration::from_secs(180))
        .call()
        .map_err(|e| e.to_string())?;
    let total = res
        .header("Content-Length")
        .and_then(|v| v.parse::<u64>().ok());
    let mut reader = res.into_reader();
    let mut bytes = Vec::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&buf[..n]);
        on_progress(bytes.len() as u64, total);
    }
    if !check.sha512.is_empty() {
        let actual = sha512_base64(&bytes);
        if actual != check.sha512 {
            return Err(
                "The download was rejected because its sha512 did not match the update feed."
                    .into(),
            );
        }
    } else {
        let expected = if !check.sha256.is_empty() {
            check.sha256.clone()
        } else {
            let sums = fetch_text(&check.sums_url)?;
            sha256_from_sums(&sums, &check.asset)
                .ok_or_else(|| "SHA256SUMS did not list this AppImage.".to_string())?
        };
        if sha256_hex(&bytes) != expected.to_ascii_lowercase() {
            return Err(
                "The download was rejected because its sha256 did not match SHA256SUMS.".into(),
            );
        }
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(dest, bytes).map_err(|e| e.to_string())?;
    Ok(dest.to_path_buf())
}

pub fn backup_path(appimage: &Path) -> PathBuf {
    let mut name = appimage
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "Off-Brand-Studio.AppImage".into());
    name.push(".bak");
    appimage.with_file_name(name)
}

pub fn apply_downloaded(live: bool, recording: bool, downloaded: &Path) -> Result<PathBuf, String> {
    may_apply(live, recording, downloaded.is_file(), true)?;
    let current = std::env::var("APPIMAGE")
        .map_err(|_| "This build is not running as an AppImage.".to_string())?;
    let current = PathBuf::from(current);
    replace_appimage(&current, downloaded)
}

pub fn replace_appimage(current: &Path, downloaded: &Path) -> Result<PathBuf, String> {
    if !downloaded.is_file() {
        return Err("No update is downloaded.".into());
    }
    let backup = backup_path(current);
    fs::copy(current, &backup)
        .map_err(|e| format!("Could not keep a backup of the current AppImage: {e}"))?;
    let tmp = current.with_extension("AppImage.new");
    fs::copy(downloaded, &tmp).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&tmp).map_err(|e| e.to_string())?.permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&tmp, perms).map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, current).map_err(|e| e.to_string())?;
    Ok(backup)
}

/// Drop `/tmp/.mount_*` entries left by a previous AppImage so the next
/// process does not load that mount's libraries.
pub fn strip_appimage_mounts(path: &str) -> String {
    path.split(':')
        .filter(|part| !part.is_empty() && !part.starts_with("/tmp/.mount_"))
        .collect::<Vec<_>>()
        .join(":")
}

/// The updated AppImage must start with a clean environment. Inheriting the
/// previous mount's library and PipeWire paths is what made host capture fail.
pub fn clear_appimage_env(command: &mut Command) {
    for key in [
        "LD_LIBRARY_PATH",
        "SPA_PLUGIN_DIR",
        "PIPEWIRE_MODULE_DIR",
        "APPDIR",
        "APPIMAGE",
    ] {
        command.env_remove(key);
    }
}

pub fn restart_appimage(appimage: &Path) -> Result<(), String> {
    let mut command = Command::new(appimage);
    clear_appimage_env(&mut command);
    command
        .spawn()
        .map_err(|e| format!("The new AppImage did not start: {e}"))?;
    Ok(())
}

pub fn update_download_path(profile: &Path, version: &str) -> PathBuf {
    profile
        .join("broadcaster")
        .join("updates")
        .join(format!("Off-Brand-Studio-{version}-x86_64.AppImage"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn release(tag: &str, asset: &str, sha: &str) -> serde_json::Value {
        json!({
            "tag_name": tag,
            "draft": false,
            "body": format!("sha512: {sha}"),
            "assets": [{
                "name": asset,
                "browser_download_url": format!("https://example.test/{asset}")
            }]
        })
    }

    #[test]
    fn live_send_blocks_update_check() {
        let check = check_for_update(true);
        assert_eq!(check.action, "wait");
        assert!(may_apply(true, false, true, true).is_err());
    }

    #[test]
    fn recording_blocks_restart() {
        let err = may_apply(false, true, true, true).unwrap_err();
        assert!(err.contains("recording"), "{err}");
        assert!(may_apply(false, false, true, true).is_ok());
    }

    #[test]
    fn public_release_urls_use_shard_works_studios() {
        assert!(PUBLIC_RELEASES_API.contains("Shard-Works-Studios/Off-Brand-Stream-Tools-Releases"));
        assert!(
            PUBLIC_RELEASES_PAGE.contains("Shard-Works-Studios/Off-Brand-Stream-Tools-Releases")
        );
        assert!(!PUBLIC_RELEASES_API.contains("Shardscape-Studio"));
        assert!(!PUBLIC_RELEASES_PAGE.contains("Shardscape-Studio"));
        assert!(!PUBLIC_RELEASES_API.contains("MattDank3eyes"));
        assert!(!PUBLIC_RELEASES_PAGE.contains("MattDank3eyes"));
        assert_eq!(RELEASES_API, PUBLIC_RELEASES_API);
        assert_eq!(RELEASES_PAGE, PUBLIC_RELEASES_PAGE);
    }

    #[test]
    fn version_compare() {
        assert!(compare_versions("0.3.0", "0.2.48") > 0);
        assert_eq!(compare_versions("0.3.0", "0.3.0"), 0);
        assert!(compare_versions("0.3.1", "0.3.0") > 0);
    }

    #[test]
    fn chooses_the_newest_studio_tag() {
        let body = json!([
            release(
                "studio-0.3.1",
                "Off-Brand-Studio-0.3.1-x86_64.AppImage",
                "studio-one"
            ),
            release(
                "studio-0.3.4",
                "Off-Brand-Studio-0.3.4-x86_64.AppImage",
                "studio-two"
            ),
            release(
                "studio-0.2.9",
                "Off-Brand-Studio-0.2.9-x86_64.AppImage",
                "old-studio"
            )
        ]);
        let check = choose_update(&body, "0.3.2");
        assert_eq!(check.action, "available");
        assert_eq!(check.next, "0.3.4");
        assert_eq!(check.sha512, "studio-two");
        assert!(check.url.contains("Off-Brand-Studio-0.3.4"));
    }

    #[test]
    fn chooses_a_newer_broadcaster_alpha_appimage() {
        let body = json!([release(
            "broadcaster-alpha-0.3.4",
            "Off-Brand-Stream-Tools-broadcaster-alpha-0.3.4-linux-x86_64.AppImage",
            "alpha-hash"
        )]);
        let check = choose_update(&body, "0.3.2");
        assert_eq!(check.action, "available");
        assert_eq!(check.next, "0.3.4");
        assert_eq!(check.sha512, "alpha-hash");
        assert!(check
            .url
            .contains("broadcaster-alpha-0.3.4-linux-x86_64.AppImage"));
    }

    #[test]
    fn chooses_a_newer_v_tag() {
        let body = json!([release(
            "v0.3.4",
            "Off-Brand-Studio-0.3.4-x86_64.AppImage",
            "v-hash"
        )]);
        let check = choose_update(&body, "0.3.2");
        assert_eq!(check.action, "available");
        assert_eq!(check.next, "0.3.4");
        assert!(check.url.contains("Off-Brand-Studio-0.3.4"));
    }

    #[test]
    fn refuses_an_electron_alpha_older_than_this_build() {
        let body = json!([release(
            "broadcaster-alpha-0.2.47",
            "Off-Brand-Stream-Tools-broadcaster-alpha-0.2.47-linux-x86_64.AppImage",
            "old-alpha"
        )]);
        let check = choose_update(&body, "0.3.2");
        assert_eq!(check.action, "current");
        assert!(check.next.is_empty());
    }

    #[test]
    fn refuses_a_mismatched_appimage_for_the_tag() {
        let older = json!([
            release(
                "broadcaster-alpha-0.9.0",
                "Off-Brand-Studio-0.9.0-x86_64.AppImage",
                "wrong-asset"
            ),
            release(
                "studio-0.4.0",
                "Off-Brand-Stream-Tools-broadcaster-alpha-0.4.0-linux-x86_64.AppImage",
                "wrong-asset"
            )
        ]);
        let check = choose_update(&older, "0.3.2");
        assert_eq!(check.action, "current");
        assert!(check.next.is_empty());
    }

    #[test]
    fn older_release_without_sha512_keeps_the_sha256sums_asset() {
        let body = json!([{
            "tag_name": "broadcaster-alpha-0.3.4",
            "draft": false,
            "body": "Linux x86_64 AppImage. SHA256SUMS is next to the file.",
            "assets": [
                {
                    "name": "Off-Brand-Stream-Tools-broadcaster-alpha-0.3.4-linux-x86_64.AppImage",
                    "browser_download_url": "https://example.test/alpha.AppImage"
                },
                {
                    "name": "SHA256SUMS",
                    "browser_download_url": "https://example.test/SHA256SUMS"
                }
            ]
        }]);
        let check = choose_update(&body, "0.3.2");
        assert_eq!(check.action, "available");
        assert!(check.sha512.is_empty());
        assert_eq!(check.sums_url, "https://example.test/SHA256SUMS");
        assert_eq!(
            check.asset,
            "Off-Brand-Stream-Tools-broadcaster-alpha-0.3.4-linux-x86_64.AppImage"
        );
    }

    #[test]
    fn sha256sums_line_matches_the_appimage_name() {
        let sums = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Off-Brand-Studio-0.3.4-x86_64.AppImage\n";
        assert_eq!(
            sha256_from_sums(sums, "Off-Brand-Studio-0.3.4-x86_64.AppImage").as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert!(sha256_from_sums(sums, "other.AppImage").is_none());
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

    #[test]
    fn library_path_drops_previous_appimage_mounts() {
        let cleaned = strip_appimage_mounts(
            "/tmp/.mount_obst-aaa/usr/lib:/usr/lib:/tmp/.mount_OffBrand/usr/lib/pipewire-fallback:/opt/lib",
        );
        assert_eq!(cleaned, "/usr/lib:/opt/lib");
        assert_eq!(strip_appimage_mounts(""), "");
        assert_eq!(strip_appimage_mounts("/tmp/.mount_obst-old/usr/lib"), "");
    }

    #[test]
    fn relaunch_clears_the_appimage_runtime_environment() {
        let mut command = Command::new("true");
        command.env("LD_LIBRARY_PATH", "/tmp/.mount_obst-old/usr/lib");
        command.env("SPA_PLUGIN_DIR", "/tmp/.mount_obst-old/usr/lib/spa-0.2");
        command.env(
            "PIPEWIRE_MODULE_DIR",
            "/tmp/.mount_obst-old/usr/lib/pipewire-0.3",
        );
        command.env("APPDIR", "/tmp/.mount_obst-old");
        command.env("APPIMAGE", "/tmp/Off-Brand-Studio.AppImage");
        command.env("KEEP_ME", "yes");
        clear_appimage_env(&mut command);
        let removed: Vec<_> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .collect();
        for key in [
            "LD_LIBRARY_PATH",
            "SPA_PLUGIN_DIR",
            "PIPEWIRE_MODULE_DIR",
            "APPDIR",
            "APPIMAGE",
        ] {
            assert!(removed.iter().any(|name| name == key), "missing {key}");
        }
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "KEEP_ME" && value.is_some()));
    }

    #[test]
    fn replace_keeps_a_backup_beside_the_appimage() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("Off-Brand-Studio-0.3.0-x86_64.AppImage");
        let downloaded = dir.path().join("next.AppImage");
        fs::write(&current, b"old-build").unwrap();
        fs::write(&downloaded, b"new-build").unwrap();
        let backup = replace_appimage(&current, &downloaded).unwrap();
        assert_eq!(fs::read(&current).unwrap(), b"new-build");
        assert_eq!(fs::read(&backup).unwrap(), b"old-build");
        assert_eq!(
            backup.file_name().unwrap(),
            "Off-Brand-Studio-0.3.0-x86_64.AppImage.bak"
        );
    }
}
