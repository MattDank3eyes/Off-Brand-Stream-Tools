use std::fs;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::custom_docks::CustomDock;

pub const FEED_CAP: usize = 400;

static STANDALONE: Mutex<Vec<Child>> = Mutex::new(Vec::new());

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
    #[serde(default)]
    pub chat_filter: crate::chat_filter::ChatFilterState,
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
    #[serde(default)]
    classes: String,
    #[serde(default)]
    kid: String,
    #[serde(default)]
    platform: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    marks: String,
    #[serde(default)]
    status: String,
}

pub fn capture_status(payload: &str) -> Option<String> {
    let parsed: CapturePayload = serde_json::from_str(payload).ok()?;
    let status = parsed.status.trim();
    if status.is_empty() {
        None
    } else {
        Some(status.to_string())
    }
}

pub fn antislave_gate_status(html: &str) -> Option<&'static str> {
    let lower = html.to_ascii_lowercase();
    if lower.contains("w-chatgate") {
        Some("Sign in to AntiSlave to read chat")
    } else {
        None
    }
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
    let platform = platform_for_url(&source.url);
    if platform == "AntiSlave" && antislave_relayed(&parsed) {
        return None;
    }
    if platform == "Rumble" && rumble_relayed(&parsed) {
        return None;
    }
    let text = parsed.text.trim().to_string();
    if text.is_empty() {
        return None;
    }
    let author = parsed.author.trim().to_string();
    let ts_ms = if parsed.ts > 0 { parsed.ts } else { fallback_ts };
    let key = if parsed.key.trim().is_empty() {
        if ts_ms > 0 {
            format!("{author}|{text}|{ts_ms}")
        } else {
            format!("{author}|{text}|{}", fallback_ts)
        }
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
    lines.sort_by(|a, b| a.ts_ms.cmp(&b.ts_ms));
    let mut seen = std::collections::HashSet::new();
    lines.retain(|line| seen.insert((line.source_id.clone(), line.key.clone())));
    let mut kept = Vec::with_capacity(lines.len());
    for line in lines {
        let duplicate = kept.iter().any(|prev: &ChatterboxLine| {
            prev.source_id != line.source_id
                && normalized_author(&prev.author) == normalized_author(&line.author)
                && normalized_text(&prev.text) == normalized_text(&line.text)
                && (line.ts_ms - prev.ts_ms).abs() <= 2000
        });
        if !duplicate {
            kept.push(line);
        }
    }
    if kept.len() > FEED_CAP {
        let extra = kept.len() - FEED_CAP;
        kept.drain(0..extra);
    }
    kept
}

pub fn normalized_author(value: &str) -> String {
    let mut author = value.trim().to_string();
    loop {
        let before = author.clone();
        author = author.trim().trim_start_matches('@').trim().to_string();
        author = strip_author_affix(&author);
        if author == before {
            break;
        }
    }
    author.to_ascii_lowercase()
}

fn strip_author_affix(value: &str) -> String {
    let trimmed = value.trim();
    if let Some(rest) = strip_wrapped_affix(trimmed, '[', ']') {
        return rest;
    }
    if let Some(rest) = strip_wrapped_affix(trimmed, '(', ')') {
        return rest;
    }
    strip_platform_colon(trimmed)
}

fn strip_wrapped_affix(value: &str, open: char, close: char) -> Option<String> {
    if let Some(inner) = value.strip_prefix(open) {
        if let Some(end) = inner.find(close) {
            return Some(inner[end + close.len_utf8()..].trim().to_string());
        }
    }
    if let Some(inner) = value.strip_suffix(close) {
        if let Some(start) = inner.rfind(open) {
            return Some(inner[..start].trim().to_string());
        }
    }
    None
}

fn strip_platform_colon(value: &str) -> String {
    const PREFIXES: [&str; 8] = [
        "antislave:",
        "facebook:",
        "youtube:",
        "twitter:",
        "rumble:",
        "twitch:",
        "kick:",
        "x:",
    ];
    let lower = value.to_ascii_lowercase();
    for prefix in PREFIXES {
        if lower.starts_with(prefix) {
            return value[prefix.len()..].trim().to_string();
        }
    }
    value.to_string()
}

