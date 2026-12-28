use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::alert_style::{self, AlertLook, AlertStyle, StyleEvent};
use crate::model::{
    clamp_overlay_pos, overlay_box_size, AlertPaint, DashPaint, OverlayPos, OverlayPositions, Studio,
    WidgetSwitch,
};
use crate::{CANVAS_H, CANVAS_W};

pub const OBSIDIAN: [u8; 3] = [0x07, 0x07, 0x08];
pub const CHARCOAL: [u8; 3] = [0x13, 0x13, 0x14];
pub const RAISED: [u8; 3] = [0x20, 0x20, 0x21];
pub const BORDER: [u8; 3] = [0x26, 0x26, 0x26];
pub const TEXT: [u8; 3] = [0xFA, 0xFA, 0xFA];
pub const MUTED: [u8; 3] = [0x9C, 0xA3, 0xAF];
pub const PRIMARY: [u8; 3] = [0x3C, 0xC8, 0xD2];
pub const PRIMARY_DEEP: [u8; 3] = [0x1E, 0x8C, 0x96];
pub const SECONDARY: [u8; 3] = [0x71, 0x9D, 0xEF];
pub const GREEN: [u8; 3] = [0x34, 0xD3, 0x99];
pub const AMBER: [u8; 3] = [0xFC, 0xD3, 0x4D];
pub const RED: [u8; 3] = [0xEF, 0x44, 0x44];

const ACTIVITY_CAP: usize = 200;
const QUEUE_CAP: usize = 100;
const HOLD_MS: u64 = 6000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    Tip,
    Rant,
    Follow,
    Sub,
    GiftSub,
    Kicks,
    Raid,
}

fn default_alert_kind_on() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AlertKindFlags {
    #[serde(default = "default_alert_kind_on")]
    pub tip: bool,
    #[serde(default = "default_alert_kind_on")]
    pub rant: bool,
    #[serde(default = "default_alert_kind_on")]
    pub follow: bool,
    #[serde(default = "default_alert_kind_on")]
    pub sub: bool,
    #[serde(default = "default_alert_kind_on")]
    pub gift_sub: bool,
    #[serde(default = "default_alert_kind_on")]
    pub kicks: bool,
    #[serde(default = "default_alert_kind_on")]
    pub raid: bool,
}

impl Default for AlertKindFlags {
    fn default() -> Self {
        Self {
            tip: true,
            rant: true,
            follow: true,
            sub: true,
            gift_sub: true,
            kicks: true,
            raid: true,
        }
    }
}

impl AlertKindFlags {
    pub fn enabled(&self, kind: AlertKind) -> bool {
        match kind {
            AlertKind::Tip => self.tip,
            AlertKind::Rant => self.rant,
            AlertKind::Follow => self.follow,
            AlertKind::Sub => self.sub,
            AlertKind::GiftSub => self.gift_sub,
            AlertKind::Kicks => self.kicks,
            AlertKind::Raid => self.raid,
        }
    }

    pub fn set(&mut self, kind: AlertKind, on: bool) {
        match kind {
            AlertKind::Tip => self.tip = on,
            AlertKind::Rant => self.rant = on,
            AlertKind::Follow => self.follow = on,
            AlertKind::Sub => self.sub = on,
            AlertKind::GiftSub => self.gift_sub = on,
            AlertKind::Kicks => self.kicks = on,
            AlertKind::Raid => self.raid = on,
        }
    }
}

impl AlertKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tip => "tip",
            Self::Rant => "rant",
            Self::Follow => "follow",
            Self::Sub => "sub",
            Self::GiftSub => "gift_sub",
            Self::Kicks => "kicks",
            Self::Raid => "raid",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Tip => "Tip",
            Self::Rant => "Rant",
            Self::Follow => "Follow",
            Self::Sub => "Sub",
            Self::GiftSub => "Gift sub",
            Self::Kicks => "KICKs",
            Self::Raid => "Raid",
        }
    }

    pub fn all() -> &'static [AlertKind] {
        &[
            Self::Tip,
            Self::Rant,
            Self::Follow,
            Self::Sub,
            Self::GiftSub,
            Self::Kicks,
            Self::Raid,
        ]
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AlertEvent {
    pub id: String,
    pub kind: AlertKind,
    pub platform: String,
    pub name: String,
    pub amount: f64,
    pub currency: String,
    pub message: String,
    pub count: u32,
    #[serde(default)]
    pub bits: u32,
    pub is_test: bool,
    pub ts_ms: u64,
}

