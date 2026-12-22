use std::fs;
use std::path::{Path, PathBuf};

use directories::ProjectDirs;

use crate::model::Studio;

pub fn profile_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("OBST_PROFILE") {
        return PathBuf::from(override_dir);
    }
    if let Some(dirs) = ProjectDirs::from("stream", "OffBrand", "Off-Brand Stream Tools") {
        let primary = dirs.config_dir().to_path_buf();
        // Keep an existing studio profile if this computer already has one.
        // The Electron app profile is a different folder and is never written.
        if let Some(home) = std::env::var_os("HOME") {
            let legacy = PathBuf::from(home).join(".config").join("off-brandstreamtools");
            if legacy.join("broadcaster").join("studio.json").exists() && !primary.join("broadcaster").join("studio.json").exists() {
                return legacy;
            }
        }
        return primary;
    }
    PathBuf::from(".obst-profile")
}

pub fn studio_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("studio.json")
}

pub fn recordings_dir(root: &Path) -> PathBuf {
    root.join("recordings")
}

pub fn docks_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("docks.json")
}

pub fn clips_dir(root: &Path) -> PathBuf {
    root.join("clips")
}

pub fn load_studio(root: &Path) -> Studio {
    let path = studio_path(root);
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => Studio::default(),
    }
}

pub fn save_studio(root: &Path, studio: &Studio) -> anyhow::Result<()> {
    let path = studio_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(studio)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SourceKind;

    #[test]
    fn round_trip_keeps_scenes_and_never_writes_a_stream_key() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Camera);
        studio.destinations[1].key_hint = "should-not-persist".into();
        save_studio(dir.path(), &studio).unwrap();
        let raw = fs::read_to_string(studio_path(dir.path())).unwrap();
        assert!(!raw.contains("should-not-persist"));
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.scenes[0].sources.len(), 1);
    }

    #[test]
    fn an_older_studio_file_without_the_collapse_flag_still_loads() {
        let mut value = serde_json::to_value(Studio::default()).unwrap();
        value.as_object_mut().unwrap().remove("left_collapsed");
        let studio: Studio = serde_json::from_value(value).unwrap();
        assert!(!studio.left_collapsed);
    }

    #[test]
    fn an_older_studio_file_without_transition_settings_still_loads() {
        let mut value = serde_json::to_value(Studio::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.remove("transition_fade_rgb");
        obj.remove("stinger_path");
        obj.remove("portrait_guides");
        let studio: Studio = serde_json::from_value(value).unwrap();
        assert_eq!(studio.transition, "cut");
        assert!(!studio.portrait_guides);
    }
}
