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

pub fn recordings_dir_for(root: &Path, studio: &Studio) -> PathBuf {
    let custom = studio.recording_dir.trim();
    if custom.is_empty() {
        recordings_dir(root)
    } else {
        PathBuf::from(custom)
    }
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
    fn output_recording_and_audio_settings_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.keyframe_sec = 4;
        studio.encoder = "libx264".into();
        studio.recording_dir = "/tmp/obst-recs".into();
        studio.recording_format = "mp4".into();
        studio.sample_rate = 44100;
        studio.audio_channels = 1;
        studio.downscale = "lanczos".into();
        studio.clip_hotkey = "F9".into();
        studio.output_size = "1080p".into();
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.keyframe_sec, 4);
        assert_eq!(loaded.encoder, "libx264");
        assert_eq!(loaded.recording_dir, "/tmp/obst-recs");
        assert_eq!(loaded.recording_format, "mp4");
        assert_eq!(loaded.sample_rate, 44100);
        assert_eq!(loaded.audio_channels, 1);
        assert_eq!(loaded.downscale, "lanczos");
        assert_eq!(loaded.clip_hotkey, "F9");
        assert_eq!(loaded.output_size, "1080p");
        let mut old = serde_json::to_value(Studio::default()).unwrap();
        let obj = old.as_object_mut().unwrap();
        obj.remove("keyframe_sec");
        obj.remove("encoder");
        obj.remove("recording_dir");
        obj.remove("sample_rate");
        let restored: Studio = serde_json::from_value(old).unwrap();
        assert_eq!(restored.keyframe_sec, 2);
        assert_eq!(restored.encoder, "auto");
        assert_eq!(restored.sample_rate, 48000);
    }

    #[test]
    fn mixer_devices_and_app_strips_round_trip_and_old_strips_still_load() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.mixer[2].device = "blue_snowball".into();
        studio.mixer[1].device = "hdmi.monitor".into();
        studio.mixer[2].volume = 0.4;
        studio.mixer[2].muted = true;
        let id = studio.add_audio_strip("app", "Firefox", "", "Firefox");
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.mixer[2].device, "blue_snowball");
        assert_eq!(loaded.mixer[1].device, "hdmi.monitor");
        assert_eq!(loaded.mixer[2].volume, 0.4);
        assert!(loaded.mixer[2].muted);
        let app = loaded.mixer.iter().find(|strip| strip.id == id).unwrap();
        assert_eq!(app.app_name, "Firefox");

        let mut old = serde_json::to_value(Studio::default()).unwrap();
        if let Some(strips) = old.get_mut("mixer").and_then(|v| v.as_array_mut()) {
            for strip in strips {
                let obj = strip.as_object_mut().unwrap();
                obj.remove("kind");
                obj.remove("device");
                obj.remove("app_name");
            }
        }
        let restored: Studio = serde_json::from_value(old).unwrap();
        assert_eq!(restored.mixer.len(), 4);
        assert_eq!(restored.mixer[2].kind_name(), "mic");
        assert!(restored.mixer[2].device.is_empty());
    }
}
