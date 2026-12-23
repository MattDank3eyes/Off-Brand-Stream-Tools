//! User-created docks: a name and a URL, stored with the studio profile.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomDock {
    pub id: String,
    pub name: String,
    pub url: String,
}

pub fn new_custom_dock(name: &str, url: &str) -> CustomDock {
    let url = crate::open_url::normalize_http_url(url).unwrap_or_else(|_| url.trim().to_string());
    CustomDock {
        id: format!("custom-{}", next_id()),
        name: name.trim().to_string(),
        url,
    }
}

pub fn add_custom_dock(docks: &mut Vec<CustomDock>, name: &str, url: &str) -> Option<String> {
    let dock = new_custom_dock(name, url);
    if dock.name.is_empty() || dock.url.is_empty() {
        return None;
    }
    let id = dock.id.clone();
    docks.push(dock);
    Some(id)
}

pub fn rename_custom_dock(docks: &mut [CustomDock], id: &str, name: &str, url: &str) -> bool {
    let name = name.trim();
    let url = match crate::open_url::normalize_http_url(url) {
        Ok(url) => url,
        Err(_) => url.trim().to_string(),
    };
    if name.is_empty() || url.is_empty() {
        return false;
    }
    let Some(dock) = docks.iter_mut().find(|dock| dock.id == id) else {
        return false;
    };
    dock.name = name.to_string();
    dock.url = url.to_string();
    true
}

pub fn remove_custom_dock(docks: &mut Vec<CustomDock>, id: &str) -> bool {
    let before = docks.len();
    docks.retain(|dock| dock.id != id);
    docks.len() != before
}

fn next_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{n:x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Studio;
    use crate::persist::{load_studio, save_studio, studio_path};

    #[test]
    fn custom_dock_create_rename_and_remove() {
        let mut docks = Vec::new();
        let id = add_custom_dock(&mut docks, "Chat popout", "https://example.test/chat").unwrap();
        assert_eq!(docks.len(), 1);
        assert_eq!(docks[0].name, "Chat popout");
        assert_eq!(docks[0].url, "https://example.test/chat");
        assert!(rename_custom_dock(
            &mut docks,
            &id,
            "Alerts",
            "https://example.test/alerts"
        ));
        assert_eq!(docks[0].name, "Alerts");
        assert_eq!(docks[0].url, "https://example.test/alerts");
        assert!(remove_custom_dock(&mut docks, &id));
        assert!(docks.is_empty());
        assert!(add_custom_dock(&mut docks, "  ", "https://example.test").is_none());
        let bare = add_custom_dock(&mut docks, "Bare host", "example.test/chat").unwrap();
        assert_eq!(
            docks.iter().find(|dock| dock.id == bare).unwrap().url,
            "https://example.test/chat"
        );
    }

    #[test]
    fn custom_docks_persist_across_studio_save_and_load() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        let id = add_custom_dock(
            &mut studio.custom_docks,
            "Dashboard",
            "https://example.test/dash",
        )
        .unwrap();
        save_studio(dir.path(), &studio).unwrap();
        let raw = std::fs::read_to_string(studio_path(dir.path())).unwrap();
        assert!(raw.contains("Dashboard"));
        assert!(raw.contains("https://example.test/dash"));
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.custom_docks.len(), 1);
        assert_eq!(loaded.custom_docks[0].id, id);
        assert_eq!(loaded.custom_docks[0].name, "Dashboard");
        rename_custom_dock(
            &mut studio.custom_docks,
            &id,
            "Renamed",
            "https://example.test/renamed",
        );
        save_studio(dir.path(), &studio).unwrap();
        let renamed = load_studio(dir.path());
        assert_eq!(renamed.custom_docks[0].name, "Renamed");
        remove_custom_dock(&mut studio.custom_docks, &id);
        save_studio(dir.path(), &studio).unwrap();
        assert!(load_studio(dir.path()).custom_docks.is_empty());
    }
}
