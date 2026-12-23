//! Open http(s) pages with the host browser. AppImage library paths stay in
//! this process so PipeWire capture keeps working, and they are stripped from
//! the browser launch so Brave or another host browser can start.

use std::ffi::{OsStr, OsString};
use std::process::{Command, Stdio};

const STRIP_ENV: &[&str] = &[
    "LD_LIBRARY_PATH",
    "LD_PRELOAD",
    "APPDIR",
    "APPIMAGE",
    "APPIMAGE_UUID",
    "ARGV0",
    "OWD",
    "SPA_PLUGIN_DIR",
    "PIPEWIRE_MODULE_DIR",
    "GIO_LAUNCHED_DESKTOP_FILE",
    "GIO_LAUNCHED_DESKTOP_FILE_PID",
    "OBST_FFMPEG",
    "QT_PLUGIN_PATH",
    "GTK_PATH",
    "GDK_PIXBUF_MODULE_FILE",
    "GDK_PIXBUF_MODULEDIR",
    "GI_TYPELIB_PATH",
    "PERLLIB",
    "PYTHONPATH",
    "PYTHONHOME",
];

/// Add https:// when the user typed a host with no scheme. Leave other schemes alone.
pub fn normalize_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("That dock URL is not valid.".into());
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = url::Url::parse(&candidate).map_err(|_| "That dock URL is not valid.".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Custom docks open http or https URLs.".into());
    }
    if parsed.host_str().unwrap_or("").is_empty() {
        return Err("That dock URL is not valid.".into());
    }
    Ok(parsed.to_string())
}

pub fn host_path(path: &str, appdir: Option<&str>) -> String {
    let mut parts: Vec<&str> = path
        .split(':')
        .filter(|part| {
            if part.is_empty() {
                return false;
            }
            if part.starts_with("/tmp/.mount_") {
                return false;
            }
            if let Some(appdir) = appdir {
                if !appdir.is_empty() && (*part == appdir || part.starts_with(&format!("{appdir}/"))) {
                    return false;
                }
            }
            true
        })
        .collect();
    for fallback in ["/usr/bin", "/bin", "/usr/local/bin"] {
        if !parts.iter().any(|part| *part == fallback) {
            parts.push(fallback);
        }
    }
    parts.join(":")
}

pub fn cleaned_env_keys() -> &'static [&'static str] {
    STRIP_ENV
}

pub fn apply_host_browser_env(command: &mut Command) {
    for key in STRIP_ENV {
        command.env_remove(key);
    }
    let path = std::env::var("PATH").unwrap_or_default();
    let appdir = std::env::var("APPDIR").ok();
    command.env("PATH", host_path(&path, appdir.as_deref()));
}

pub fn open_http_url(raw: &str) -> Result<(), String> {
    let url = normalize_http_url(raw)?;
    #[cfg(target_os = "linux")]
    {
        return spawn_linux(&url);
    }
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("open");
        apply_host_browser_env(&mut command);
        return spawn_url(command, &url);
    }
    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", "", &url]);
        apply_host_browser_env(&mut command);
        return command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("Could not open the dock URL: {err}"));
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = url;
        Err("Could not open the dock URL.".into())
    }
}

#[cfg(target_os = "linux")]
fn spawn_linux(url: &str) -> Result<(), String> {
    let mut last = "Could not open the dock URL.".to_string();
    for bin in linux_openers() {
        let mut command = Command::new(&bin);
        apply_host_browser_env(&mut command);
        match spawn_url(command, url) {
            Ok(()) => return Ok(()),
            Err(err) => last = err,
        }
    }
    Err(last)
}

#[cfg(target_os = "linux")]
fn linux_openers() -> Vec<OsString> {
    let mut bins = Vec::new();
    for path in [
        "/usr/bin/xdg-open",
        "/bin/xdg-open",
        "/usr/bin/gio",
        "/usr/bin/kde-open",
        "/usr/bin/kde-open5",
    ] {
        if std::path::Path::new(path).is_file() {
            bins.push(OsString::from(path));
        }
    }
    if bins.is_empty() {
        bins.push(OsString::from("xdg-open"));
    }
    bins
}

fn spawn_url(mut command: Command, url: &str) -> Result<(), String> {
    if command.get_program() == OsStr::new("/usr/bin/gio")
        || command.get_program() == OsStr::new("gio")
    {
        command.arg("open");
    }
    command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Could not open the dock URL: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_https_scheme_is_added_before_open() {
        assert_eq!(
            normalize_http_url("example.com/chat").unwrap(),
            "https://example.com/chat"
        );
        assert_eq!(
            normalize_http_url("  https://example.test/alerts  ").unwrap(),
            "https://example.test/alerts"
        );
        assert_eq!(
            normalize_http_url("http://127.0.0.1:47832/").unwrap(),
            "http://127.0.0.1:47832/"
        );
        assert!(normalize_http_url("").is_err());
        assert!(normalize_http_url("javascript:alert(1)").is_err());
        assert!(normalize_http_url("file:///tmp/page.html").is_err());
    }

    #[test]
    fn host_path_drops_appimage_mounts_and_keeps_system_bins() {
        let cleaned = host_path(
            "/tmp/.mount_OffBra123/usr/bin:/opt/OffBrand/usr/bin:/usr/bin:/home/matt/bin",
            Some("/opt/OffBrand"),
        );
        assert!(!cleaned.contains("/tmp/.mount_"));
        assert!(!cleaned.contains("/opt/OffBrand"));
        assert!(cleaned.split(':').any(|part| part == "/usr/bin"));
        assert!(cleaned.contains("/home/matt/bin"));
    }

    #[test]
    fn browser_launch_strips_appimage_and_gio_desktop_vars() {
        let keys = cleaned_env_keys();
        for key in [
            "LD_LIBRARY_PATH",
            "APPIMAGE",
            "APPDIR",
            "GIO_LAUNCHED_DESKTOP_FILE",
            "SPA_PLUGIN_DIR",
            "PIPEWIRE_MODULE_DIR",
        ] {
            assert!(keys.contains(&key), "missing {key}");
        }
        let mut command = Command::new("xdg-open");
        apply_host_browser_env(&mut command);
        let removed: Vec<_> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .collect();
        assert!(removed.iter().any(|key| key == "LD_LIBRARY_PATH"));
        assert!(removed.iter().any(|key| key == "APPIMAGE"));
        assert!(removed
            .iter()
            .any(|key| key == "GIO_LAUNCHED_DESKTOP_FILE"));
    }
}