pub fn normalized_text(value: &str) -> String {
    let stripped: String = value
        .chars()
        .filter(|ch| {
            !matches!(
                ch,
                '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' | '\u{2060}' | '\u{180E}'
            )
        })
        .collect();
    stripped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

fn rumble_relayed(parsed: &CapturePayload) -> bool {
    let blob = format!(
        "{} {} {} {} {} {}",
        parsed.classes, parsed.platform, parsed.source, parsed.provider, parsed.marks, parsed.badge
    )
    .to_ascii_lowercase();
    const MARKS: [&str; 8] = [
        "kick", "twitch", "youtube", "twitter", "x.com", "facebook", "relay", "restream",
    ];
    MARKS.iter().any(|mark| blob.contains(mark))
}

fn antislave_relayed(parsed: &CapturePayload) -> bool {
    if !parsed.kid.trim().is_empty() {
        return true;
    }
    let blob = format!(
        "{} {} {} {} {} {} {}",
        parsed.classes,
        parsed.platform,
        parsed.source,
        parsed.provider,
        parsed.marks,
        parsed.badge,
        parsed.key
    )
    .to_ascii_lowercase();
    const MARKS: [&str; 13] = [
        "from-kick",
        "from-twitch",
        "from-x",
        "from-youtube",
        "from-rumble",
        "twitter",
        "x.com",
        "x-logo",
        "kick",
        "twitch",
        "youtube",
        "rumble",
        "tiktok",
    ];
    MARKS.iter().any(|mark| blob.contains(mark))
}

pub fn chat_line_from_popout(line: &ChatterboxLine) -> crate::model::ChatLine {
    crate::model::ChatLine {
        platform: {
            let id = crate::chat::platform_id(&line.platform);
            if crate::chat_filter::ORDER.contains(&id.as_str()) {
                line.platform.clone()
            } else if !line.label.trim().is_empty() {
                line.label.clone()
            } else {
                line.platform.clone()
            }
        },
        user: line.author.clone(),
        text: line.text.clone(),
        id: format!("popout-{}-{}", line.source_id, line.key),
        color: line.color.clone(),
        badges: if line.badge.is_empty() {
            Vec::new()
        } else {
            vec![line.badge.clone()]
        },
        ts_ms: line.ts_ms,
    }
}

pub fn merge_into_chat(
    api: &[crate::model::ChatLine],
    feed: &[ChatterboxLine],
) -> Vec<crate::model::ChatLine> {
    let mut lines = api.to_vec();
    for pop in feed {
        let candidate = chat_line_from_popout(pop);
        let duplicate = lines.iter().any(|prev| chat_duplicate(prev, &candidate));
        if !duplicate {
            lines.push(candidate);
        }
    }
    lines.sort_by(|a, b| a.ts_ms.cmp(&b.ts_ms));
    lines
}

fn chat_duplicate(prev: &crate::model::ChatLine, line: &crate::model::ChatLine) -> bool {
    if !prev.id.is_empty() && prev.id == line.id {
        return true;
    }
    normalized_author(&prev.user) == normalized_author(&line.user)
        && normalized_text(&prev.text) == normalized_text(&line.text)
        && prev.ts_ms > 0
        && line.ts_ms > 0
        && (line.ts_ms - prev.ts_ms).abs() <= 2000
}

pub fn format_local_hm(ts_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|utc| {
            utc.with_timezone(&chrono::Local)
                .format("%H:%M")
                .to_string()
        })
        .unwrap_or_else(|| "--:--".into())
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
function skipAnti(el){
  if(!el||el.nodeType!==1)return false;
  if(el.tagName==="BUTTON")return true;
  return el.classList.contains("msg-acts")||el.classList.contains("msg-ts")||el.classList.contains("msg-voice");
}
function antiParts(node,out){
  if(!node)return;
  if(node.nodeType===3){out.push(node.textContent||"");return;}
  if(node.nodeType!==1||skipAnti(node))return;
  if(node.tagName==="IMG"&&node.classList.contains("cht-emote")){
    var alt=node.getAttribute("alt");
    if(alt)out.push(alt);
    return;
  }
  for(var i=0;i<node.childNodes.length;i++)antiParts(node.childNodes[i],out);
}
function antiText(row){
  var sep=row.querySelector("span.u-sep");
  if(!sep)return "";
  var out=[];
  var node=sep.nextSibling;
  while(node){antiParts(node,out);node=node.nextSibling;}
  return out.join(" ").replace(/\s+/g," ").trim();
}
function antiMarks(row){
  var bits=[];
  row.querySelectorAll("img,svg").forEach(function(node){
    bits.push(node.getAttribute("alt")||"");
    bits.push(node.getAttribute("title")||"");
    bits.push(node.getAttribute("aria-label")||"");
    bits.push(node.getAttribute("src")||"");
  });
  return bits.join(" ");
}
function antiRelayed(row){
  return row.classList.contains("from-kick")||row.classList.contains("from-twitch")||row.classList.contains("from-x")||row.classList.contains("from-youtube")||row.classList.contains("from-rumble")||row.classList.contains("sys")||row.hasAttribute("data-kid");
}
function emitStatus(text){
  var payload=JSON.stringify({status:String(text||""),key:"status",ts:Date.now()});
  try{if(window.ipc&&window.ipc.postMessage)window.ipc.postMessage(payload);}catch(e){}
}
function antiGate(){
  return !!document.querySelector(".w-chatgate");
}
function scanAntiOverlay(){
  document.querySelectorAll("ol.cov-list li,ol.cov-list .cov-row,ol.cov-list > *").forEach(function(row){
    var authorEl=row.querySelector(".u,.author,.name,strong,b");
    var text=txt(row);
    var author=txt(authorEl);
    if(author&&text.indexOf(author)===0)text=text.slice(author.length).replace(/^[:\\s]+/,"").trim();
    if(!text)return;
    emit(author,text,badge(row),col(authorEl||row),row.getAttribute("data-id")||row.id||(author+"|"+text));
  });
}
function scanAntiSlave(){
  if(antiGate()){emitStatus("Sign in to AntiSlave to read chat");return;}
  scanAntiOverlay();
  document.querySelectorAll("div.msg.from-antislave:not(.sys)").forEach(function(row){
    if(antiRelayed(row))return;
    var authorEl=row.querySelector("span.u");
    var text=antiText(row);
    if(!text)return;
    var id=row.getAttribute("data-id")||row.id||(txt(authorEl)+"|"+text);
    if(seen[id])return;
    seen[id]=1;
    var payload=JSON.stringify({
      author:txt(authorEl),
      badge:badge(row),
      color:col(authorEl),
      text:text,
      key:id,
      ts:Date.now(),
      classes:String(row.className||""),
      kid:row.getAttribute("data-kid")||"",
      platform:row.getAttribute("data-platform")||"",
      source:row.getAttribute("data-source")||"",
      provider:row.getAttribute("data-provider")||"",
      marks:antiMarks(row)
    });
    try{if(window.ipc&&window.ipc.postMessage)window.ipc.postMessage(payload);}catch(e){}
  });
}
function rumbleBlob(row){
  var bits=[String(row.className||""),row.getAttribute("data-platform")||"",row.getAttribute("alt")||"",row.getAttribute("title")||"",row.getAttribute("aria-label")||""];
  row.querySelectorAll("[alt],[title],[aria-label],[data-platform],[class]").forEach(function(node){
    bits.push(node.getAttribute("alt")||"");
    bits.push(node.getAttribute("title")||"");
    bits.push(node.getAttribute("aria-label")||"");
    bits.push(node.getAttribute("data-platform")||"");
    bits.push(String(node.className||""));
  });
  return bits.join(" ").toLowerCase();
}
function rumbleRelayed(row){
  var blob=rumbleBlob(row);
  return blob.indexOf("kick")>=0||blob.indexOf("twitch")>=0||blob.indexOf("youtube")>=0||blob.indexOf("twitter")>=0||blob.indexOf("x.com")>=0||blob.indexOf("facebook")>=0||blob.indexOf("relay")>=0||blob.indexOf("restream")>=0;
}
function scanRumble(){
  var rows=document.querySelectorAll(".chat-history--row,.chat--message,.chat-message,[data-message-id]");
  if(!rows.length)rows=document.querySelectorAll("[data-author],[data-user],[data-username],.message,li,article");
  rows.forEach(function(row){
    if(rumbleRelayed(row))return;
    var authorEl=row.querySelector(".chat-history--username,.username,[data-username],[data-author],[class*='user'],[class*='author'],strong,b");
    var textEl=row.querySelector(".chat-history--message,.chat--message-text,.message,[class*='text'],[class*='body'],[class*='content']");
    var author=txt(authorEl)||row.getAttribute("data-author")||row.getAttribute("data-user")||row.getAttribute("data-username")||"";
    var text=txt(textEl)||txt(row);
    if(author&&text.indexOf(author)===0)text=text.slice(author.length).trim();
    if(!text)return;
    var id=row.getAttribute("data-message-id")||row.getAttribute("data-id")||row.id||(author+"|"+text);
    if(seen[id])return;
    seen[id]=1;
    var payload=JSON.stringify({
      author:author,
      badge:badge(row),
      color:col(authorEl||row),
      text:text,
      key:id,
      ts:Date.now(),
      classes:String(row.className||""),
      kid:"",
      platform:row.getAttribute("data-platform")||"",
      source:row.getAttribute("data-source")||"",
      provider:row.getAttribute("data-provider")||"",
      marks:rumbleBlob(row)
    });
    try{if(window.ipc&&window.ipc.postMessage)window.ipc.postMessage(payload);}catch(e){}
  });
}
function scanGeneric(){
  var sel="[data-author],[data-user],[data-username],.message,.chat-message,li,article";
  document.querySelectorAll(sel).forEach(function(row){
    var parent=row.parentElement;
    if(parent&&parent.closest(sel))return;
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
  else if(host.indexOf("rumble.com")>=0)scanRumble();
  else if(host.indexOf("antislave")>=0)scanAntiSlave();
  else scanGeneric();
}
var obs=new MutationObserver(function(){scan();});
obs.observe(document.documentElement||document,{childList:true,subtree:true,characterData:true});
scan();
})();"##
}

