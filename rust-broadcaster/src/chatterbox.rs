use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::custom_docks::CustomDock;

pub const FEED_CAP: usize = 400;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatterboxSource {
    pub id: String,
    pub label: String,
    pub url: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatterboxConfig {
    #[serde(default)]
    pub sources: Vec<ChatterboxSource>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatterboxLine {
    pub source_id: String,
    pub platform: String,
    pub label: String,
    pub author: String,
    pub badge: String,
    pub color: String,
    pub text: String,
    pub ts_ms: i64,
    pub key: String,
}

#[derive(Clone, Debug, Deserialize)]
struct CapturePayload {
    #[serde(default)]
    author: String,
    #[serde(default)]
    badge: String,
    #[serde(default)]
    color: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    key: String,
    #[serde(default)]
    ts: i64,
}

pub fn chatterbox_path(root: &Path) -> PathBuf {
    root.join("broadcaster").join("chatterbox.json")
}

pub fn validate_chat_url(raw: &str) -> Result<String, String> {
    crate::open_url::normalize_http_url(raw).map_err(|_| "That chat URL is not valid.".to_string())
}

pub fn platform_for_url(url: &str) -> String {
    let host = url::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_ascii_lowercase()))
        .unwrap_or_default();
    if host.contains("kick.com") {
        "Kick".into()
    } else if host.contains("rumble.com") {
        "Rumble".into()
    } else if host.contains("youtube.com") || host.contains("youtu.be") {
        "YouTube".into()
    } else if host.contains("twitch.tv") {
        "Twitch".into()
    } else if host == "x.com" || host.ends_with(".x.com") || host.contains("twitter.com") {
        "X".into()
    } else if host.contains("antislave") {
        "AntiSlave".into()
    } else if host.is_empty() {
        "Chat".into()
    } else {
        host
    }
}

pub fn default_label(url: &str) -> String {
    platform_for_url(url)
}

pub fn add_source(
    sources: &mut Vec<ChatterboxSource>,
    label: &str,
    url: &str,
) -> Result<String, String> {
    let url = validate_chat_url(url)?;
    let label = {
        let trimmed = label.trim();
        if trimmed.is_empty() {
            default_label(&url)
        } else {
            trimmed.to_string()
        }
    };
    let id = format!("chat-{}", next_id());
    sources.push(ChatterboxSource {
        id: id.clone(),
        label,
        url,
        enabled: true,
    });
    Ok(id)
}

pub fn label_source(sources: &mut [ChatterboxSource], id: &str, label: &str) -> bool {
    let label = label.trim();
    if label.is_empty() {
        return false;
    }
    let Some(source) = sources.iter_mut().find(|source| source.id == id) else {
        return false;
    };
    source.label = label.to_string();
    true
}

pub fn set_source_url(sources: &mut [ChatterboxSource], id: &str, url: &str) -> Result<(), String> {
    let url = validate_chat_url(url)?;
    let Some(source) = sources.iter_mut().find(|source| source.id == id) else {
        return Err("That chat source is gone.".into());
    };
    source.url = url;
    Ok(())
}

pub fn toggle_source(sources: &mut [ChatterboxSource], id: &str) -> bool {
    let Some(source) = sources.iter_mut().find(|source| source.id == id) else {
        return false;
    };
    source.enabled = !source.enabled;
    true
}

pub fn reorder_source(sources: &mut Vec<ChatterboxSource>, id: &str, delta: isize) -> bool {
    let Some(index) = sources.iter().position(|source| source.id == id) else {
        return false;
    };
    let next = index as isize + delta;
    if next < 0 || next >= sources.len() as isize {
        return false;
    }
    sources.swap(index, next as usize);
    true
}

pub fn remove_source(sources: &mut Vec<ChatterboxSource>, id: &str) -> bool {
    let before = sources.len();
    sources.retain(|source| source.id != id);
    sources.len() != before
}

