//! One H.264 encode shared by every destination.
//! CBR: target, max rate, and buffer are the same number.
//! NVENC is preferred, then VAAPI, then libx264 when software encode is allowed.

use std::process::Command;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EncodeProfile {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub kbps: u32,
    pub keyframe_sec: u32,
    pub b_frames: u32,
    pub audio_kbps: u32,
    pub encoder: String,
}

impl EncodeProfile {
    pub fn from_studio(size: &str, fps: u32, kbps: u32, rumble_solo: bool, software: bool) -> Self {
        let (width, height) = if size == "1080p" { (1920, 1080) } else { (1280, 720) };
        let fps = if fps == 60 { 60 } else { 30 };
        Self {
            width,
            height,
            fps,
            kbps: kbps.max(500),
            keyframe_sec: 2,
            b_frames: if rumble_solo { 0 } else { 2 },
            audio_kbps: if rumble_solo { 128 } else { 160 },
            encoder: pick_encoder(software),
        }
    }

    pub fn gop(&self) -> u32 {
        (self.fps * self.keyframe_sec).max(1)
    }
}

pub fn ffmpeg_bin() -> String {
    std::env::var("OBST_FFMPEG").unwrap_or_else(|_| "ffmpeg".into())
}

/// An older profile turned software encode on by default. Prefer NVENC or VAAPI
/// when one opens, unless the user has explicitly chosen the software toggle.
pub fn prefer_hardware(studio: &mut crate::model::Studio) {
    if studio.software_encode_explicit || !studio.software_encode {
        return;
    }
    if encoder_opens("h264_nvenc") || encoder_opens("h264_vaapi") {
        studio.software_encode = false;
    }
}

pub fn pick_encoder(software: bool) -> String {
    if !software {
        if encoder_opens("h264_nvenc") {
            return "h264_nvenc".into();
        }
        if encoder_opens("h264_vaapi") {
            return "h264_vaapi".into();
        }
    }
    "libx264".into()
}

/// Listed in ffmpeg is not enough. The encoder has to open a short encode.
pub fn encoder_opens(name: &str) -> bool {
    let mut args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "lavfi".into(),
        "-i".into(),
        "color=c=black:s=320x240:r=30".into(),
        "-t".into(),
        "0.2".into(),
    ];
    if name == "h264_vaapi" {
        let Some(device) = dri_device() else { return false };
        args.extend(["-vaapi_device".into(), device, "-vf".into(), "format=nv12,hwupload".into()]);
    }
    args.extend(["-c:v".into(), name.into(), "-f".into(), "null".into(), "-".into()]);
    Command::new(ffmpeg_bin())
        .args(&args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn dri_device() -> Option<String> {
    let name = std::fs::read_dir("/dev/dri").ok()?.flatten().find(|e| {
        e.file_name().to_string_lossy().starts_with("renderD")
    })?;
    Some(format!("/dev/dri/{}", name.file_name().to_string_lossy()))
}

pub fn encoder_report(software: bool) -> String {
    let chosen = pick_encoder(software);
    let nvenc = if encoder_opens("h264_nvenc") { "opens" } else { "did not open" };
    let vaapi = if encoder_opens("h264_vaapi") { "opens" } else { "did not open" };
    format!("using {chosen}; NVENC {nvenc}; VAAPI {vaapi}")
}

/// Arguments for the single program encode. Raw RGBA frames arrive on stdin.
/// Output is MPEG-TS on stdout so the relay can copy bytes without a second encode.
pub fn encode_args(profile: &EncodeProfile) -> Vec<String> {
    encode_args_audio(profile, "pipe:3")
}

pub fn encode_args_audio(profile: &EncodeProfile, audio_input: &str) -> Vec<String> {
    let gop = profile.gop().to_string();
    let rate = format!("{}k", profile.kbps);
    let mut args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "-s".into(),
        format!("{}x{}", crate::CANVAS_W, crate::CANVAS_H),
        "-framerate".into(),
        profile.fps.to_string(),
        "-r".into(),
        profile.fps.to_string(),
        "-i".into(),
        "pipe:0".into(),
        "-f".into(),
        "s16le".into(),
        "-ar".into(),
        "48000".into(),
        "-ac".into(),
        "2".into(),
        "-i".into(),
        audio_input.into(),
        "-map".into(),
        "0:v".into(),
        "-map".into(),
        "1:a".into(),
    ];
    if profile.width != crate::CANVAS_W || profile.height != crate::CANVAS_H {
        args.extend(["-vf".into(), format!("scale={}:{}", profile.width, profile.height)]);
    }
    match profile.encoder.as_str() {
        "h264_nvenc" => {
            // p4 + low latency is the live preset. No B-frames, so the encoder
            // does not hold frames back while a game is running.
            args.extend([
                "-c:v".into(), "h264_nvenc".into(),
                "-preset".into(), "p4".into(),
                "-tune".into(), "ll".into(),
                "-rc".into(), "cbr".into(),
                "-zerolatency".into(), "1".into(),
                "-delay".into(), "0".into(),
                "-profile:v".into(), "high".into(),
                "-bf".into(), "0".into(),
                "-pix_fmt".into(), "yuv420p".into(),
            ]);
        }
        "h264_vaapi" => {
            args.extend([
                "-vf".into(), "format=nv12,hwupload".into(),
                "-c:v".into(), "h264_vaapi".into(),
                "-profile".into(), "high".into(),
                "-bf".into(), profile.b_frames.to_string(),
            ]);
        }
        _ => {
            args.extend([
                "-c:v".into(), "libx264".into(),
                "-preset".into(), "veryfast".into(),
                "-tune".into(), "zerolatency".into(),
                "-profile:v".into(), "high".into(),
                "-bf".into(), profile.b_frames.to_string(),
                "-pix_fmt".into(), "yuv420p".into(),
                "-x264-params".into(),
                format!("nal-hrd=cbr:force-cfr=1:scenecut=0:keyint={gop}:min-keyint={gop}:bframes={}", profile.b_frames),
            ]);
        }
    }
    args.extend([
        "-b:v".into(), rate.clone(),
        "-maxrate".into(), rate.clone(),
        "-bufsize".into(), rate,
        "-g".into(), gop.clone(),
        "-keyint_min".into(), gop,
        "-c:a".into(), "aac".into(),
        "-b:a".into(), format!("{}k", profile.audio_kbps),
        "-ar".into(), "48000".into(),
        "-ac".into(), "2".into(),
        "-r".into(), profile.fps.to_string(),
        "-fps_mode".into(), "cfr".into(),
        "-enc_time_base:v".into(), format!("1/{}", profile.fps),
        "-f".into(), "mpegts".into(),
        "pipe:1".into(),
    ]);
    args
}