pub fn reap_standalone() {
    if let Ok(mut kids) = STANDALONE.lock() {
        kids.retain_mut(|child| !matches!(child.try_wait(), Ok(Some(_))));
    }
}

pub fn launch_standalone() -> Result<(), String> {
    reap_standalone();
    let bin = standalone_bin();
    let child = std::process::Command::new(&bin)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|err| format!("Could not launch Chatterbox: {err}"))?;
    if let Ok(mut kids) = STANDALONE.lock() {
        kids.push(child);
    }
    Ok(())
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

    fn antislave_source() -> ChatterboxSource {
        ChatterboxSource {
            id: "chat-as".into(),
            label: "AntiSlave".into(),
            url: "https://www.antislave.com/popout/mattdank3eyes/chat".into(),
            enabled: true,
        }
    }

    fn rumble_source() -> ChatterboxSource {
        ChatterboxSource {
            id: "chat-rb".into(),
            label: "Rumble".into(),
            url: "https://rumble.com/chat/popup/1".into(),
            enabled: true,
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
    fn merge_keeps_arrival_order_when_timestamps_match() {
        let merged = merge_feed(
            &[],
            vec![
                line("local", "m1", 100, "one"),
                line("local", "m10", 100, "ten"),
                line("local", "m2", 100, "two"),
            ],
        );
        let texts: Vec<&str> = merged.iter().map(|row| row.text.as_str()).collect();
        assert_eq!(texts, vec!["one", "ten", "two"]);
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
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].source_id, "kick");
        assert_eq!(merged[0].text, "hello");
    }

    #[test]
    fn merge_suppresses_cross_source_duplicates_within_a_short_relay_window() {
        let mut later = line("twitch", "msg-2", 1_500, "Hello   chat");
        later.author = "@Ada".into();
        let mut earlier = line("kick", "msg-1", 1_000, "hello chat");
        earlier.author = "ada".into();
        let merged = merge_feed(&[earlier], vec![later]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].source_id, "kick");
        let mut tagged = line("x", "msg-x", 1_200, "hello\u{200B}  chat");
        tagged.author = "[X] Ada".into();
        let tagged_merge = merge_feed(&merged, vec![tagged]);
        assert_eq!(tagged_merge.len(), 1);
        let mut prefixed = line("rumble", "msg-r", 1_800, "HELLO chat");
        prefixed.author = "Kick: Ada".into();
        let prefixed_merge = merge_feed(&tagged_merge, vec![prefixed]);
        assert_eq!(prefixed_merge.len(), 1);
        let mut kept = line("youtube", "msg-3", 4_000, "hello chat");
        kept.author = "ada".into();
        let again = merge_feed(&prefixed_merge, vec![kept]);
        assert_eq!(again.len(), 2);
        assert_eq!(again[1].source_id, "youtube");
    }

    #[test]
    fn same_user_can_repeat_a_line_after_the_relay_window() {
        let first = line("kick", "msg-1", 1_000, "gg");
        let mut second = line("kick", "msg-2", 4_000, "gg");
        second.author = first.author.clone();
        let merged = merge_feed(&[first], vec![second]);
        assert_eq!(merged.len(), 2);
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

    #[test]
    fn antislave_scan_uses_native_popout_rows_only() {
        let script = observer_script();
        assert!(script.contains("function scanAntiSlave()"));
        assert!(script.contains("w-chatgate"));
        assert!(script.contains("ol.cov-list"));
        assert!(script.contains("Sign in to AntiSlave to read chat"));
        assert!(script.contains("div.msg.from-antislave:not(.sys)"));
        assert!(script.contains("span.u"));
        assert!(script.contains("span.u-sep"));
        assert!(script.contains("img.cht-emote") || script.contains("cht-emote"));
        assert!(script.contains("from-kick"));
        assert!(script.contains("from-twitch"));
        assert!(script.contains("from-x"));
        assert!(script.contains("from-youtube"));
        assert!(script.contains("from-rumble"));
        assert!(script.contains("data-kid"));
        assert!(script.contains("msg-acts"));
        assert!(script.contains("msg-ts"));
        assert!(script.contains("msg-voice"));
        assert!(script.contains("host.indexOf(\"antislave\")>=0"));
    }

    #[test]
    fn antislave_parse_keeps_native_rows_and_drops_relayed_markup() {
        let source = antislave_source();
        let native = parse_capture(
            &source,
            r##"{"author":"ada","badge":"","color":"rgb(1, 2, 3)","text":"hello Kappa","key":"as-1","ts":1700000000000,"classes":"msg from-antislave","kid":"","platform":"","source":"","provider":"","marks":""}"##,
            1,
        )
        .unwrap();
        assert_eq!(native.platform, "AntiSlave");
        assert_eq!(native.author, "ada");
        assert_eq!(native.text, "hello Kappa");
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"relayed","key":"k1","ts":2,"classes":"msg from-kick","kid":"kick-9","platform":"kick","source":"","provider":"","marks":"Kick"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"relayed","key":"t1","ts":3,"classes":"msg from-twitch","kid":"","platform":"twitch","marks":"twitch"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"relayed","key":"x1","ts":4,"classes":"msg from-x","marks":"x.com x-logo twitter"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"relayed","key":"y1","ts":5,"classes":"msg from-youtube","marks":"YouTube"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"relayed","key":"r1","ts":6,"classes":"msg from-rumble","marks":"Rumble"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"relayed","key":"z1","ts":7,"classes":"msg from-antislave","marks":"tiktok"}"##,
            1,
        )
        .is_none());
    }

    #[test]
    fn rumble_scan_skips_relayed_studio_rows() {
        let script = observer_script();
        assert!(script.contains("function scanRumble()"));
        assert!(script.contains("host.indexOf(\"rumble.com\")>=0"));
        assert!(script.contains("data-platform"));
        assert!(script.contains("relay"));
        assert!(script.contains("restream"));
        assert!(script.contains("facebook"));
        let source = rumble_source();
        let native = parse_capture(
            &source,
            r##"{"author":"ada","badge":"","color":"","text":"hello rumble","key":"rb-1","ts":10,"classes":"chat-history--row","platform":"rumble","marks":"Rumble"}"##,
            1,
        )
        .unwrap();
        assert_eq!(native.platform, "Rumble");
        assert_eq!(native.text, "hello rumble");
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"from kick","key":"rb-k","ts":11,"classes":"chat-history--row relay","platform":"kick","marks":"Kick"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &source,
            r##"{"author":"ada","text":"from x","key":"rb-x","ts":12,"classes":"chat-history--row","platform":"","marks":"twitter x.com"}"##,
            1,
        )
        .is_none());
        let studio = ChatterboxSource {
            id: "chat-rs".into(),
            label: "Rumble Studio".into(),
            url: "https://studio.rumble.com/chat".into(),
            enabled: true,
        };
        assert!(parse_capture(
            &studio,
            r##"{"author":"ada","text":"restreamed","key":"rb-f","ts":13,"classes":"chat-message restream","marks":"Facebook"}"##,
            1,
        )
        .is_none());
        assert!(parse_capture(
            &studio,
            r##"{"author":"bea","text":"native studio","key":"rb-n","ts":14,"classes":"chat-message","marks":"Rumble"}"##,
            1,
        )
        .is_some());
    }

    #[test]
    fn reap_standalone_collects_exited_children() {
        let child = std::process::Command::new("true")
            .spawn()
            .expect("true");
        STANDALONE.lock().unwrap().push(child);
        std::thread::sleep(std::time::Duration::from_millis(50));
        reap_standalone();
        assert!(STANDALONE.lock().unwrap().is_empty());
    }


    #[test]
    fn popout_feed_merges_into_main_chat_without_duplicates() {
        let api = vec![crate::model::ChatLine {
            platform: "Kick".into(),
            user: "ada".into(),
            text: "hello chat".into(),
            id: "kick-1".into(),
            color: String::new(),
            badges: Vec::new(),
            ts_ms: 10_000,
        }];
        let feed = vec![
            ChatterboxLine {
                source_id: "chat-as".into(),
                platform: "AntiSlave".into(),
                label: "AntiSlave".into(),
                author: "@ada".into(),
                badge: String::new(),
                color: String::new(),
                text: "hello   chat".into(),
                ts_ms: 12_000,
                key: "as-1".into(),
            },
            ChatterboxLine {
                source_id: "chat-kick".into(),
                platform: "Kick".into(),
                label: "Kick".into(),
                author: "bea".into(),
                badge: String::new(),
                color: String::new(),
                text: "from popout".into(),
                ts_ms: 11_000,
                key: "k-2".into(),
            },
            ChatterboxLine {
                source_id: "chat-custom".into(),
                platform: "example.test".into(),
                label: "Club".into(),
                author: "cy".into(),
                badge: String::new(),
                color: String::new(),
                text: "custom row".into(),
                ts_ms: 13_000,
                key: "c-1".into(),
            },
        ];
        let merged = merge_into_chat(&api, &feed);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].text, "hello chat");
        assert_eq!(merged[1].text, "from popout");
        assert_eq!(merged[2].platform, "Club");
        assert_eq!(merged[2].text, "custom row");
        assert!(merged.windows(2).all(|pair| pair[0].ts_ms <= pair[1].ts_ms));
    }

    #[test]
    fn merge_into_chat_keeps_arrival_order_when_timestamps_match() {
        let feed = vec![
            ChatterboxLine {
                source_id: "local".into(),
                platform: "127.0.0.1".into(),
                label: "Local".into(),
                author: "guest1".into(),
                badge: String::new(),
                color: String::new(),
                text: "one".into(),
                ts_ms: 100,
                key: "m1".into(),
            },
            ChatterboxLine {
                source_id: "local".into(),
                platform: "127.0.0.1".into(),
                label: "Local".into(),
                author: "guest10".into(),
                badge: String::new(),
                color: String::new(),
                text: "ten".into(),
                ts_ms: 100,
                key: "m10".into(),
            },
            ChatterboxLine {
                source_id: "local".into(),
                platform: "127.0.0.1".into(),
                label: "Local".into(),
                author: "guest2".into(),
                badge: String::new(),
                color: String::new(),
                text: "two".into(),
                ts_ms: 100,
                key: "m2".into(),
            },
        ];
        let merged = merge_into_chat(&[], &feed);
        let texts: Vec<&str> = merged.iter().map(|row| row.text.as_str()).collect();
        assert_eq!(texts, vec!["one", "ten", "two"]);
    }

    #[test]
    fn antislave_chatgate_emits_a_sign_in_status() {
        assert_eq!(
            antislave_gate_status("<div class=\"w-chatgate\">Sign in</div>"),
            Some("Sign in to AntiSlave to read chat")
        );
        assert_eq!(
            capture_status(r#"{"status":"Sign in to AntiSlave to read chat","key":"status"}"#)
                .as_deref(),
            Some("Sign in to AntiSlave to read chat")
        );
        assert!(antislave_gate_status("<div class=\"msg from-antislave\"></div>").is_none());
        assert!(antislave_gate_status("<a href=\"/login\">Sign in</a><div class=\"msg from-antislave\">hi</div>").is_none());
        assert!(antislave_gate_status("Sign in to continue").is_none());
        let script = observer_script();
        assert!(!script.contains("indexOf(\"sign in\")"));
        assert!(script.contains("w-chatgate"));
        assert!(script.contains("ol.cov-list"));
        assert!(script.contains("Sign in to AntiSlave to read chat"));
    }

    #[test]
    fn generic_scan_keeps_outer_chat_rows_only() {
        let script = observer_script();
        assert!(script.contains("function scanGeneric()"));
        assert!(script.contains("parent.closest(sel)"));
        assert!(script.contains("else scanGeneric();"));
    }
}