pub fn load_config(root: &Path) -> ChatterboxConfig {
    let path = chatterbox_path(root);
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save_config(root: &Path, config: &ChatterboxConfig) -> anyhow::Result<()> {
    let path = chatterbox_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(config)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

pub fn enabled_docks(sources: &[ChatterboxSource]) -> Vec<CustomDock> {
    sources
        .iter()
        .filter(|source| source.enabled)
        .map(|source| CustomDock {
            id: source.id.clone(),
            name: source.label.clone(),
            url: source.url.clone(),
        })
        .collect()
}

pub fn parse_capture(
    source: &ChatterboxSource,
    payload: &str,
    fallback_ts: i64,
) -> Option<ChatterboxLine> {
    let parsed: CapturePayload = serde_json::from_str(payload).ok()?;
    let text = parsed.text.trim().to_string();
    if text.is_empty() {
        return None;
    }
    let author = parsed.author.trim().to_string();
    let ts_ms = if parsed.ts > 0 { parsed.ts } else { fallback_ts };
    let key = if parsed.key.trim().is_empty() {
        format!("{author}|{text}|{ts_ms}")
    } else {
        parsed.key.trim().to_string()
    };
    Some(ChatterboxLine {
        source_id: source.id.clone(),
        platform: platform_for_url(&source.url),
        label: source.label.clone(),
        author,
        badge: parsed.badge.trim().to_string(),
        color: parsed.color.trim().to_string(),
        text,
        ts_ms,
        key,
    })
}

pub fn merge_feed(existing: &[ChatterboxLine], incoming: Vec<ChatterboxLine>) -> Vec<ChatterboxLine> {
    let mut lines = existing.to_vec();
    lines.extend(incoming);
    lines.sort_by(|a, b| {
        a.ts_ms
            .cmp(&b.ts_ms)
            .then_with(|| a.source_id.cmp(&b.source_id))
            .then_with(|| a.key.cmp(&b.key))
    });
    let mut seen = std::collections::HashSet::new();
    lines.retain(|line| seen.insert((line.source_id.clone(), line.key.clone())));
    if lines.len() > FEED_CAP {
        let extra = lines.len() - FEED_CAP;
        lines.drain(0..extra);
    }
    lines
}

pub fn format_local_ts(ts_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|utc| {
            utc.with_timezone(&chrono::Local)
                .format("%H:%M:%S")
                .to_string()
        })
        .unwrap_or_else(|| "--:--:--".into())
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn observer_script() -> &'static str {
    r##"(function(){
if(window.__obstChatterbox)return;
window.__obstChatterbox=true;
var seen=Object.create(null);
function txt(el){return el?String(el.innerText||el.textContent||"").replace(/\s+/g," ").trim():"";}
function col(el){try{return el?String(getComputedStyle(el).color||""):"";}catch(e){return "";}}
function badge(root){
  if(!root)return "";
  var node=root.querySelector("[class*='badge'],[data-badge],img[alt],svg[aria-label]");
  if(!node)return "";
  return node.getAttribute("alt")||node.getAttribute("aria-label")||node.getAttribute("data-badge")||txt(node);
}
function emit(author,text,badgeText,color,key){
  text=String(text||"").replace(/\s+/g," ").trim();
  if(!text)return;
  author=String(author||"").trim();
  var id=key|| (author+"|"+text);
  if(seen[id])return;
  seen[id]=1;
  var keys=Object.keys(seen);
  if(keys.length>500){delete seen[keys[0]];}
  var payload=JSON.stringify({author:author,badge:String(badgeText||""),color:String(color||""),text:text,key:id,ts:Date.now()});
  try{if(window.ipc&&window.ipc.postMessage)window.ipc.postMessage(payload);}catch(e){}
}
function scanTwitch(){
  document.querySelectorAll(".chat-line,[data-test-selector='chat-line-message']").forEach(function(row){
    var authorEl=row.querySelector("[data-a-user],.chat-author__display-name,[data-a-target='chat-message-username']");
    var textEl=row.querySelector("[data-a-target='chat-line-message-body'],.text-fragment,span[data-text]");
    emit(txt(authorEl)||row.getAttribute("data-a-user")||"",txt(textEl)||txt(row),badge(row),col(authorEl),row.getAttribute("data-id")||row.id);
  });
}
function scanYouTube(){
  document.querySelectorAll("yt-live-chat-text-message-renderer,yt-live-chat-paid-message-renderer").forEach(function(row){
    var authorEl=row.querySelector("#author-name,.author-name");
    var textEl=row.querySelector("#message,.message");
    emit(txt(authorEl),txt(textEl),badge(row),col(authorEl),row.id||row.getAttribute("id"));
  });
}
function scanKick(){
  document.querySelectorAll(".chat-entry,[data-chat-entry],.chat-message").forEach(function(row){
    var authorEl=row.querySelector(".chat-entry-username,.username,[data-username]");
    var textEl=row.querySelector(".chat-entry-content,.message,[data-content]");
    emit(txt(authorEl),txt(textEl)||txt(row),badge(row),col(authorEl),row.getAttribute("data-id")||row.id);
  });
}
function scanGeneric(){
  document.querySelectorAll("[data-author],[data-user],[data-username],.message,.chat-message,li,article").forEach(function(row){
    var author=row.getAttribute("data-author")||row.getAttribute("data-user")||row.getAttribute("data-username")||txt(row.querySelector("[class*='author'],[class*='user'],[class*='name'],strong,b"));
    var text=txt(row.querySelector("[class*='text'],[class*='body'],[class*='content'],[class*='message']"))||txt(row);
    if(author&&text&&text.indexOf(author)===0)text=text.slice(author.length).trim();
    if(!text||text.length>500)return;
    emit(author,text,badge(row),col(row.querySelector("[class*='author'],[class*='user'],strong,b")||row),row.id);
  });
}
function scan(){
  var host=String(location.hostname||"");
  if(host.indexOf("twitch.tv")>=0)scanTwitch();
  else if(host.indexOf("youtube.com")>=0||host.indexOf("youtu.be")>=0)scanYouTube();
  else if(host.indexOf("kick.com")>=0)scanKick();
  else scanGeneric();
}
var obs=new MutationObserver(function(){scan();});
obs.observe(document.documentElement||document,{childList:true,subtree:true,characterData:true});
scan();
})();"##
}

