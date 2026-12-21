//! Update check. Never installs or restarts during a live send. Never sends a token.

use crate::VERSION;

pub const RELEASES_API: &str =
    "https://api.github.com/repos/MattDank3eyes/Off-Brand-Stream-Tools/releases?per_page=20";
pub const RELEASES_PAGE: &str = "https://github.com/MattDank3eyes/Off-Brand-Stream-Tools/releases";

#[derive(Clone, Debug)]
pub struct UpdateCheck {
    pub action: String,
    pub message: String,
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

pub fn check_for_update(live: bool) -> UpdateCheck {
    if live {
        return UpdateCheck {
            action: "wait".into(),
            message: "Stop the send before checking for updates. This app will not replace or restart itself during a send.".into(),
        };
    }
    let req = ureq::get(RELEASES_API)
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", "off-brand-stream-tools")
        .timeout(std::time::Duration::from_secs(6));
    match req.call() {
        Ok(res) if res.status() == 200 => {
            let body: serde_json::Value = res.into_json().unwrap_or(serde_json::Value::Array(vec![]));
            let mut best: Option<String> = None;
            if let Some(list) = body.as_array() {
                for rel in list {
                    if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false) {
                        continue;
                    }
                    let tag = rel.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
                    if let Some(ver) = tag.strip_prefix("broadcaster-alpha-") {
                        if best.as_ref().map(|b| compare_versions(ver, b) > 0).unwrap_or(true) {
                            best = Some(ver.to_string());
                        }
                    }
                }
            }
            match best {
                Some(ver) if compare_versions(&ver, VERSION) > 0 => UpdateCheck {
                    action: "manual".into(),
                    message: format!("A newer build {ver} is listed. Download that AppImage and run the new file. This app will not replace itself."),
                },
                _ => UpdateCheck {
                    action: "current".into(),
                    message: format!("No newer broadcaster alpha was listed. This build is {VERSION}."),
                },
            }
        }
        Ok(res) if matches!(res.status(), 401 | 403 | 404) => UpdateCheck {
            action: "manual".into(),
            message: "This repository is private, so this app cannot see new releases by itself. Open the releases page in a browser where you are signed in.".into(),
        },
        _ => UpdateCheck {
            action: "manual".into(),
            message: "The releases list could not be reached. Open the releases page and download the new AppImage. This app does not install it.".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_send_blocks_update_check() {
        let check = check_for_update(true);
        assert_eq!(check.action, "wait");
    }

    #[test]
    fn version_compare() {
        assert!(compare_versions("0.3.0", "0.2.48") > 0);
        assert_eq!(compare_versions("0.3.0", "0.3.0"), 0);
    }
}
