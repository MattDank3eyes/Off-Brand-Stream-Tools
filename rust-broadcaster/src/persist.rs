use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use directories::ProjectDirs;

use crate::model::Studio;

pub fn write_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn profile_dir() -> PathBuf {
    if let Some(override_dir) = env_path("OBST_PROFILE_DIR").or_else(|| env_path("OBST_PROFILE")) {
        return override_dir;
    }
    let xdg = env_path("XDG_CONFIG_HOME");
    if let Some(dirs) = ProjectDirs::from("stream", "OffBrand", "Off-Brand Stream Tools") {
        let primary = dirs.config_dir().to_path_buf();
        if xdg.is_none() {
            if let Some(home) = std::env::var_os("HOME") {
                let legacy = PathBuf::from(home)
                    .join(".config")
                    .join("off-brandstreamtools");
                if legacy.join("broadcaster").join("studio.json").exists()
                    && !primary.join("broadcaster").join("studio.json").exists()
                {
                    return legacy;
                }
            }
        }
        return primary;
    }
    if let Some(xdg) = xdg {
        return xdg.join("off-brandstreamtools");
    }
    PathBuf::from(".obst-profile")
}

fn env_path(name: &str) -> Option<PathBuf> {
    let value = std::env::var_os(name)?;
    if value.is_empty() {
        return None;
    }
    let path = PathBuf::from(value);
    if path.is_absolute() {
        Some(path)
    } else {
        None
    }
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

pub fn chatterbox_path(root: &Path) -> PathBuf {
    crate::chatterbox::chatterbox_path(root)
}

pub fn dashboard_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("obst-dashboard.json")
}

pub fn load_dashboard(root: &Path) -> crate::obst_dash::ObstDash {
    let path = dashboard_path(root);
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save_dashboard(root: &Path, dash: &crate::obst_dash::ObstDash) -> anyhow::Result<()> {
    let path = dashboard_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(dash)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

pub fn mcp_token_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("mcp-token")
}

pub fn mcp_endpoint_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("mcp-endpoint.json")
}

pub fn agents_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("connected-agents.json")
}

pub fn load_or_create_mcp_token(root: &Path) -> anyhow::Result<String> {
    let path = mcp_token_path(root);
    if let Ok(text) = fs::read_to_string(&path) {
        let token = text.trim().to_string();
        if token.len() >= 32 {
            return Ok(token);
        }
    }
    rotate_mcp_token(root)
}

pub fn rotate_mcp_token(root: &Path) -> anyhow::Result<String> {
    let path = mcp_token_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let token = crate::mcp_server::generate_token();
    let tmp = path.with_extension("token.tmp");
    fs::write(&tmp, token.as_bytes())?;
    fs::rename(&tmp, &path)?;
    restrict_token_file(&path);
    Ok(token)
}