/// A destination copy is a remux of the one encode. Never a second encoder.
/// The FLV bytes go to stdout. The RTMP URL and stream key stay out of these arguments.
pub fn remux_args() -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-probesize".into(),
        "100000".into(),
        "-analyzeduration".into(),
        "0".into(),
        "-f".into(),
        "mpegts".into(),
        "-i".into(),
        "pipe:0".into(),
        "-c".into(),
        "copy".into(),
        "-flush_packets".into(),
        "1".into(),
        "-f".into(),
        "flv".into(),
        "pipe:1".into(),
    ]
}

pub fn record_args(path: &str) -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-probesize".into(),
        "100000".into(),
        "-analyzeduration".into(),
        "0".into(),
        "-fflags".into(),
        "+genpts".into(),
        "-f".into(),
        "mpegts".into(),
        "-i".into(),
        "pipe:0".into(),
        "-c".into(),
        "copy".into(),
        "-f".into(),
        "matroska".into(),
        path.into(),
    ]
}

pub fn recording_name(now: chrono::DateTime<chrono::Local>) -> String {
    now.format("OffBrand-%Y%m%d-%H%M%S.mkv").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_encode_is_cbr_and_copies_are_remux() {
        let p = EncodeProfile::from_studio("720p", 30, 2500, false, true);
        let args = encode_args(&p);
        let joined = args.join(" ");
        assert!(joined.contains("-c:v libx264"));
        assert!(joined.contains("-b:v 2500k"));
        assert!(joined.contains("-maxrate 2500k"));
        assert!(joined.contains("-bufsize 2500k"));
        assert!(joined.contains("-r 30"));
        assert!(!joined.contains("-r 60"));
        assert!(joined.contains("-fps_mode cfr"));
        assert!(joined.contains("-f mpegts"));
        let remux = remux_args().join(" ");
        assert!(remux.contains("-c copy"));
        assert!(remux.contains("-f flv"));
        assert!(!remux.contains("rtmp"));
        assert!(!remux.contains("libx264"));
        assert!(!remux.contains("nvenc"));
    }

    #[test]
    fn nvenc_live_args_use_the_low_latency_preset() {
        let mut profile = EncodeProfile::from_studio("720p", 30, 2500, false, false);
        profile.encoder = "h264_nvenc".into();
        let joined = encode_args(&profile).join(" ");
        assert!(joined.contains("-c:v h264_nvenc"));
        assert!(joined.contains("-preset p4"));
        assert!(joined.contains("-tune ll"));
        assert!(joined.contains("-zerolatency 1"));
        assert!(joined.contains("-bf 0"));
        assert!(!joined.contains("libx264"));
    }

    #[test]
    fn a_new_profile_prefers_hardware_encode() {
        let studio = crate::model::Studio::default();
        assert!(!studio.software_encode);
        assert!(!studio.software_encode_explicit);
    }

    #[test]
    fn an_explicit_software_choice_is_left_alone() {
        let mut studio = crate::model::Studio::default();
        studio.software_encode = true;
        studio.software_encode_explicit = true;
        prefer_hardware(&mut studio);
        assert!(studio.software_encode);
    }

    #[test]
    fn rumble_solo_drops_b_frames_and_audio_rate() {
        let p = EncodeProfile::from_studio("1080p", 60, 6000, true, true);
        assert_eq!(p.b_frames, 0);
        assert_eq!(p.audio_kbps, 128);
        assert_eq!(p.width, 1920);
        assert_eq!(p.fps, 60);
    }

    #[test]
    fn recording_name_matches_current_app() {
        let t = chrono::Local::now();
        let name = recording_name(t);
        assert!(name.starts_with("OffBrand-"));
        assert!(name.ends_with(".mkv"));
    }
}
