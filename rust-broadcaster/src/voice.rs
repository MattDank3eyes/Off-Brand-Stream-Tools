//! Local voice commands. Wake-phrase matching, built-in studio actions, and
//! safety gating live here so they can be tested without a microphone.

use serde::{Deserialize, Serialize};

pub const DEFAULT_WAKE: &str = "hey studio";
pub const CONFIRM_WINDOW_SECS: u64 = 8;
pub const WAKE_HOLD_SECS: u64 = 8;
pub const MAX_EVENTS: usize = 32;

pub const BUILTIN_COMMANDS: &[&str] = &[
    "clip it",
    "switch to <scene>",
    "mute mic",
    "unmute mic",
    "start recording",
    "stop recording",
    "start streaming",
    "stop streaming",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceEvent {
    pub seq: u64,
    pub kind: String,
    pub text: String,
    pub command: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
    Clip,
    SwitchScene(String),
    MuteMic,
    UnmuteMic,
    StartRecording,
    StopRecording,
    StartStreaming,
    StopStreaming,
    Confirm,
    Custom(String),
    None,
}

impl Intent {
    pub fn command_name(&self) -> &'static str {
        match self {
            Self::Clip => "clip",
            Self::SwitchScene(_) => "switch_scene",
            Self::MuteMic => "mute_mic",
            Self::UnmuteMic => "unmute_mic",
            Self::StartRecording => "start_recording",
            Self::StopRecording => "stop_recording",
            Self::StartStreaming => "start_streaming",
            Self::StopStreaming => "stop_streaming",
            Self::Confirm => "confirm",
            Self::Custom(_) => "custom",
            Self::None => "",
        }
    }

    pub fn is_stream_control(&self) -> bool {
        matches!(self, Self::StartStreaming | Self::StopStreaming)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseResult {
    pub intent: Intent,
    pub wake_matched: bool,
    pub remainder: String,
    pub transcript: String,
}

pub fn default_wake_phrase() -> String {
    DEFAULT_WAKE.into()
}

pub fn normalize(text: &str) -> String {
    let mut out = String::new();
    let mut space = true;
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            space = false;
        } else if !space {
            out.push(' ');
            space = true;
        }
    }
    out.trim().to_string()
}

pub fn wake_matched(transcript: &str, wake: &str) -> bool {
    let text = normalize(transcript);
    let wake = normalize(wake);
    if wake.is_empty() {
        return false;
    }
    text == wake || text.starts_with(&format!("{wake} "))
}

pub fn strip_wake<'a>(transcript: &'a str, wake: &str) -> Option<String> {
    let text = normalize(transcript);
    let wake = normalize(wake);
    if wake.is_empty() {
        return None;
    }
    if text == wake {
        return Some(String::new());
    }
    text.strip_prefix(&format!("{wake} "))
        .map(|rest| rest.to_string())
}

pub fn parse_intent(text: &str, scenes: &[String]) -> Intent {
    let text = normalize(text);
    if text.is_empty() {
        return Intent::None;
    }
    if matches_any(&text, &["confirm", "yes confirm", "confirm that", "do it"]) {
        return Intent::Confirm;
    }
    if matches_any(
        &text,
        &[
            "clip it",
            "clip that",
            "save clip",
            "save a clip",
            "save the clip",
            "clip",
        ],
    ) {
        return Intent::Clip;
    }
    if matches_any(&text, &["mute mic", "mute the mic", "mute microphone", "mic mute"]) {
        return Intent::MuteMic;
    }
    if matches_any(
        &text,
        &[
            "unmute mic",
            "unmute the mic",
            "unmute microphone",
            "mic unmute",
        ],
    ) {
        return Intent::UnmuteMic;
    }
    if matches_any(
        &text,
        &["start recording", "start the recording", "begin recording"],
    ) {
        return Intent::StartRecording;
    }
    if matches_any(
        &text,
        &["stop recording", "stop the recording", "end recording"],
    ) {
        return Intent::StopRecording;
    }
    if matches_any(
        &text,
        &[
            "start streaming",
            "start the stream",
            "start stream",
            "go live",
        ],
    ) {
        return Intent::StartStreaming;
    }
    if matches_any(
        &text,
        &[
            "stop streaming",
            "stop the stream",
            "stop stream",
            "end stream",
            "end streaming",
        ],
    ) {
        return Intent::StopStreaming;
    }
    if let Some(scene) = scene_from_switch(&text, scenes) {
        return Intent::SwitchScene(scene);
    }
    Intent::Custom(text)
}

fn matches_any(text: &str, phrases: &[&str]) -> bool {
    phrases.iter().any(|phrase| text == *phrase)
}

