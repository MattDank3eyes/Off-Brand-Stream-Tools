use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Keybind {
    pub action: String,
    pub key: String,
}

pub const ACTIONS: &[(&str, &str)] = &[
    ("bot_wake", "Bot Wake-Up"),
    ("bot_mute", "Mute bot"),
    ("start_stream", "Start streaming"),
    ("stop_stream", "Stop streaming"),
    ("mute_mic", "Mute mic"),
    ("mute_desktop", "Mute desktop"),
    ("prev_scene", "Previous scene"),
    ("next_scene", "Next scene"),
    ("save_clip", "Save clip"),
    ("toggle_record", "Start or stop recording"),
];

pub fn default_keybinds() -> Vec<Keybind> {
    vec![
        bind("bot_wake", "Numpad1"),
        bind("bot_mute", "Numpad2"),
        bind("start_stream", "Numpad3"),
        bind("stop_stream", "Numpad4"),
        bind("mute_mic", "Numpad5"),
        bind("mute_desktop", "Numpad6"),
        bind("prev_scene", "Numpad7"),
        bind("next_scene", "Numpad8"),
        bind("save_clip", "F8"),
    ]
}

pub fn action_label(action: &str) -> &str {
    ACTIONS
        .iter()
        .find(|(id, _)| *id == action)
        .map(|(_, label)| *label)
        .unwrap_or(action)
}

pub fn key_label(key: &str) -> String {
    match normalize_key(key).as_str() {
        "Numpad1" => "Numpad 1".into(),
        "Numpad2" => "Numpad 2".into(),
        "Numpad3" => "Numpad 3".into(),
        "Numpad4" => "Numpad 4".into(),
        "Numpad5" => "Numpad 5".into(),
        "Numpad6" => "Numpad 6".into(),
        "Numpad7" => "Numpad 7".into(),
        "Numpad8" => "Numpad 8".into(),
        "Numpad9" => "Numpad 9".into(),
        "Numpad0" => "Numpad 0".into(),
        other => other.to_string(),
    }
}

pub fn normalize_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase().replace([' ', '_', '-'], "");
    match lower.as_str() {
        "numpad1" | "num1" | "1" => "Numpad1".into(),
        "numpad2" | "num2" | "2" => "Numpad2".into(),
        "numpad3" | "num3" | "3" => "Numpad3".into(),
        "numpad4" | "num4" | "4" => "Numpad4".into(),
        "numpad5" | "num5" | "5" => "Numpad5".into(),
        "numpad6" | "num6" | "6" => "Numpad6".into(),
        "numpad7" | "num7" | "7" => "Numpad7".into(),
        "numpad8" | "num8" | "8" => "Numpad8".into(),
        "numpad9" | "num9" | "9" => "Numpad9".into(),
        "numpad0" | "num0" | "0" => "Numpad0".into(),
        "f8" => "F8".into(),
        "f9" => "F9".into(),
        "f10" => "F10".into(),
        "f11" => "F11".into(),
        "f12" => "F12".into(),
        _ => trimmed.to_string(),
    }
}

pub fn keys_match(bound: &str, pressed: &str) -> bool {
    let left = normalize_key(bound);
    let right = normalize_key(pressed);
    !left.is_empty() && left.eq_ignore_ascii_case(&right)
}

pub fn ensure_defaults(binds: &mut Vec<Keybind>) {
    migrate_scene_binds(binds);
    if binds.is_empty() {
        *binds = default_keybinds();
        return;
    }
    for (action, _) in ACTIONS {
        if !binds.iter().any(|row| row.action == *action) {
            if let Some(default) = default_keybinds()
                .into_iter()
                .find(|row| row.action == *action)
            {
                binds.push(default);
            }
        }
    }
    for row in binds.iter_mut() {
        row.key = normalize_key(&row.key);
    }
}