impl AlertEvent {
    pub fn banner(&self) -> String {
        let who = if self.name.trim().is_empty() {
            "Anonymous"
        } else {
            self.name.trim()
        };
        match self.kind {
            AlertKind::Tip | AlertKind::Rant => {
                format!("{who} tipped {}", money(self.amount, &self.currency))
            }
            AlertKind::Follow => format!("{who} followed"),
            AlertKind::Sub => format!("{who} subscribed"),
            AlertKind::GiftSub => format!("{who} gifted {} subs", self.count.max(1)),
            AlertKind::Kicks => format!("{who} sent {} KICKs", self.count.max(1)),
            AlertKind::Raid => format!("{who} raided with {}", self.count.max(1)),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Goal {
    pub title: String,
    pub target: f64,
    pub current: f64,
    pub currency: String,
}

impl Default for Goal {
    fn default() -> Self {
        Self {
            title: String::new(),
            target: 0.0,
            current: 0.0,
            currency: "USD".into(),
        }
    }
}

impl Goal {
    pub fn pct(&self) -> f32 {
        if self.target <= 0.0 {
            0.0
        } else {
            ((self.current / self.target) as f32).clamp(0.0, 1.0)
        }
    }

    pub fn line(&self) -> String {
        if self.target <= 0.0 {
            return String::new();
        }
        let title = if self.title.trim().is_empty() {
            "Goal"
        } else {
            self.title.trim()
        };
        if self.currency.is_empty() {
            format!(
                "{title}  {:.0} / {:.0}",
                self.current.max(0.0),
                self.target
            )
        } else {
            format!(
                "{title}  {} / {}",
                money(self.current, &self.currency),
                money(self.target, &self.currency)
            )
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaStatus {
    Pending,
    Approved,
    Playing,
    Denied,
    Done,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MediaItem {
    pub id: String,
    pub kind: String,
    pub media_id: String,
    pub url: String,
    pub start: u32,
    pub from: String,
    pub status: MediaStatus,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActivityItem {
    pub id: String,
    pub kind: String,
    pub platform: String,
    pub who: String,
    pub text: String,
    pub ts_ms: u64,
    pub alert_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OverlayState {
    pub hidden: bool,
    pub paused: bool,
    pub widgets: Vec<WidgetSwitch>,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            hidden: false,
            paused: false,
            widgets: default_widgets(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MediaShare {
    pub require_approval: bool,
    pub paused: bool,
    pub volume: u8,
    pub queue: Vec<MediaItem>,
}

impl Default for MediaShare {
    fn default() -> Self {
        Self {
            require_approval: true,
            paused: false,
            volume: 80,
            queue: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObstDash {
    pub alerts_enabled: bool,
    #[serde(default)]
    pub alert_kinds: AlertKindFlags,
    pub hold_ms: u64,
    pub queue: VecDeque<AlertEvent>,
    pub current: Option<AlertEvent>,
    pub current_until_ms: u64,
    #[serde(default)]
    pub current_started_ms: u64,
    pub held: VecDeque<AlertEvent>,
    pub history: Vec<AlertEvent>,
    pub tip_goal: Goal,
    pub follow_goal: Goal,
    pub media: MediaShare,
    pub activity: Vec<ActivityItem>,
    pub overlay: OverlayState,
    pub chat_seen: usize,
    #[serde(skip)]
    pub section: DashSection,
    #[serde(skip)]
    pub filter: String,
    #[serde(skip)]
    pub media_url: String,
    #[serde(skip)]
    pub media_from: String,
    #[serde(skip)]
    pub note: String,
    #[serde(skip)]
    pub dirty: bool,
    #[serde(skip)]
    pub overlay_drag: Option<OverlayLayoutDrag>,
    #[serde(skip)]
    pub overlay_layout_save: bool,
    #[serde(skip)]
    pub alert_style: AlertStyle,
    #[serde(skip)]
    pub current_look: Option<AlertLook>,
    #[serde(skip)]
    pub clock_ms: u64,
}

#[derive(Clone, Debug)]
pub struct OverlayLayoutDrag {
    pub id: String,
    pub grab_dx: f32,
    pub grab_dy: f32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DashSection {
    #[default]
    Live,
    Alerts,
    Goals,
    Media,
    Activity,
    Overlay,
}

impl Default for AlertKind {
    fn default() -> Self {
        Self::Tip
    }
}

impl Default for ObstDash {
    fn default() -> Self {
        Self {
            alerts_enabled: true,
            alert_kinds: AlertKindFlags::default(),
            hold_ms: HOLD_MS,
            queue: VecDeque::new(),
            current: None,
            current_until_ms: 0,
            current_started_ms: 0,
            held: VecDeque::new(),
            history: Vec::new(),
            tip_goal: Goal {
                title: "Tip goal".into(),
                target: 0.0,
                current: 0.0,
                currency: "USD".into(),
            },
            follow_goal: Goal {
                title: "Follower goal".into(),
                target: 0.0,
                current: 0.0,
                currency: String::new(),
            },
            media: MediaShare::default(),
            activity: Vec::new(),
            overlay: OverlayState::default(),
            chat_seen: 0,
            section: DashSection::Live,
            filter: "all".into(),
            media_url: String::new(),
            media_from: "viewer".into(),
            note: String::new(),
            dirty: false,
            overlay_drag: None,
            overlay_layout_save: false,
            alert_style: AlertStyle::default(),
            current_look: None,
            clock_ms: 0,
        }
    }
}

impl ObstDash {
    pub fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    pub fn tick(&mut self, now_ms: u64) {
        self.clock_ms = now_ms;
        if self.overlay.paused {
            return;
        }
        if self.current.is_some() && now_ms >= self.current_until_ms {
            self.current = None;
            self.current_until_ms = 0;
            self.current_started_ms = 0;
            self.current_look = None;
        }
        if self.current.is_none() {
            if let Some(next) = self.queue.pop_front() {
                self.show(next, now_ms);
            }
        }
        if !self.media.paused {
            self.advance_media();
        }
    }

    pub fn enqueue(&mut self, mut event: AlertEvent, now_ms: u64) {
        if event.id.is_empty() {
            event.id = new_id("a");
        }
        if event.ts_ms == 0 {
            event.ts_ms = now_ms;
        }
        self.push_activity(ActivityItem {
            id: new_id("e"),
            kind: event.kind.as_str().into(),
            platform: event.platform.clone(),
            who: event.name.clone(),
            text: event.banner(),
            ts_ms: event.ts_ms,
            alert_id: event.id.clone(),
        });
        if !event.is_test {
            self.apply_goals(&event);
        }
        self.history.insert(0, event.clone());
        if self.history.len() > ACTIVITY_CAP {
            self.history.truncate(ACTIVITY_CAP);
        }
        if !self.alerts_enabled || !self.alert_kinds.enabled(event.kind) {
            self.dirty = true;
            return;
        }
        if self.overlay.paused {
            if self.held.len() >= QUEUE_CAP {
                self.held.pop_front();
            }
            self.held.push_back(event);
        } else if self.current.is_none() {
            self.show(event, now_ms);
        } else {
            if self.queue.len() >= QUEUE_CAP {
                self.queue.pop_front();
            }
            self.queue.push_back(event);
        }
        self.dirty = true;
    }

    pub fn test_alert(&mut self, kind: AlertKind, now_ms: u64) {
        let amount = 5.0;
        let count = 5;
        self.enqueue(
            AlertEvent {
                id: new_id("t"),
                kind,
                platform: "test".into(),
                name: "supporter".into(),
                amount,
                currency: if kind == AlertKind::Kicks {
                    "KICKS".into()
                } else {
                    "USD".into()
                },
                message: "Test alert".into(),
                count,
                bits: 0,
                is_test: true,
                ts_ms: now_ms,
            },
            now_ms,
        );
        self.note = format!("Test {} sent.", kind.label());
    }

    pub fn skip(&mut self, now_ms: u64) {
        self.current = None;
        self.current_until_ms = 0;
        self.current_started_ms = 0;
        self.current_look = None;
        self.tick(now_ms);
        self.dirty = true;
    }

    pub fn pause_alerts(&mut self) {
        self.overlay.paused = true;
        if let Some(current) = self.current.take() {
            self.held.push_front(current);
        }
        while let Some(next) = self.queue.pop_front() {
            self.held.push_back(next);
        }
        self.current_until_ms = 0;
        self.current_started_ms = 0;
        self.current_look = None;
        self.dirty = true;
    }

    pub fn resume_alerts(&mut self, play: bool, now_ms: u64) {
        self.overlay.paused = false;
        if play {
            while let Some(next) = self.held.pop_front() {
                if self.current.is_none() {
                    self.show(next, now_ms);
                } else {
                    self.queue.push_back(next);
                }
            }
        } else {
            self.held.clear();
        }
        self.tick(now_ms);
        self.dirty = true;
    }

    pub fn clear_alerts(&mut self) {
        self.current = None;
        self.current_until_ms = 0;
        self.current_started_ms = 0;
        self.current_look = None;
        self.queue.clear();
        self.held.clear();
        self.dirty = true;
    }

    pub fn replay(&mut self, alert_id: &str, now_ms: u64) -> bool {
        let Some(found) = self.history.iter().find(|row| row.id == alert_id).cloned() else {
            return false;
        };
        let mut replay = found;
        replay.is_test = true;
        replay.id = new_id("r");
        replay.ts_ms = now_ms;
        self.enqueue(replay, now_ms);
        true
    }

    pub fn set_tip_goal(&mut self, title: &str, target: f64) -> Result<(), String> {
        let title = clean(title, 60);
        if !(0.0..=1_000_000.0).contains(&target) {
            return Err("Tip goal must be 0-1000000.".into());
        }
        self.tip_goal.title = if title.is_empty() {
            "Tip goal".into()
        } else {
            title
        };
        self.tip_goal.target = (target * 100.0).round() / 100.0;
        self.dirty = true;
        Ok(())
    }

    pub fn set_follow_goal(&mut self, title: &str, target: f64) -> Result<(), String> {
        let title = clean(title, 60);
        if !(0.0..=1_000_000.0).contains(&target) {
            return Err("Follower goal must be 0-1000000.".into());
        }
        self.follow_goal.title = if title.is_empty() {
            "Follower goal".into()
        } else {
            title
        };
        self.follow_goal.target = target.round();
        self.follow_goal.currency.clear();
        self.dirty = true;
        Ok(())
    }

    pub fn reset_tip_goal(&mut self) {
        self.tip_goal.current = 0.0;
        self.dirty = true;
    }

    pub fn reset_follow_goal(&mut self) {
        self.follow_goal.current = 0.0;
        self.dirty = true;
    }

    pub fn submit_media(&mut self, url: &str, from: &str) -> Result<(), String> {
        let parsed = parse_media_url(url)?;
        if self.media.queue.len() >= QUEUE_CAP {
            return Err("Media queue is full.".into());
        }
        let item = MediaItem {
            id: new_id("m"),
            kind: parsed.kind,
            media_id: parsed.id,
            url: parsed.url,
            start: parsed.start,
            from: clean(from, 40),
            status: if self.media.require_approval {
                MediaStatus::Pending
            } else {
                MediaStatus::Approved
            },
        };
        self.push_activity(ActivityItem {
            id: new_id("e"),
            kind: "media".into(),
            platform: item.kind.clone(),
            who: item.from.clone(),
            text: format!("Media share {}", item.url),
            ts_ms: Self::now_ms(),
            alert_id: String::new(),
        });
        self.media.queue.push(item);
        self.advance_media();
        self.dirty = true;
        Ok(())
    }

    pub fn approve_media(&mut self, id: &str) {
        if let Some(item) = self.media.queue.iter_mut().find(|row| row.id == id) {
            if item.status == MediaStatus::Pending {
                item.status = MediaStatus::Approved;
            }
        }
        self.advance_media();
        self.dirty = true;
    }

    pub fn deny_media(&mut self, id: &str) {
        if let Some(item) = self.media.queue.iter_mut().find(|row| row.id == id) {
            if matches!(item.status, MediaStatus::Pending | MediaStatus::Approved) {
                item.status = MediaStatus::Denied;
            }
        }
        self.dirty = true;
    }

    pub fn skip_media(&mut self) {
        if let Some(item) = self
            .media
            .queue
            .iter_mut()
            .find(|row| row.status == MediaStatus::Playing)
        {
            item.status = MediaStatus::Done;
        }
        self.media.paused = false;
        self.advance_media();
        self.dirty = true;
    }

    pub fn set_media_paused(&mut self, paused: bool) {
        self.media.paused = paused;
        if !paused {
            self.advance_media();
        }
        self.dirty = true;
    }

    pub fn set_media_volume(&mut self, volume: u8) {
        self.media.volume = volume.min(100);
        self.dirty = true;
    }

    pub fn set_overlay_hidden(&mut self, hidden: bool) {
        self.overlay.hidden = hidden;
        self.dirty = true;
    }

    pub fn set_widget(&mut self, id: &str, on: bool) -> bool {
        if let Some(widget) = self.overlay.widgets.iter_mut().find(|row| row.id == id) {
            widget.on = on;
            self.dirty = true;
            true
        } else {
            false
        }
    }

    pub fn widget_on(&self, id: &str) -> bool {
        self.overlay
            .widgets
            .iter()
            .any(|row| row.id == id && row.on)
    }

    pub fn apply_to_studio(&self, studio: &mut Studio) {
        studio.widgets = self.overlay.widgets.clone();
        studio.alert_banner = if self.overlay.hidden || !self.widget_on("alerts") {
            String::new()
        } else {
            self.current
                .as_ref()
                .map(AlertEvent::banner)
                .unwrap_or_default()
        };
        studio.alert_style = self.alert_style.clone();
        studio.dash_paint = self.paint();
        if !studio.alert_banner.is_empty() {
            if let (Some(event), Some(look)) = (&self.current, &self.current_look) {
                let now = if self.clock_ms == 0 {
                    ObstDash::now_ms()
                } else {
                    self.clock_ms
                };
                studio.dash_paint.alert = AlertPaint {
                    theme: look.theme.clone(),
                    animation: look.animation.clone(),
                    visual: look.visual.clone(),
                    size: look.size.clone(),
                    banner: event.banner(),
                    message: event.message.clone(),
                    elapsed_ms: now.saturating_sub(self.current_started_ms) as u32,
                    duration_ms: look.duration_ms,
                };
            }
        }
    }

    pub fn paint(&self) -> DashPaint {
        let playing = self
            .media
            .queue
            .iter()
            .find(|row| row.status == MediaStatus::Playing);
        DashPaint {
            hidden: self.overlay.hidden,
            goal_line: self.tip_goal.line(),
            follow_line: self.follow_goal.line(),
            media_line: playing
                .map(|row| format!("{}  {}", row.from, row.url))
                .unwrap_or_default(),
            recent: self
                .history
                .iter()
                .take(6)
                .map(AlertEvent::banner)
                .collect(),
            tip_pct: self.tip_goal.pct(),
            follow_pct: self.follow_goal.pct(),
            alert: AlertPaint::default(),
        }
    }

    pub fn filtered_activity(&self) -> Vec<&ActivityItem> {
        self.activity
            .iter()
            .filter(|row| row.kind != "chat")
            .filter(|row| match self.filter.as_str() {
                "all" => true,
                "tip" => row.kind == "tip" || row.kind == "rant",
                "sub" => row.kind == "sub" || row.kind == "gift_sub",
                other => row.kind == other,
            })
            .collect()
    }

    pub fn playing_media(&self) -> Option<&MediaItem> {
        self.media
            .queue
            .iter()
            .find(|row| row.status == MediaStatus::Playing)
    }

    fn show(&mut self, event: AlertEvent, now_ms: u64) {
        let look = alert_style::style_for(&self.alert_style, &style_event(&event));
        let hold = alert_style::enter_ms(&look.animation) as u64
            + look.duration_ms as u64
            + alert_style::EXIT_MS as u64;
        self.hold_ms = look.duration_ms as u64;
        self.current_started_ms = now_ms;
        self.current_until_ms = now_ms.saturating_add(hold.max(1000));
        self.current_look = Some(look);
        self.current = Some(event);
    }

    pub fn current_sound(&self) -> Option<(String, u8)> {
        let look = self.current_look.as_ref()?;
        Some((look.sound.clone(), self.alert_style.volume))
    }

    fn apply_goals(&mut self, event: &AlertEvent) {
        match event.kind {
            AlertKind::Tip | AlertKind::Rant => {
                if event.amount > 0.0 {
                    self.tip_goal.current += event.amount;
                }
            }
            AlertKind::Follow => {
                self.follow_goal.current += 1.0;
            }
            _ => {}
        }
    }

    fn advance_media(&mut self) {
        if self.media.paused {
            return;
        }
        if self
            .media
            .queue
            .iter()
            .any(|row| row.status == MediaStatus::Playing)
        {
            return;
        }
        if let Some(item) = self
            .media
            .queue
            .iter_mut()
            .find(|row| row.status == MediaStatus::Approved)
        {
            item.status = MediaStatus::Playing;
        }
    }

    fn push_activity(&mut self, item: ActivityItem) {
        self.activity.insert(0, item);
        if self.activity.len() > ACTIVITY_CAP {
            self.activity.truncate(ACTIVITY_CAP);
        }
        self.dirty = true;
    }
}

pub fn default_widgets() -> Vec<WidgetSwitch> {
    [
        ("alerts", "Alerts"),
        ("chat", "Chat"),
        ("media", "Media share"),
        ("goal", "Tip goal"),
        ("viewers", "Viewer count"),
        ("emotes", "Emote wall"),
        ("top", "Top tippers"),
        ("recent", "Recent events"),
    ]
    .into_iter()
    .map(|(id, label)| WidgetSwitch {
        id: id.into(),
        label: label.into(),
        on: false,
    })
    .collect()
}

pub fn parse_media_url(raw: &str) -> Result<ParsedMedia, String> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed).map_err(|_| "Paste a YouTube or Twitch clip link.".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Media links must start with https://".into());
    }
    let host = parsed
        .host_str()
        .unwrap_or("")
        .trim_start_matches("www.")
        .trim_start_matches("m.")
        .to_ascii_lowercase();
    if host == "clips.twitch.tv" || host == "twitch.tv" {
        let id = if host == "clips.twitch.tv" {
            parsed.path().trim_start_matches('/').split('/').next().unwrap_or("")
        } else {
            let parts: Vec<&str> = parsed.path().split('/').filter(|p| !p.is_empty()).collect();
            if parts.len() >= 3 && parts[1] == "clip" {
                parts[2]
            } else {
                ""
            }
        };
        if twitch_clip_id(id) {
            return Ok(ParsedMedia {
                kind: "twitch_clip".into(),
                id: id.into(),
                start: 0,
                url: format!("https://clips.twitch.tv/{id}"),
            });
        }
        return Err("That Twitch link is not a clip.".into());
    }
    let mut id = String::new();
    if host == "youtu.be" {
        id = parsed
            .path()
            .trim_start_matches('/')
            .split('/')
            .next()
            .unwrap_or("")
            .into();
    } else if host == "youtube.com" || host == "music.youtube.com" {
        if parsed.path() == "/watch" {
            id = parsed
                .query_pairs()
                .find(|(k, _)| k == "v")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
        } else {
            let parts: Vec<&str> = parsed.path().split('/').filter(|p| !p.is_empty()).collect();
            if parts.len() >= 2 && matches!(parts[0], "shorts" | "live" | "embed") {
                id = parts[1].into();
            }
        }
    } else {
        return Err("Only YouTube links and Twitch clips can be shared.".into());
    }
    if !youtube_id(&id) {
        return Err("That YouTube link has no video id.".into());
    }
    let start = parsed
        .query_pairs()
        .find(|(k, _)| k == "t")
        .and_then(|(_, v)| v.trim_end_matches('s').parse::<u32>().ok())
        .unwrap_or(0)
        .min(36_000);
    let url = if start == 0 {
        format!("https://www.youtube.com/watch?v={id}")
    } else {
        format!("https://www.youtube.com/watch?v={id}&t={start}s")
    };
    Ok(ParsedMedia {
        kind: "youtube".into(),
        id,
        start,
        url,
    })
}

#[derive(Clone, Debug)]
pub struct ParsedMedia {
    pub kind: String,
    pub id: String,
    pub start: u32,
    pub url: String,
}

pub fn money(amount: f64, currency: &str) -> String {
    if currency.is_empty() {
        format!("{amount:.0}")
    } else if currency == "KICKS" {
        format!("{:.0} KICKs", amount.max(0.0))
    } else {
        format!("{currency} {amount:.2}")
    }
}

fn youtube_id(id: &str) -> bool {
    id.len() == 11 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn twitch_clip_id(id: &str) -> bool {
    (5..=100).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn clean(raw: &str, max: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect::<String>()
        .trim()
        .to_string()
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}{:x}", ObstDash::now_ms().wrapping_add(rand::random::<u16>() as u64))
}

pub fn rgb(c: [u8; 3]) -> egui::Color32 {
    egui::Color32::from_rgb(c[0], c[1], c[2])
}

pub fn draw_panel(
    ui: &mut egui::Ui,
    dash: &mut ObstDash,
    live: bool,
    recording: bool,
    scene: &str,
    title: &str,
    destinations: &[(String, bool)],
    platforms: &[(String, bool, u64)],
    chat_len: usize,
    uptime: &str,
    overlay_pos: &mut OverlayPositions,
    recent_rows: usize,
    alert_style: &mut AlertStyle,
) {
    dash.alert_style = alert_style.clone();
    ui.set_clip_rect(ui.max_rect().intersect(ui.clip_rect()));
    ui.set_max_width(ui.available_width());
    ui.horizontal_wrapped(|ui| {
        for (section, label) in [
            (DashSection::Live, "Live"),
            (DashSection::Alerts, "Alerts"),
            (DashSection::Goals, "Goals"),
            (DashSection::Media, "Media"),
            (DashSection::Activity, "Activity"),
            (DashSection::Overlay, "Overlay"),
        ] {
            let selected = dash.section == section;
            let text = egui::RichText::new(label)
                .color(if selected { rgb(OBSIDIAN) } else { rgb(TEXT) })
                .strong();
            if ui
                .add(egui::Button::new(text).fill(if selected { rgb(PRIMARY) } else { rgb(RAISED) }))
                .clicked()
            {
                dash.section = section;
            }
        }
    });
    ui.add_space(8.0);
    egui::ScrollArea::vertical()
        .id_salt("obst-dash-panel")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            match dash.section {
                DashSection::Live => draw_live(ui, dash, live, recording, scene, title, destinations, platforms, chat_len, uptime),
                DashSection::Alerts => draw_alerts(ui, dash, alert_style),
                DashSection::Goals => draw_goals(ui, dash),
                DashSection::Media => draw_media(ui, dash),
                DashSection::Activity => draw_activity(ui, dash),
                DashSection::Overlay => draw_overlay(ui, dash, overlay_pos, recent_rows),
            }
            if !dash.note.is_empty() {
                ui.add_space(6.0);
                ui.label(egui::RichText::new(&dash.note).color(rgb(MUTED)).small());
            }
        });
}

fn draw_live(
    ui: &mut egui::Ui,
    dash: &ObstDash,
    live: bool,
    recording: bool,
    scene: &str,
    title: &str,
    destinations: &[(String, bool)],
    platforms: &[(String, bool, u64)],
    chat_len: usize,
    uptime: &str,
) {
    let state = if live {
        "LIVE"
    } else if recording {
        "RECORDING"
    } else {
        "IDLE"
    };
    let state_color = if live {
        rgb(RED)
    } else if recording {
        rgb(AMBER)
    } else {
        rgb(MUTED)
    };
    ui.label(egui::RichText::new(state).color(state_color).strong());
    ui.label(egui::RichText::new(if title.is_empty() { "Untitled stream" } else { title }).color(rgb(TEXT)));
    ui.label(egui::RichText::new(format!("Scene  {scene}")).color(rgb(MUTED)));
    ui.label(egui::RichText::new(format!("Uptime  {uptime}")).color(rgb(MUTED)));
    ui.label(egui::RichText::new(format!("Chat lines  {chat_len}")).color(rgb(MUTED)));
    ui.add_space(6.0);
    ui.horizontal_wrapped(|ui| {
        for (label, live, count) in platforms {
            let color = if *live { rgb(GREEN) } else { rgb(MUTED) };
            let text = if *live {
                format!("{label} LIVE {count}")
            } else {
                format!("{label} offline")
            };
            ui.label(egui::RichText::new(text).color(color).small());
        }
    });
    ui.horizontal_wrapped(|ui| {
        for (label, on) in destinations {
            let color = if *on { rgb(GREEN) } else { rgb(MUTED) };
            ui.label(egui::RichText::new(format!("{label} RTMP")).color(color).small());
        }
    });
    ui.add_space(8.0);
    goal_bar(ui, &dash.tip_goal, rgb(PRIMARY));
    goal_bar(ui, &dash.follow_goal, rgb(SECONDARY));
    if let Some(current) = &dash.current {
        ui.add_space(6.0);
        ui.label(egui::RichText::new(current.banner()).color(rgb(PRIMARY)).strong());
    }
    if let Some(media) = dash.playing_media() {
        ui.label(egui::RichText::new(format!("Playing  {}", media.url)).color(rgb(SECONDARY)));
    }
}

fn draw_alerts(ui: &mut egui::Ui, dash: &mut ObstDash, alert_style: &mut AlertStyle) {
    let before = alert_style.clone();
    if ui.checkbox(&mut dash.alerts_enabled, "Show alerts").changed() {
        dash.dirty = true;
    }
    ui.add_space(6.0);
    ui.label(egui::RichText::new("ALERT STYLE").color(rgb(PRIMARY)).small());
    combo(ui, "Theme", &mut alert_style.theme, &alert_style::THEME_LABELS);
    combo(ui, "Animation", &mut alert_style.animation, &alert_style::ANIMATION_LABELS);
    combo(ui, "Sound", &mut alert_style.sound, &alert_style::SOUND_LABELS);
    combo(ui, "Visual", &mut alert_style.visual, &alert_style::VISUAL_LABELS);
    ui.horizontal(|ui| {
        ui.label("Duration ms");
        let mut duration = alert_style.duration_ms as i32;
        if ui
            .add(egui::DragValue::new(&mut duration).range(2000..=30_000))
            .changed()
        {
            alert_style.duration_ms = duration as u32;
            dash.hold_ms = alert_style.duration_ms as u64;
            dash.dirty = true;
        }
    });
    ui.horizontal(|ui| {
        ui.label("Volume");
        let mut volume = alert_style.volume as i32;
        if ui.add(egui::Slider::new(&mut volume, 0..=100)).changed() {
            alert_style.volume = volume as u8;
            dash.dirty = true;
        }
    });
    *alert_style = alert_style::normalize_style(alert_style);
    dash.alert_style = alert_style.clone();
    if *alert_style != before {
        dash.dirty = true;
    }
    for kind in AlertKind::all() {
        let mut on = dash.alert_kinds.enabled(*kind);
        if ui.checkbox(&mut on, kind.label()).changed() {
            dash.alert_kinds.set(*kind, on);
            dash.dirty = true;
        }
    }
    ui.horizontal(|ui| {
        if ui.button("Skip").clicked() {
            dash.skip(ObstDash::now_ms());
        }
        if dash.overlay.paused {
            if ui.button("Resume alerts").clicked() {
                dash.resume_alerts(true, ObstDash::now_ms());
            }
        } else if ui.button("Pause alerts").clicked() {
            dash.pause_alerts();
        }
        if ui.button("Clear alerts").clicked() {
            dash.clear_alerts();
        }
    });
    ui.label(
        egui::RichText::new(format!(
            "Queue {}   Held {}   History {}",
            dash.queue.len(),
            dash.held.len(),
            dash.history.len()
        ))
        .color(rgb(MUTED))
        .small(),
    );
    if let Some(current) = &dash.current {
        ui.label(egui::RichText::new(current.banner()).color(rgb(PRIMARY)));
        if !current.message.is_empty() {
            ui.label(egui::RichText::new(&current.message).color(rgb(TEXT)));
        }
    }
    for event in dash.held.iter().chain(dash.queue.iter()) {
        ui.label(
            egui::RichText::new(event.banner())
                .color(rgb(TEXT))
                .small(),
        );
    }
}

fn draw_goals(ui: &mut egui::Ui, dash: &mut ObstDash) {
    ui.label(egui::RichText::new("TIP GOAL").color(rgb(PRIMARY)).small());
    ui.text_edit_singleline(&mut dash.tip_goal.title);
    let mut tip_target = dash.tip_goal.target;
    ui.add(egui::DragValue::new(&mut tip_target).speed(1.0).range(0.0..=1_000_000.0).prefix("USD "));
    if ui.button("Save tip goal").clicked() {
        match dash.set_tip_goal(&dash.tip_goal.title.clone(), tip_target) {
            Ok(()) => dash.note = "Tip goal saved.".into(),
            Err(err) => dash.note = err,
        }
    }
    if ui.button("Reset tip progress").clicked() {
        dash.reset_tip_goal();
    }
    goal_bar(ui, &dash.tip_goal, rgb(PRIMARY));
    ui.add_space(8.0);
    ui.label(egui::RichText::new("FOLLOWER GOAL").color(rgb(SECONDARY)).small());
    ui.text_edit_singleline(&mut dash.follow_goal.title);
    let mut follow_target = dash.follow_goal.target;
    ui.add(egui::DragValue::new(&mut follow_target).speed(1.0).range(0.0..=1_000_000.0));
    if ui.button("Save follower goal").clicked() {
        match dash.set_follow_goal(&dash.follow_goal.title.clone(), follow_target) {
            Ok(()) => dash.note = "Follower goal saved.".into(),
            Err(err) => dash.note = err,
        }
    }
    if ui.button("Reset follower progress").clicked() {
        dash.reset_follow_goal();
    }
    goal_bar(ui, &dash.follow_goal, rgb(SECONDARY));
}

fn draw_media(ui: &mut egui::Ui, dash: &mut ObstDash) {
    ui.checkbox(&mut dash.media.require_approval, "Require approval");
    ui.horizontal(|ui| {
        ui.label("From");
        ui.text_edit_singleline(&mut dash.media_from);
    });
    ui.horizontal(|ui| {
        ui.label("Link");
        ui.text_edit_singleline(&mut dash.media_url);
    });
    if ui.button("Add to queue").clicked() {
        match dash.submit_media(&dash.media_url.clone(), &dash.media_from.clone()) {
            Ok(()) => {
                dash.note = "Media request queued.".into();
                dash.media_url.clear();
            }
            Err(err) => dash.note = err,
        }
    }
    ui.horizontal(|ui| {
        if dash.media.paused {
            if ui.button("Resume").clicked() {
                dash.set_media_paused(false);
            }
        } else if ui.button("Pause").clicked() {
            dash.set_media_paused(true);
        }
        if ui.button("Skip").clicked() {
            dash.skip_media();
        }
        let mut volume = dash.media.volume as i32;
        if ui.add(egui::Slider::new(&mut volume, 0..=100).text("Volume")).changed() {
            dash.set_media_volume(volume as u8);
        }
    });
    let rows = dash.media.queue.clone();
    for item in rows {
        ui.horizontal(|ui| {
            ui.label(
                egui::RichText::new(format!("{:?}  {}  {}", item.status, item.from, item.url))
                    .color(rgb(TEXT))
                    .small(),
            );
            if item.status == MediaStatus::Pending {
                if ui.small_button("Approve").clicked() {
                    dash.approve_media(&item.id);
                }
                if ui.small_button("Deny").clicked() {
                    dash.deny_media(&item.id);
                }
            }
        });
    }
}

fn draw_activity(ui: &mut egui::Ui, dash: &mut ObstDash) {
    ui.horizontal_wrapped(|ui| {
        for (id, label) in [
            ("all", "All"),
            ("tip", "Tips"),
            ("follow", "Follows"),
            ("sub", "Subs"),
            ("media", "Media"),
            ("raid", "Raids"),
        ] {
            if ui.selectable_label(dash.filter == id, label).clicked() {
                dash.filter = id.into();
            }
        }
    });
    let rows: Vec<ActivityItem> = dash.filtered_activity().into_iter().cloned().collect();
    if rows.is_empty() {
        ui.label(egui::RichText::new("No activity yet.").color(rgb(MUTED)));
    }
    for row in rows {
        ui.horizontal(|ui| {
            ui.label(
                egui::RichText::new(format!("{}  {}  {}", row.platform, row.who, row.text))
                    .color(rgb(TEXT))
                    .small(),
            );
            if !row.alert_id.is_empty() && ui.small_button("Replay").clicked() {
                dash.replay(&row.alert_id, ObstDash::now_ms());
            }
        });
    }
}

fn overlay_layout_ids() -> [&'static str; 5] {
    ["alerts", "chat", "goal", "media", "recent"]
}

fn overlay_layout_label(id: &str) -> &'static str {
    match id {
        "alerts" => "Alerts",
        "chat" => "Chat",
        "goal" => "Goal",
        "media" => "Media",
        "recent" => "Recent",
        _ => "Overlay",
    }
}

fn overlay_layout_fill(id: &str) -> egui::Color32 {
    if id == "media" {
        rgb(RAISED)
    } else {
        rgb(CHARCOAL)
    }
}

pub fn overlay_mini_rect(
    canvas: egui::Rect,
    pos: OverlayPos,
    size: (f32, f32),
) -> egui::Rect {
    let sx = canvas.width() / CANVAS_W as f32;
    let sy = canvas.height() / CANVAS_H as f32;
    egui::Rect::from_min_size(
        egui::pos2(canvas.left() + pos.x * sx, canvas.top() + pos.y * sy),
        egui::vec2(size.0 * sx, size.1 * sy),
    )
}

pub fn overlay_mini_to_canvas(canvas: egui::Rect, px: f32, py: f32) -> (f32, f32) {
    let sx = CANVAS_W as f32 / canvas.width().max(1.0);
    let sy = CANVAS_H as f32 / canvas.height().max(1.0);
    ((px - canvas.left()) * sx, (py - canvas.top()) * sy)
}

fn draw_overlay(
    ui: &mut egui::Ui,
    dash: &mut ObstDash,
    overlay_pos: &mut OverlayPositions,
    recent_rows: usize,
) {
    ui.horizontal(|ui| {
        ui.vertical(|ui| {
            ui.set_min_width(168.0);
            let mut hidden = dash.overlay.hidden;
            if ui.checkbox(&mut hidden, "Hide overlay").changed() {
                dash.set_overlay_hidden(hidden);
            }
            let widgets = dash.overlay.widgets.clone();
            for widget in widgets {
                let mut on = widget.on;
                if ui.checkbox(&mut on, &widget.label).changed() {
                    dash.set_widget(&widget.id, on);
                }
            }
            ui.horizontal(|ui| {
                if dash.overlay.paused {
                    if ui.button("Play held alerts").clicked() {
                        dash.resume_alerts(true, ObstDash::now_ms());
                    }
                    if ui.button("Discard held alerts").clicked() {
                        dash.resume_alerts(false, ObstDash::now_ms());
                    }
                } else if ui.button("Pause alerts").clicked() {
                    dash.pause_alerts();
                }
                if ui.button("Skip current alert").clicked() {
                    dash.skip(ObstDash::now_ms());
                }
            });
        });
        ui.add_space(10.0);
        ui.vertical(|ui| {
            let avail_w = ui.available_width().max(160.0);
            let mut w = avail_w;
            let mut h = w * 9.0 / 16.0;
            if h > 220.0 {
                h = 220.0;
                w = h * 16.0 / 9.0;
            }
            let (response, painter) =
                ui.allocate_painter(egui::vec2(w, h), egui::Sense::click_and_drag());
            let canvas = response.rect;
            painter.rect_filled(canvas, 0.0, rgb(OBSIDIAN));
            painter.rect_stroke(
                canvas,
                0.0,
                egui::Stroke::new(1.0, rgb(BORDER)),
                egui::StrokeKind::Inside,
            );
            let enabled: Vec<String> = overlay_layout_ids()
                .into_iter()
                .filter(|id| dash.widget_on(id))
                .map(|id| id.to_string())
                .collect();
            if response.drag_started() {
                if let Some(pos) = response.interact_pointer_pos() {
                    let (cx, cy) = overlay_mini_to_canvas(canvas, pos.x, pos.y);
                    let mut hit = None;
                    for id in enabled.iter().rev() {
                        let size = overlay_box_size(id, recent_rows);
                        let origin = clamp_overlay_pos(
                            overlay_pos.get(id).x,
                            overlay_pos.get(id).y,
                            size.0,
                            size.1,
                        );
                        if cx >= origin.x
                            && cy >= origin.y
                            && cx <= origin.x + size.0
                            && cy <= origin.y + size.1
                        {
                            hit = Some((id.clone(), cx - origin.x, cy - origin.y));
                            break;
                        }
                    }
                    dash.overlay_drag = hit.map(|(id, grab_dx, grab_dy)| OverlayLayoutDrag {
                        id,
                        grab_dx,
                        grab_dy,
                    });
                }
            }
            if let Some(drag) = dash.overlay_drag.clone() {
                if let Some(pos) = response.interact_pointer_pos() {
                    let (cx, cy) = overlay_mini_to_canvas(canvas, pos.x, pos.y);
                    let size = overlay_box_size(&drag.id, recent_rows);
                    overlay_pos.set(
                        &drag.id,
                        clamp_overlay_pos(cx - drag.grab_dx, cy - drag.grab_dy, size.0, size.1),
                    );
                }
            }
            if response.drag_stopped() {
                if dash.overlay_drag.take().is_some() {
                    dash.overlay_layout_save = true;
                }
            }
            let hover = response.hover_pos();
            let dragging = dash.overlay_drag.as_ref().map(|drag| drag.id.as_str());
            for id in &enabled {
                let size = overlay_box_size(id, recent_rows);
                let origin = clamp_overlay_pos(
                    overlay_pos.get(id).x,
                    overlay_pos.get(id).y,
                    size.0,
                    size.1,
                );
                let rect = overlay_mini_rect(canvas, origin, size);
                painter.rect_filled(rect, 0.0, overlay_layout_fill(id));
                let hovered = hover.is_some_and(|pos| rect.contains(pos));
                let active = hovered || dragging == Some(id.as_str());
                painter.rect_stroke(
                    rect,
                    0.0,
                    egui::Stroke::new(
                        1.0,
                        if active {
                            rgb(PRIMARY)
                        } else {
                            rgb(BORDER)
                        },
                    ),
                    egui::StrokeKind::Inside,
                );
                painter.text(
                    rect.center(),
                    egui::Align2::CENTER_CENTER,
                    overlay_layout_label(id),
                    egui::FontId::proportional(11.0),
                    rgb(TEXT),
                );
            }
            if ui.small_button("Reset positions").clicked() {
                *overlay_pos = OverlayPositions::default();
                dash.overlay_drag = None;
                dash.overlay_layout_save = true;
            }
        });
    });
}

fn combo(ui: &mut egui::Ui, label: &str, value: &mut String, options: &[(&str, &str)]) {
    ui.horizontal(|ui| {
        ui.label(label);
        egui::ComboBox::from_id_salt(label)
            .selected_text(
                options
                    .iter()
                    .find(|(key, _)| *key == value)
                    .map(|(_, name)| *name)
                    .unwrap_or(value.as_str()),
            )
            .show_ui(ui, |ui| {
                for (key, name) in options {
                    ui.selectable_value(value, (*key).to_string(), *name);
                }
            });
    });
}

fn style_event(event: &AlertEvent) -> StyleEvent {
    StyleEvent {
        event_type: event.kind.as_str().into(),
        platform: event.platform.clone(),
        amount: event.amount,
        bits: event.bits,
    }
}

fn goal_bar(ui: &mut egui::Ui, goal: &Goal, fill: egui::Color32) {
    if goal.target <= 0.0 {
        ui.label(egui::RichText::new(format!("{} is off.", goal.title)).color(rgb(MUTED)).small());
        return;
    }
    ui.label(egui::RichText::new(goal.line()).color(rgb(TEXT)).small());
    let width = ui.available_width().max(40.0);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, 10.0), egui::Sense::hover());
    ui.painter().rect_filled(rect, 4.0, rgb(RAISED));
    let mut filled = rect;
    filled.set_width(rect.width() * goal.pct());
    ui.painter().rect_filled(filled, 4.0, fill);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tip(amount: f64, test: bool) -> AlertEvent {
        AlertEvent {
            id: String::new(),
            kind: AlertKind::Tip,
            platform: "stripe".into(),
            name: "Ada".into(),
            amount,
            currency: "USD".into(),
            message: "hi".into(),
            count: 1,
            bits: 0,
            is_test: test,
            ts_ms: 0,
        }
    }

    #[test]
    fn dashboard_tabs_draw_inside_a_short_dock() {
        let ctx = egui::Context::default();
        let mut dash = ObstDash::default();
        for section in [
            DashSection::Live,
            DashSection::Alerts,
            DashSection::Goals,
            DashSection::Media,
            DashSection::Activity,
            DashSection::Overlay,
        ] {
            dash.section = section;
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        egui::vec2(280.0, 96.0),
                    )),
                    ..Default::default()
                },
                |ui| {
                    draw_panel(
                        ui,
                        &mut dash,
                        false,
                        false,
                        "Scene",
                        "Title",
                        &[],
                        &[],
                        0,
                        "00:00:00",
                        &mut crate::model::OverlayPositions::default(),
                        0,
                        &mut AlertStyle::default(),
                    );
                },
            );
            output.textures_delta.clear();
        }
    }

    #[test]
    fn overlay_mini_canvas_maps_1280x720_boxes() {
        let canvas = egui::Rect::from_min_size(egui::pos2(10.0, 20.0), egui::vec2(640.0, 360.0));
        let rect = overlay_mini_rect(canvas, OverlayPos::new(280.0, 640.0), (720.0, 60.0));
        assert!((rect.left() - 150.0).abs() < 0.01);
        assert!((rect.top() - 340.0).abs() < 0.01);
        assert!((rect.width() - 360.0).abs() < 0.01);
        assert!((rect.height() - 30.0).abs() < 0.01);
        let (cx, cy) = overlay_mini_to_canvas(canvas, 150.0, 340.0);
        assert!((cx - 280.0).abs() < 0.01);
        assert!((cy - 640.0).abs() < 0.01);
        let clamped = clamp_overlay_pos(cx, cy, 720.0, 60.0);
        assert_eq!(clamped, OverlayPos::new(280.0, 640.0));
    }

    #[test]
    fn dankos_palette_has_no_kick_lime_pink_or_gold() {
        assert_eq!(PRIMARY, [0x3C, 0xC8, 0xD2]);
        assert_eq!(OBSIDIAN, [0x07, 0x07, 0x08]);
        assert_ne!(PRIMARY, [0x53, 0xFC, 0x18]);
        assert_ne!(SECONDARY, [0xFF, 0x69, 0xB4]);
        assert_ne!(AMBER, [0xD4, 0xA0, 0x17]);
    }

    #[test]
    fn test_tips_do_not_move_the_tip_goal() {
        let mut dash = ObstDash::default();
        dash.set_tip_goal("Tips", 20.0).unwrap();
        dash.enqueue(tip(5.0, true), 1_000);
        assert_eq!(dash.tip_goal.current, 0.0);
        dash.enqueue(tip(5.0, false), 2_000);
        assert_eq!(dash.tip_goal.current, 5.0);
    }

    #[test]
    fn follows_move_the_follower_goal() {
        let mut dash = ObstDash::default();
        dash.set_follow_goal("Follows", 10.0).unwrap();
        dash.enqueue(
            AlertEvent {
                id: String::new(),
                kind: AlertKind::Follow,
                platform: "kick".into(),
                name: "Bo".into(),
                amount: 0.0,
                currency: String::new(),
                message: String::new(),
                count: 1,
                bits: 0,
                is_test: false,
                ts_ms: 0,
            },
            1_000,
        );
        assert_eq!(dash.follow_goal.current, 1.0);
    }

    #[test]
    fn pause_holds_alerts_until_resume() {
        let mut dash = ObstDash::default();
        dash.hold_ms = 1000;
        dash.alert_style.duration_ms = 2000;
        dash.enqueue(tip(1.0, true), 1_000);
        dash.pause_alerts();
        dash.enqueue(tip(2.0, true), 1_100);
        dash.tick(5_000);
        assert!(dash.current.is_none());
        assert_eq!(dash.held.len(), 2);
        dash.resume_alerts(true, 5_000);
        assert!(dash.current.is_some());
        assert_eq!(dash.queue.len(), 1);
    }

    #[test]
    fn skip_advances_the_queue() {
        let mut dash = ObstDash::default();
        dash.hold_ms = 10_000;
        dash.enqueue(tip(1.0, true), 1_000);
        dash.enqueue(tip(2.0, true), 1_100);
        assert_eq!(dash.current.as_ref().unwrap().amount, 1.0);
        dash.skip(1_200);
        assert_eq!(dash.current.as_ref().unwrap().amount, 2.0);
    }

    #[test]
    fn youtube_and_twitch_clips_parse() {
        let yt = parse_media_url("https://www.youtube.com/watch?v=dQw4w9wgGcQ&t=12s").unwrap();
        assert_eq!(yt.kind, "youtube");
        assert_eq!(yt.id, "dQw4w9wgGcQ");
        assert_eq!(yt.start, 12);
        let clip = parse_media_url("https://clips.twitch.tv/NiceClipName").unwrap();
        assert_eq!(clip.kind, "twitch_clip");
        assert!(parse_media_url("https://example.com/video").is_err());
        assert!(parse_media_url("http://youtu.be/dQw4w9wgGcQ").is_err());
    }

    #[test]
    fn media_queue_waits_for_approval() {
        let mut dash = ObstDash::default();
        dash.submit_media("https://youtu.be/dQw4w9wgGcQ", "Ada").unwrap();
        assert_eq!(dash.media.queue[0].status, MediaStatus::Pending);
        assert!(dash.playing_media().is_none());
        let id = dash.media.queue[0].id.clone();
        dash.approve_media(&id);
        assert_eq!(dash.playing_media().unwrap().media_id, "dQw4w9wgGcQ");
        dash.skip_media();
        assert!(dash.playing_media().is_none());
    }

    #[test]
    fn activity_feed_keeps_stream_events_and_drops_chat() {
        let mut dash = ObstDash::default();
        dash.activity.push(ActivityItem {
            id: "c1".into(),
            kind: "chat".into(),
            platform: "Kick".into(),
            who: "cam".into(),
            text: "hello".into(),
            ts_ms: 1_000,
            alert_id: String::new(),
        });
        dash.enqueue(tip(3.0, false), 2_000);
        dash.enqueue(
            AlertEvent {
                id: String::new(),
                kind: AlertKind::Raid,
                platform: "twitch".into(),
                name: "Bo".into(),
                amount: 0.0,
                currency: String::new(),
                message: String::new(),
                count: 12,
                bits: 0,
                is_test: false,
                ts_ms: 0,
            },
            3_000,
        );
        assert!(dash.activity.iter().any(|row| row.kind == "chat"));
        assert_eq!(dash.filtered_activity().len(), 2);
        assert!(dash.filtered_activity().iter().all(|row| row.kind != "chat"));
        dash.filter = "tip".into();
        assert_eq!(dash.filtered_activity().len(), 1);
        dash.filter = "raid".into();
        assert_eq!(dash.filtered_activity().len(), 1);
        assert!(!dash.filtered_activity()[0].alert_id.is_empty());
    }

    #[test]
    fn overlay_hide_clears_the_studio_banner() {
        let mut dash = ObstDash::default();
        dash.set_widget("alerts", true);
        dash.enqueue(tip(4.0, true), 1_000);
        let mut studio = Studio::default();
        dash.apply_to_studio(&mut studio);
        assert!(!studio.alert_banner.is_empty());
        dash.set_overlay_hidden(true);
        dash.apply_to_studio(&mut studio);
        assert!(studio.alert_banner.is_empty());
        assert!(studio.dash_paint.hidden);
    }

    #[test]
    fn persist_roundtrip_keeps_goals_and_queue() {
        let mut dash = ObstDash::default();
        dash.set_tip_goal("Pizza", 50.0).unwrap();
        dash.enqueue(tip(7.5, false), 1_000);
        dash.submit_media("https://www.youtube.com/watch?v=dQw4w9wgGcQ", "Bo")
            .unwrap();
        let json = serde_json::to_string(&dash).unwrap();
        let loaded: ObstDash = serde_json::from_str(&json).unwrap();
        assert_eq!(loaded.tip_goal.title, "Pizza");
        assert_eq!(loaded.tip_goal.current, 7.5);
        assert_eq!(loaded.media.queue.len(), 1);
        assert_eq!(loaded.history.len(), 1);
        assert!(loaded.alert_kinds.tip);
    }

    #[test]
    fn disabled_alert_kinds_stay_out_of_the_live_queue() {
        let mut dash = ObstDash::default();
        dash.alert_kinds.set(AlertKind::Tip, false);
        dash.enqueue(tip(4.0, false), 1_000);
        assert!(dash.current.is_none());
        assert!(dash.queue.is_empty());
        assert_eq!(dash.history.len(), 1);
        assert_eq!(dash.tip_goal.current, 4.0);
        dash.alert_kinds.set(AlertKind::Tip, true);
        dash.enqueue(tip(2.0, false), 1_100);
        assert_eq!(dash.current.as_ref().unwrap().amount, 2.0);
        dash.clear_alerts();
        assert!(dash.current.is_none());
        assert!(dash.queue.is_empty());
        assert!(dash.held.is_empty());
    }

    #[test]
    fn older_dash_json_enables_every_alert_kind() {
        let loaded: ObstDash = serde_json::from_str(
            r#"{"alerts_enabled":true,"hold_ms":6000,"queue":[],"current":null,"current_until_ms":0,"held":[],"history":[],"tip_goal":{"title":"Tip goal","target":0.0,"current":0.0,"currency":"USD"},"follow_goal":{"title":"Follower goal","target":0.0,"current":0.0,"currency":""},"media":{"require_approval":true,"paused":false,"volume":80,"queue":[]},"activity":[],"overlay":{"hidden":false,"widgets":[],"paused":false},"chat_seen":0}"#,
        )
        .unwrap();
        assert!(loaded.alerts_enabled);
        for kind in AlertKind::all() {
            assert!(loaded.alert_kinds.enabled(*kind));
        }
    }
}