fn scene_from_switch(text: &str, scenes: &[String]) -> Option<String> {
    let rest = text
        .strip_prefix("switch to ")
        .or_else(|| text.strip_prefix("switch "))
        .or_else(|| text.strip_prefix("go to "))
        .or_else(|| text.strip_prefix("change to "))
        .or_else(|| text.strip_prefix("change scene to "))?;
    let rest = rest.strip_prefix("scene ").unwrap_or(rest).trim();
    if rest.is_empty() {
        return None;
    }
    scenes
        .iter()
        .find(|name| normalize(name) == rest)
        .cloned()
        .or_else(|| {
            scenes.iter().find_map(|name| {
                let normalized = normalize(name);
                if rest.contains(&normalized) || normalized.contains(rest) {
                    Some(name.clone())
                } else {
                    None
                }
            })
        })
}

/// Decide whether a transcript should run, wait for wake, or stay a custom bot request.
pub fn interpret(
    transcript: &str,
    wake_phrase: &str,
    wake_enabled: bool,
    hot_phrases: bool,
    wake_armed: bool,
    scenes: &[String],
) -> ParseResult {
    let transcript_norm = normalize(transcript);
    if transcript_norm.is_empty() {
        return ParseResult {
            intent: Intent::None,
            wake_matched: false,
            remainder: String::new(),
            transcript: transcript_norm,
        };
    }
    if wake_enabled {
        if let Some(rest) = strip_wake(&transcript_norm, wake_phrase) {
            let intent = if rest.is_empty() {
                Intent::None
            } else {
                parse_intent(&rest, scenes)
            };
            return ParseResult {
                intent,
                wake_matched: true,
                remainder: rest,
                transcript: transcript_norm,
            };
        }
        if wake_armed {
            return ParseResult {
                intent: parse_intent(&transcript_norm, scenes),
                wake_matched: true,
                remainder: transcript_norm.clone(),
                transcript: transcript_norm,
            };
        }
        if hot_phrases {
            let intent = parse_intent(&transcript_norm, scenes);
            if !matches!(intent, Intent::Custom(_) | Intent::None | Intent::Confirm) {
                return ParseResult {
                    intent,
                    wake_matched: false,
                    remainder: transcript_norm.clone(),
                    transcript: transcript_norm,
                };
            }
        }
        return ParseResult {
            intent: Intent::None,
            wake_matched: false,
            remainder: String::new(),
            transcript: transcript_norm,
        };
    }
    ParseResult {
        intent: parse_intent(&transcript_norm, scenes),
        wake_matched: false,
        remainder: transcript_norm.clone(),
        transcript: transcript_norm,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Gate {
    Run,
    NeedConfirm,
    Confirmed,
    Ignored,
}

pub fn gate_intent(intent: &Intent, allow_stream: bool, pending_stream: Option<&Intent>) -> Gate {
    if matches!(intent, Intent::Confirm) {
        return if pending_stream.is_some() {
            Gate::Confirmed
        } else {
            Gate::Ignored
        };
    }
    if intent.is_stream_control() && !allow_stream {
        return Gate::NeedConfirm;
    }
    if matches!(intent, Intent::None) {
        return Gate::Ignored;
    }
    Gate::Run
}

/// Energy VAD. Silence stays cheap; speech opens a short utterance window.
#[derive(Clone, Debug)]
pub struct Vad {
    speaking: bool,
    voiced_ms: u32,
    silent_ms: u32,
    pub open_db: f32,
    pub close_db: f32,
}

impl Default for Vad {
    fn default() -> Self {
        Self {
            speaking: false,
            voiced_ms: 0,
            silent_ms: 0,
            open_db: -38.0,
            close_db: -44.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VadEvent {
    Silence,
    SpeechStart,
    Speech,
    SpeechEnd,
}

impl Vad {
    pub fn speaking(&self) -> bool {
        self.speaking
    }

    pub fn push(&mut self, rms_db: f32, frame_ms: u32) -> VadEvent {
        if self.speaking {
            if rms_db >= self.close_db {
                self.silent_ms = 0;
                self.voiced_ms = self.voiced_ms.saturating_add(frame_ms);
                VadEvent::Speech
            } else {
                self.silent_ms = self.silent_ms.saturating_add(frame_ms);
                if self.silent_ms >= 450 && self.voiced_ms >= 240 {
                    self.speaking = false;
                    self.voiced_ms = 0;
                    self.silent_ms = 0;
                    VadEvent::SpeechEnd
                } else if self.silent_ms >= 700 {
                    self.speaking = false;
                    self.voiced_ms = 0;
                    self.silent_ms = 0;
                    VadEvent::Silence
                } else {
                    VadEvent::Speech
                }
            }
        } else if rms_db >= self.open_db {
            self.voiced_ms = self.voiced_ms.saturating_add(frame_ms);
            if self.voiced_ms >= 80 {
                self.speaking = true;
                self.silent_ms = 0;
                VadEvent::SpeechStart
            } else {
                VadEvent::Silence
            }
        } else {
            self.voiced_ms = 0;
            VadEvent::Silence
        }
    }
}

pub fn rms_db(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return -120.0;
    }
    let mut sum = 0.0f32;
    for sample in samples {
        sum += sample * sample;
    }
    let rms = (sum / samples.len() as f32).sqrt().max(1.0e-9);
    20.0 * rms.log10()
}

pub fn push_event(events: &mut Vec<VoiceEvent>, seq: &mut u64, kind: &str, text: &str, command: &str) {
    *seq = seq.saturating_add(1);
    events.push(VoiceEvent {
        seq: *seq,
        kind: kind.into(),
        text: text.into(),
        command: command.into(),
    });
    if events.len() > MAX_EVENTS {
        let extra = events.len() - MAX_EVENTS;
        events.drain(0..extra);
    }
}

pub fn events_since(events: &[VoiceEvent], after: u64) -> Vec<VoiceEvent> {
    events.iter().filter(|event| event.seq > after).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scenes() -> Vec<String> {
        vec!["Live".into(), "Camera".into()]
    }

    #[test]
    fn wake_phrase_matches_hey_studio_and_strips_the_command() {
        assert!(wake_matched("Hey Studio, clip it!", "hey studio"));
        assert_eq!(
            strip_wake("hey studio clip it", "hey studio").as_deref(),
            Some("clip it")
        );
        assert!(!wake_matched("clip it", "hey studio"));
        assert!(wake_matched("studio mute mic", "studio"));
    }

    #[test]
    fn parses_built_in_commands_and_scene_names() {
        assert_eq!(parse_intent("clip it", &scenes()), Intent::Clip);
        assert_eq!(
            parse_intent("switch to camera", &scenes()),
            Intent::SwitchScene("Camera".into())
        );
        assert_eq!(parse_intent("mute mic", &scenes()), Intent::MuteMic);
        assert_eq!(parse_intent("unmute the mic", &scenes()), Intent::UnmuteMic);
        assert_eq!(
            parse_intent("start recording", &scenes()),
            Intent::StartRecording
        );
        assert_eq!(
            parse_intent("stop recording", &scenes()),
            Intent::StopRecording
        );
        assert_eq!(
            parse_intent("start streaming", &scenes()),
            Intent::StartStreaming
        );
        assert_eq!(
            parse_intent("stop streaming", &scenes()),
            Intent::StopStreaming
        );
    }

    #[test]
    fn custom_request_after_wake_stays_available_for_a_bot() {
        let parsed = interpret(
            "hey bot, do a postgame interview with the wall",
            "hey bot",
            true,
            true,
            false,
            &scenes(),
        );
        assert!(parsed.wake_matched);
        assert_eq!(
            parsed.intent,
            Intent::Custom("do a postgame interview with the wall".into())
        );
    }

    #[test]
    fn hot_phrase_clip_it_works_without_wake_but_custom_speech_does_not() {
        let clip = interpret("clip it", "hey studio", true, true, false, &scenes());
        assert_eq!(clip.intent, Intent::Clip);
        let chatter = interpret(
            "do a postgame interview with the wall",
            "hey studio",
            true,
            true,
            false,
            &scenes(),
        );
        assert_eq!(chatter.intent, Intent::None);
    }

    #[test]
    fn start_and_stop_stream_need_confirmation_unless_allowed() {
        assert_eq!(
            gate_intent(&Intent::StopStreaming, false, None),
            Gate::NeedConfirm
        );
        assert_eq!(
            gate_intent(&Intent::StartStreaming, false, None),
            Gate::NeedConfirm
        );
        assert_eq!(
            gate_intent(&Intent::Confirm, false, Some(&Intent::StopStreaming)),
            Gate::Confirmed
        );
        assert_eq!(gate_intent(&Intent::StopStreaming, true, None), Gate::Run);
        assert_eq!(gate_intent(&Intent::Clip, false, None), Gate::Run);
        assert_eq!(gate_intent(&Intent::Confirm, false, None), Gate::Ignored);
    }

    #[test]
    fn vad_stays_quiet_on_silence_and_closes_after_speech() {
        let mut vad = Vad::default();
        assert_eq!(vad.push(-60.0, 20), VadEvent::Silence);
        assert!(!vad.speaking());
        for _ in 0..15 {
            vad.push(-20.0, 20);
        }
        assert!(vad.speaking());
        let mut end = VadEvent::Speech;
        for _ in 0..30 {
            end = vad.push(-60.0, 20);
            if end == VadEvent::SpeechEnd {
                break;
            }
        }
        assert_eq!(end, VadEvent::SpeechEnd);
        assert!(!vad.speaking());
    }
}