fn migrate_scene_binds(binds: &mut Vec<Keybind>) {
    let scene_1 = take_action_key(binds, "scene_1");
    let scene_2 = take_action_key(binds, "scene_2");
    if !binds.iter().any(|row| row.action == "prev_scene") {
        if let Some(key) = scene_1 {
            binds.push(bind("prev_scene", &normalize_key(&key)));
        }
    }
    if let Some(row) = binds.iter_mut().find(|row| row.action == "next_scene") {
        let current = normalize_key(&row.key);
        if current == "Numpad9" {
            if let Some(key) = scene_2.as_deref() {
                let migrated = normalize_key(key);
                if !migrated.is_empty() {
                    row.key = migrated;
                }
            } else {
                row.key = "Numpad8".into();
            }
        }
    } else if let Some(key) = scene_2 {
        binds.push(bind("next_scene", &normalize_key(&key)));
    }
}

fn take_action_key(binds: &mut Vec<Keybind>, action: &str) -> Option<String> {
    let index = binds.iter().position(|row| row.action == action)?;
    Some(binds.remove(index).key)
}

pub fn set_key(binds: &mut Vec<Keybind>, action: &str, key: &str) {
    ensure_defaults(binds);
    let key = normalize_key(key);
    if let Some(row) = binds.iter_mut().find(|row| row.action == action) {
        row.key = key;
    } else {
        binds.push(Keybind {
            action: action.into(),
            key,
        });
    }
}

pub fn key_for<'a>(binds: &'a [Keybind], action: &str) -> Option<&'a str> {
    binds
        .iter()
        .find(|row| row.action == action)
        .map(|row| row.key.as_str())
}

fn bind(action: &str, key: &str) -> Keybind {
    Keybind {
        action: action.into(),
        key: key.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numpad_defaults_cover_bot_stream_mute_and_scenes() {
        let binds = default_keybinds();
        assert_eq!(key_for(&binds, "bot_wake"), Some("Numpad1"));
        assert_eq!(key_for(&binds, "bot_mute"), Some("Numpad2"));
        assert_eq!(key_for(&binds, "start_stream"), Some("Numpad3"));
        assert_eq!(key_for(&binds, "stop_stream"), Some("Numpad4"));
        assert_eq!(key_for(&binds, "mute_mic"), Some("Numpad5"));
        assert_eq!(key_for(&binds, "mute_desktop"), Some("Numpad6"));
        assert_eq!(key_for(&binds, "prev_scene"), Some("Numpad7"));
        assert_eq!(key_for(&binds, "next_scene"), Some("Numpad8"));
        assert_eq!(key_for(&binds, "scene_1"), None);
        assert_eq!(key_for(&binds, "scene_2"), None);
        assert!(keys_match("Numpad1", "1"));
        assert!(keys_match("Numpad1", "Num1"));
    }

    #[test]
    fn saved_scene_binds_migrate_to_previous_and_next() {
        let mut binds = vec![
            bind("bot_wake", "Numpad1"),
            bind("scene_1", "Numpad7"),
            bind("scene_2", "Numpad8"),
            bind("next_scene", "Numpad9"),
            bind("save_clip", "F8"),
        ];
        ensure_defaults(&mut binds);
        assert_eq!(key_for(&binds, "prev_scene"), Some("Numpad7"));
        assert_eq!(key_for(&binds, "next_scene"), Some("Numpad8"));
        assert_eq!(key_for(&binds, "scene_1"), None);
        assert_eq!(key_for(&binds, "scene_2"), None);
        assert_eq!(key_for(&binds, "bot_wake"), Some("Numpad1"));
        let mut custom = vec![
            bind("scene_1", "F9"),
            bind("scene_2", "F10"),
            bind("next_scene", "F11"),
        ];
        ensure_defaults(&mut custom);
        assert_eq!(key_for(&custom, "prev_scene"), Some("F9"));
        assert_eq!(key_for(&custom, "next_scene"), Some("F11"));
        let mut empty = Vec::new();
        ensure_defaults(&mut empty);
        assert_eq!(key_for(&empty, "prev_scene"), Some("Numpad7"));
        assert_eq!(key_for(&empty, "next_scene"), Some("Numpad8"));
    }

    #[test]
    fn custom_rebinding_replaces_one_action() {
        let mut binds = default_keybinds();
        set_key(&mut binds, "bot_wake", "F9");
        assert_eq!(key_for(&binds, "bot_wake"), Some("F9"));
        assert_eq!(key_for(&binds, "bot_mute"), Some("Numpad2"));
    }
}