pub fn launch_standalone() -> Result<(), String> {
    let bin = standalone_bin();
    std::process::Command::new(&bin)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Could not launch Chatterbox: {err}"))
}

pub fn standalone_bin() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let name = if cfg!(windows) {
                "chatterbox.exe"
            } else {
                "chatterbox"
            };
            let candidate = dir.join(name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from(if cfg!(windows) {
        "chatterbox.exe"
    } else {
        "chatterbox"
    })
}

fn next_id() -> String {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{n:x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(source: &str, key: &str, ts: i64, text: &str) -> ChatterboxLine {
        ChatterboxLine {
            source_id: source.into(),
            platform: "Kick".into(),
            label: "Kick".into(),
            author: "ada".into(),
            badge: "mod".into(),
            color: "rgb(1, 2, 3)".into(),
            text: text.into(),
            ts_ms: ts,
            key: key.into(),
        }
    }

    #[test]
    fn chronological_merge_orders_by_timestamp() {
        let merged = merge_feed(
            &[line("a", "2", 200, "later")],
            vec![line("b", "1", 100, "earlier"), line("a", "3", 300, "last")],
        );
        let stamps: Vec<i64> = merged.iter().map(|row| row.ts_ms).collect();
        assert_eq!(stamps, vec![100, 200, 300]);
        assert_eq!(merged[0].text, "earlier");
        assert_eq!(merged[2].text, "last");
    }

    #[test]
    fn merge_dedups_the_same_source_key() {
        let merged = merge_feed(
            &[line("kick", "msg-1", 50, "hello")],
            vec![
                line("kick", "msg-1", 50, "hello"),
                line("twitch", "msg-1", 60, "hello"),
            ],
        );
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].source_id, "kick");
        assert_eq!(merged[1].source_id, "twitch");
    }

    #[test]
    fn chat_urls_require_http_and_a_host() {
        assert_eq!(
            validate_chat_url("kick.com/popout/demo/chat").unwrap(),
            "https://kick.com/popout/demo/chat"
        );
        assert!(validate_chat_url("https://rumble.com/chat/popup/1").is_ok());
        assert!(validate_chat_url("https://www.youtube.com/live_chat?is_popout=1&v=abc").is_ok());
        assert!(validate_chat_url("https://www.twitch.tv/popout/demo/chat").is_ok());
        assert!(validate_chat_url("https://x.com/i/broadcasts/1").is_ok());
        assert!(validate_chat_url("https://antislave.example/chat").is_ok());
        assert!(validate_chat_url("").is_err());
        assert!(validate_chat_url("javascript:alert(1)").is_err());
        assert!(validate_chat_url("file:///tmp/chat.html").is_err());
    }

    #[test]
    fn sources_persist_without_captured_messages() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = ChatterboxConfig::default();
        let kick = add_source(
            &mut config.sources,
            "Kick chat",
            "https://kick.com/popout/demo/chat",
        )
        .unwrap();
        add_source(
            &mut config.sources,
            "",
            "https://www.twitch.tv/popout/demo/chat",
        )
        .unwrap();
        assert!(label_source(&mut config.sources, &kick, "Main Kick"));
        assert!(toggle_source(&mut config.sources, &kick));
        assert!(reorder_source(&mut config.sources, &kick, 1));
        save_config(dir.path(), &config).unwrap();
        let raw = fs::read_to_string(chatterbox_path(dir.path())).unwrap();
        assert!(raw.contains("Main Kick"));
        assert!(raw.contains("https://kick.com/popout/demo/chat"));
        assert!(!raw.contains("hello chat"));
        assert!(!raw.contains("\"author\""));
        let loaded = load_config(dir.path());
        assert_eq!(loaded.sources.len(), 2);
        assert_eq!(loaded.sources[1].label, "Main Kick");
        assert!(!loaded.sources[1].enabled);
        assert_eq!(loaded.sources[0].label, "Twitch");
        assert!(remove_source(&mut config.sources, &kick));
        save_config(dir.path(), &config).unwrap();
        assert_eq!(load_config(dir.path()).sources.len(), 1);
    }

    #[test]
    fn capture_payload_keeps_badge_and_local_fields() {
        let source = ChatterboxSource {
            id: "chat-1".into(),
            label: "Kick".into(),
            url: "https://kick.com/popout/demo/chat".into(),
            enabled: true,
        };
        let line = parse_capture(
            &source,
            r##"{"author":"ada","badge":"mod","color":"#3CC8D2","text":"hello","key":"k1","ts":1700000000000}"##,
            1,
        )
        .unwrap();
        assert_eq!(line.platform, "Kick");
        assert_eq!(line.author, "ada");
        assert_eq!(line.badge, "mod");
        assert_eq!(line.text, "hello");
        assert_eq!(line.ts_ms, 1700000000000);
        assert!(parse_capture(&source, r#"{"text":""}"#, 1).is_none());
    }
}