pub fn write_mcp_endpoint(
    root: &Path,
    port: u16,
    tier: &str,
    cloud_url: Option<&str>,
) -> anyhow::Result<()> {
    let path = mcp_endpoint_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut body = serde_json::json!({
        "version": crate::VERSION,
        "port": port,
        "url": format!("http://127.0.0.1:{port}/mcp"),
        "token_file": mcp_token_path(root),
        "default_tier": tier,
        "pid": std::process::id(),
    });
    if let Some(cloud_url) = cloud_url.map(str::trim).filter(|value| !value.is_empty()) {
        body["cloud_url"] = serde_json::Value::String(cloud_url.to_string());
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&body)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

pub fn remove_mcp_endpoint(root: &Path) {
    let _ = fs::remove_file(mcp_endpoint_path(root));
}

pub fn load_agents(root: &Path) -> crate::bot_connect::AgentBook {
    let path = agents_path(root);
    fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save_agents(root: &Path, book: &crate::bot_connect::AgentBook) -> anyhow::Result<()> {
    let path = agents_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(book)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

fn restrict_token_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub fn clips_dir(root: &Path) -> PathBuf {
    root.join("clips")
}

fn keep_corrupt(path: &Path) {
    if !path.exists() {
        return;
    }
    let bak = path.with_extension("json.bad");
    let _ = fs::rename(path, bak);
}

pub fn load_studio(root: &Path) -> Studio {
    let path = studio_path(root);
    match fs::read_to_string(&path) {
        Ok(text) => {
            let mut studio = match serde_json::from_str::<Studio>(&text) {
                Ok(studio) => studio,
                Err(_) => {
                    keep_corrupt(&path);
                    Studio::default()
                }
            };
            studio.normalize_loaded();
            studio.normalize_mixer();
            studio.adopt_mcp();
            studio.adopt_voice();
            studio.adopt_cohost();
            mirror_saved_destination_servers(root, &mut studio);
            studio
        }
        Err(_) => {
            let mut studio = Studio::default();
            studio.adopt_voice();
            studio.adopt_cohost();
            mirror_saved_destination_servers(root, &mut studio);
            studio
        }
    }
}

pub fn mirror_saved_destination_servers(root: &Path, studio: &mut Studio) {
    let keys = crate::account::load_stream_key_records(root);
    for dest in &mut studio.destinations {
        if !dest.server.trim().is_empty() {
            continue;
        }
        if let Some(row) = keys.get(&dest.id) {
            if !row.server.trim().is_empty() {
                dest.server = row.server.clone();
            }
        }
    }
}

pub fn save_studio(root: &Path, studio: &Studio) -> anyhow::Result<()> {
    let path = studio_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut studio = studio.clone();
    studio.normalize_mixer();
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&studio)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SourceKind;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn restore_env(name: &str, previous: Option<std::ffi::OsString>) {
        match previous {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }

    #[test]
    fn custom_destination_order_survives_save_and_reload() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.destinations[0].server = "rtmp://ingest.antislave.example/live".into();
        studio.destinations[2].server = "rtmp://rtmp.rumble.com/live".into();
        studio
            .destinations
            .iter_mut()
            .find(|dest| dest.id == "twitch")
            .unwrap()
            .server = "rtmp://live.twitch.tv/app".into();
        studio.destinations.rotate_left(2);
        studio.destinations.swap(0, 3);
        let ids: Vec<String> = studio
            .destinations
            .iter()
            .map(|dest| dest.id.clone())
            .collect();
        let servers: Vec<(String, String)> = studio
            .destinations
            .iter()
            .map(|dest| (dest.id.clone(), dest.server.clone()))
            .collect();
        crate::account::save_stream_key(
            dir.path(),
            "rumble",
            "rtmp://rtmp.rumble.com/live",
            "rumble-keep",
        )
        .unwrap();
        crate::account::save_stream_key(
            dir.path(),
            "twitch",
            "rtmp://live.twitch.tv/app",
            "twitch-keep",
        )
        .unwrap();
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        let loaded_ids: Vec<String> = loaded
            .destinations
            .iter()
            .map(|dest| dest.id.clone())
            .collect();
        assert_eq!(loaded_ids, ids);
        for (id, server) in &servers {
            let dest = loaded
                .destinations
                .iter()
                .find(|row| row.id == *id)
                .unwrap();
            assert_eq!(dest.id, *id);
            assert_eq!(dest.server, *server);
        }
        let keys = crate::account::load_stream_keys(dir.path());
        assert_eq!(keys["rumble"].key, "rumble-keep");
        assert_eq!(keys["twitch"].key, "twitch-keep");
        assert_eq!(keys["rumble"].server, "rtmp://rtmp.rumble.com/live");
        assert_eq!(keys["twitch"].server, "rtmp://live.twitch.tv/app");
    }

    #[test]
    fn renamed_scene_survives_a_config_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.add_source(SourceKind::Camera);
        studio.preview_scene = 0;
        studio.program_scene = 0;
        studio.rename_scene(0, "Main Stage").unwrap();
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.scenes[0].name, "Main Stage");
        assert_eq!(loaded.scenes[0].id, studio.scenes[0].id);
        assert_eq!(loaded.scenes[0].sources.len(), 1);
        assert_eq!(loaded.scenes[1].name, "Camera");
        assert_eq!(loaded.preview_scene, 0);
        assert_eq!(loaded.program_scene, 0);
    }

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
    fn dynamic_bitrate_round_trips_and_runtime_fields_stay_out_of_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.dynamic_bitrate = true;
        studio.active_video_kbps = 900;
        studio.dynamic_bitrate_state = "congested".into();
        save_studio(dir.path(), &studio).unwrap();
        let raw = fs::read_to_string(studio_path(dir.path())).unwrap();
        assert!(raw.contains("\"dynamic_bitrate\": true"));
        assert!(!raw.contains("active_video_kbps"));
        assert!(!raw.contains("congested"));
        let loaded = load_studio(dir.path());
        assert!(loaded.dynamic_bitrate);
        assert_eq!(loaded.active_video_kbps, 0);
    }

    #[test]
    fn voice_settings_round_trip_and_runtime_fields_stay_out_of_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.voice_enabled = true;
        studio.voice_device = "alsa_input.snowball".into();
        studio.voice_wake_phrase = "hey studio".into();
        studio.voice_wake_enabled = true;
        studio.voice_hot_phrases = true;
        studio.voice_allow_stream_commands = false;
        studio.voice_status = "hearing".into();
        studio.voice_last_command = "clip".into();
        studio.voice_last_transcript = "clip it".into();
        studio.voice_event_seq = 4;
        save_studio(dir.path(), &studio).unwrap();
        let raw = fs::read_to_string(studio_path(dir.path())).unwrap();
        assert!(raw.contains("\"voice_enabled\": true"));
        assert!(raw.contains("alsa_input.snowball"));
        assert!(raw.contains("hey studio"));
        assert!(!raw.contains("voice_status"));
        assert!(!raw.contains("clip it"));
        let loaded = load_studio(dir.path());
        assert!(loaded.voice_enabled);
        assert_eq!(loaded.voice_device, "alsa_input.snowball");
        assert_eq!(loaded.voice_wake_phrase, "hey studio");
        assert!(!loaded.voice_allow_stream_commands);
        assert_eq!(loaded.voice_status, "listening");
        assert!(loaded.voice_last_command.is_empty());
        assert_eq!(loaded.voice_event_seq, 0);
    }

    #[test]
    fn profile_dir_override_and_xdg_config_home_stay_off_the_home_profile() {
        let _guard = ENV_LOCK.lock().unwrap();
        let home = tempfile::tempdir().unwrap();
        let xdg = tempfile::tempdir().unwrap();
        let explicit = tempfile::tempdir().unwrap();
        let legacy = home
            .path()
            .join(".config")
            .join("off-brandstreamtools")
            .join("broadcaster");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("studio.json"), b"{}").unwrap();

        let previous_home = std::env::var_os("HOME");
        let previous_xdg = std::env::var_os("XDG_CONFIG_HOME");
        let previous_profile = std::env::var_os("OBST_PROFILE");
        let previous_profile_dir = std::env::var_os("OBST_PROFILE_DIR");
        std::env::set_var("HOME", home.path());
        std::env::set_var("XDG_CONFIG_HOME", xdg.path());
        std::env::remove_var("OBST_PROFILE");
        std::env::remove_var("OBST_PROFILE_DIR");
        let from_xdg = profile_dir();
        std::env::set_var("OBST_PROFILE_DIR", explicit.path());
        let from_override = profile_dir();
        restore_env("HOME", previous_home);
        restore_env("XDG_CONFIG_HOME", previous_xdg);
        restore_env("OBST_PROFILE", previous_profile);
        restore_env("OBST_PROFILE_DIR", previous_profile_dir);
        #[cfg(target_os = "linux")]
        {
            assert!(
                from_xdg.starts_with(xdg.path()),
                "XDG_CONFIG_HOME should own the profile, got {}",
                from_xdg.display()
            );
            assert!(!from_xdg.starts_with(home.path().join(".config").join("off-brandstreamtools")));
        }
        #[cfg(not(target_os = "linux"))]
        let _ = from_xdg;
        assert_eq!(from_override, explicit.path());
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
        studio.output_size = "1440p".into();
        studio.output_fps = 60;
        studio.video_kbps = 16000;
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
        assert_eq!(loaded.output_size, "1440p");
        assert_eq!(loaded.output_fps, 60);
        assert_eq!(loaded.video_kbps, 16000);
        crate::account::save_stream_key(dir.path(), "rumble", "rtmp://rtmp.rumble.com/live", "rumble-keep").unwrap();
        crate::account::save_stream_key(dir.path(), "antislave", "rtmp://ingest.antislave.com:1936/live", "anti-keep").unwrap();
        let mut upgrade = Studio::default();
        for dest in &mut upgrade.destinations {
            dest.server.clear();
        }
        save_studio(dir.path(), &upgrade).unwrap();
        let upgraded = load_studio(dir.path());
        let rumble = upgraded.destinations.iter().find(|d| d.id == "rumble").unwrap();
        let antislave = upgraded.destinations.iter().find(|d| d.id == "antislave").unwrap();
        assert_eq!(rumble.server, "rtmp://rtmp.rumble.com/live");
        assert_eq!(antislave.server, "rtmp://ingest.antislave.com:1936/live");
        let keys = crate::account::load_stream_keys(dir.path());
        assert_eq!(keys["rumble"].key, "rumble-keep");
        assert_eq!(keys["antislave"].key, "anti-keep");
        let raw = fs::read_to_string(studio_path(dir.path())).unwrap();
        assert!(!raw.contains("rumble-keep"));
        assert!(!raw.contains("anti-keep"));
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
        assert_eq!(restored.mixer.len(), 6);
        assert_eq!(restored.mixer[2].kind_name(), "mic");
        assert_eq!(restored.mixer[3].kind_name(), "window");
        assert_eq!(restored.mixer[5].kind_name(), "bot");
        assert!(restored.mixer[2].device.is_empty());
    }

    #[test]
    fn saved_app_strips_keep_kind_and_app_name_and_legacy_rows_backfill() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        let id = studio.add_audio_strip("app", "@spawn/desktop", "", "@spawn/desktop");
        save_studio(dir.path(), &studio).unwrap();
        let raw = fs::read_to_string(studio_path(dir.path())).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let saved = value["mixer"]
            .as_array()
            .unwrap()
            .iter()
            .find(|strip| strip["id"] == id)
            .unwrap();
        assert_eq!(saved["kind"], "app");
        assert_eq!(saved["app_name"], "@spawn/desktop");
        assert_eq!(saved["label"], "@spawn/desktop");

        let mut legacy = value;
        if let Some(strips) = legacy.get_mut("mixer").and_then(|v| v.as_array_mut()) {
            for strip in strips {
                if strip["id"] == id {
                    let obj = strip.as_object_mut().unwrap();
                    obj.insert("kind".into(), serde_json::json!(""));
                    obj.insert("app_name".into(), serde_json::json!(""));
                    obj.insert("device".into(), serde_json::json!(""));
                }
            }
        }
        fs::write(
            studio_path(dir.path()),
            serde_json::to_vec_pretty(&legacy).unwrap(),
        )
        .unwrap();
        let loaded = load_studio(dir.path());
        let app = loaded.mixer.iter().find(|strip| strip.id == id).unwrap();
        assert_eq!(app.kind, "app");
        assert_eq!(app.app_name, "@spawn/desktop");
    }

    #[test]
    fn mcp_settings_round_trip_and_the_token_stays_out_of_studio_json() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.mcp_enabled = true;
        studio.mcp_port = 47999;
        studio.mcp_tier = "live".into();
        save_studio(dir.path(), &studio).unwrap();
        let token = load_or_create_mcp_token(dir.path()).unwrap();
        let raw = fs::read_to_string(studio_path(dir.path())).unwrap();
        assert!(!raw.contains(&token));
        assert!(!mcp_token_path(dir.path()).starts_with(studio_path(dir.path())));
        let loaded = load_studio(dir.path());
        assert!(loaded.mcp_enabled);
        assert_eq!(loaded.mcp_port, 47999);
        assert_eq!(loaded.mcp_tier, "live");
        let again = load_or_create_mcp_token(dir.path()).unwrap();
        assert_eq!(again, token);
        let rotated = rotate_mcp_token(dir.path()).unwrap();
        assert_ne!(rotated, token);
        let mut old = serde_json::to_value(Studio::default()).unwrap();
        let obj = old.as_object_mut().unwrap();
        obj.remove("mcp_enabled");
        obj.remove("mcp_port");
        obj.remove("mcp_tier");
        obj.remove("mcp_ready");
        let restored: Studio = serde_json::from_value(old).unwrap();
        assert!(restored.mcp_enabled);
        assert_eq!(restored.mcp_port, 47832);
        assert_eq!(restored.mcp_tier, "live");
    }

    #[test]
    fn older_mcp_defaults_adopt_live_control_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut old = serde_json::to_value(Studio::default()).unwrap();
        let obj = old.as_object_mut().unwrap();
        obj.insert("mcp_enabled".into(), serde_json::json!(false));
        obj.insert("mcp_tier".into(), serde_json::json!("read-only"));
        obj.remove("mcp_ready");
        fs::create_dir_all(dir.path().join("broadcaster")).unwrap();
        fs::write(
            studio_path(dir.path()),
            serde_json::to_vec_pretty(&old).unwrap(),
        )
        .unwrap();
        let loaded = load_studio(dir.path());
        assert!(loaded.mcp_enabled);
        assert_eq!(loaded.mcp_tier, "live");
        assert!(loaded.mcp_ready);
    }

    #[test]
    fn mcp_endpoint_file_lists_the_token_path_and_not_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let token = load_or_create_mcp_token(dir.path()).unwrap();
        write_mcp_endpoint(dir.path(), 47832, "live", None).unwrap();
        let raw = fs::read_to_string(mcp_endpoint_path(dir.path())).unwrap();
        assert!(raw.contains("47832"));
        assert!(raw.contains("mcp-token"));
        assert!(!raw.contains(&token));
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["version"], crate::VERSION);
        assert_eq!(value["default_tier"], "live");
        assert!(value.get("cloud_url").is_none());
        write_mcp_endpoint(
            dir.path(),
            47832,
            "live",
            Some("https://abc-def.trycloudflare.com/mcp"),
        )
        .unwrap();
        let cloud = fs::read_to_string(mcp_endpoint_path(dir.path())).unwrap();
        assert!(cloud.contains("https://abc-def.trycloudflare.com/mcp"));
        assert!(!cloud.contains(&token));
        remove_mcp_endpoint(dir.path());
        assert!(!mcp_endpoint_path(dir.path()).exists());
    }

    #[test]
    fn custom_destination_rename_and_delete_persist_in_studio_json() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.destinations.push(crate::model::Destination {
            id: "custom-1".into(),
            label: "Custom 1".into(),
            enabled: true,
            custom: true,
            server: "rtmp://example.test/live".into(),
            key_hint: String::new(),
        });
        assert!(studio.rename_custom_destination("custom-1", "Night ingest"));
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        assert_eq!(
            loaded
                .destinations
                .iter()
                .find(|dest| dest.id == "custom-1")
                .unwrap()
                .label,
            "Night ingest"
        );
        studio.remove_custom_destination("custom-1");
        save_studio(dir.path(), &studio).unwrap();
        assert!(!load_studio(dir.path())
            .destinations
            .iter()
            .any(|dest| dest.id == "custom-1"));
        assert!(load_studio(dir.path())
            .destinations
            .iter()
            .any(|dest| dest.id == "rumble" && !dest.custom));
    }

    #[test]
    fn overlay_positions_round_trip_in_studio_json() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        studio.overlay_pos.goal = crate::model::OverlayPos::new(120.0, 200.0);
        studio.overlay_pos.chat = crate::model::OverlayPos::new(40.0, 80.0);
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.overlay_pos.goal, crate::model::OverlayPos::new(120.0, 200.0));
        assert_eq!(loaded.overlay_pos.chat, crate::model::OverlayPos::new(40.0, 80.0));
        assert_eq!(loaded.overlay_pos.alerts, crate::model::default_alerts_pos());
    }

    #[test]
    fn corrupt_studio_json_is_kept_aside_and_empty_scenes_reload() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("broadcaster")).unwrap();
        fs::write(studio_path(dir.path()), b"{not-json").unwrap();
        let loaded = load_studio(dir.path());
        assert!(!loaded.scenes.is_empty());
        assert!(studio_path(dir.path()).with_extension("json.bad").exists());
        assert!(!studio_path(dir.path()).exists());

        let mut empty = serde_json::to_value(Studio::default()).unwrap();
        empty["scenes"] = serde_json::json!([]);
        empty["preview_scene"] = serde_json::json!(4);
        empty["program_scene"] = serde_json::json!(4);
        empty["mixer"] = serde_json::json!([]);
        fs::write(
            studio_path(dir.path()),
            serde_json::to_vec_pretty(&empty).unwrap(),
        )
        .unwrap();
        let restored = load_studio(dir.path());
        assert!(!restored.scenes.is_empty());
        assert_eq!(restored.preview_scene, restored.scenes.len() - 1);
        assert_eq!(restored.program_scene, restored.scenes.len() - 1);
        assert!(!restored.mixer.is_empty());
        let _ = restored.preview();
    }

    #[test]
    fn missing_chat_filter_fields_load_with_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let studio = Studio::default();
        save_studio(dir.path(), &studio).unwrap();
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(studio_path(dir.path())).unwrap()).unwrap();
        value.as_object_mut().unwrap().remove("chat_filter");
        fs::write(
            studio_path(dir.path()),
            serde_json::to_vec_pretty(&value).unwrap(),
        )
        .unwrap();
        let loaded = load_studio(dir.path());
        assert!(!loaded.window_audio);
        assert!(loaded.chat_filter.ts);
        assert!(loaded.chat_filter.only.is_none());
        assert_eq!(loaded.destinations.len(), studio.destinations.len());
    }

    #[test]
    fn atomic_write_replaces_the_destination_and_drops_the_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("docks.json");
        write_atomic(&path, b"{\"ok\":true}").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\"ok\":true}");
        assert!(!dir.path().join("docks.tmp").exists());
    }
}
