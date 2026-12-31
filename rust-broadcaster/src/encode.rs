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
    pub sample_rate: u32,
    pub channels: u32,
    pub downscale: String,
}

pub fn normalize_output_size(size: &str) -> &'static str {
    match size.trim().to_ascii_lowercase().as_str() {
        "1080p" | "1920x1080" | "1920×1080" => "1080p",
        "1440p" | "2k" | "2560x1440" | "2560×1440" => "1440p",
        _ => "720p",
    }
}

pub fn output_pixels(size: &str) -> (u32, u32) {
    match normalize_output_size(size) {
        "1080p" => (1920, 1080),
        "1440p" => (2560, 1440),
        _ => (1280, 720),
    }
}

pub fn normalize_output_fps(fps: u32) -> u32 {
    if fps == 60 {
        60
    } else {
        30
    }
}

pub fn default_video_kbps(size: &str, fps: u32) -> u32 {
    match (normalize_output_size(size), normalize_output_fps(fps)) {
        ("720p", 60) => 4500,
        ("1080p", 30) => 6000,
        ("1080p", 60) => 9000,
        ("1440p", 30) => 12000,
        ("1440p", 60) => 16000,
        _ => 2500,
    }
}

impl EncodeProfile {
    pub fn from_studio(size: &str, fps: u32, kbps: u32, rumble_solo: bool, software: bool) -> Self {
        let (width, height) = output_pixels(size);
        let fps = normalize_output_fps(fps);
        Self {
            width,
            height,
            fps,
            kbps: kbps.max(500),
            keyframe_sec: 2,
            b_frames: if rumble_solo { 0 } else { 2 },
            audio_kbps: if rumble_solo { 128 } else { 160 },
            encoder: pick_encoder(software),
            sample_rate: 48000,
            channels: 2,
            downscale: "bilinear".into(),
        }
    }

    pub fn apply_studio(&mut self, studio: &crate::model::Studio) {
        self.keyframe_sec = studio.keyframe_sec.clamp(1, 10);
        self.sample_rate = if studio.sample_rate == 44100 { 44100 } else { 48000 };
        self.channels = if studio.audio_channels == 1 { 1 } else { 2 };
        self.downscale = if studio.downscale == "lanczos" {
            "lanczos".into()
        } else {
            "bilinear".into()
        };
        self.encoder = pick_encoder_choice(studio.software_encode, &studio.encoder);
    }

    pub fn gop(&self) -> u32 {
        (self.fps * self.keyframe_sec).max(1)
    }
}

pub fn ffmpeg_bin() -> String {
    if let Ok(path) = std::env::var("OBST_FFMPEG") {
        if !path.is_empty() {
            return path;
        }
    }
    if let Ok(appdir) = std::env::var("APPDIR") {
        let bundled = std::path::Path::new(&appdir).join("usr/bin/ffmpeg");
        if bundled.is_file() {
            return bundled.to_string_lossy().into_owned();
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
            if beside.is_file() {
                return beside.to_string_lossy().into_owned();
            }
        }
    }
    "ffmpeg".into()
}

pub fn ffprobe_bin() -> Option<String> {
    if let Ok(appdir) = std::env::var("APPDIR") {
        let bundled = std::path::Path::new(&appdir).join("usr/bin/ffprobe");
        if bundled.is_file() {
            return Some(bundled.to_string_lossy().into_owned());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
            if beside.is_file() {
                return Some(beside.to_string_lossy().into_owned());
            }
        }
    }
    if std::process::Command::new("ffprobe")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
    {
        return Some("ffprobe".into());
    }
    None
}

pub fn video_size(path: &str) -> Result<(u32, u32), String> {
    if let Some(probe) = ffprobe_bin() {
        let output = std::process::Command::new(probe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
                path,
            ])
            .output()
            .map_err(|err| format!("ffprobe failed: {err}"))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut parts = text.trim().split(',');
        let width: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let height: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        if width > 0 && height > 0 {
            return Ok((width, height));
        }
    }
    let output = std::process::Command::new(ffmpeg_bin())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            path,
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "pipe:1",
        ])
        .output()
        .map_err(|err| format!("ffmpeg probe failed: {err}"))?;
    let image = image::load_from_memory(&output.stdout)
        .map_err(|err| format!("Could not read the size of {path}: {err}"))?;
    Ok((image.width(), image.height()))
}

pub fn prefer_hardware(studio: &mut crate::model::Studio) {
    if studio.software_encode_explicit || !studio.software_encode {
        return;
    }
    if encoder_opens("h264_nvenc") || encoder_opens("h264_vaapi") {
        studio.software_encode = false;
    }
}

pub fn pick_encoder(software: bool) -> String {
    pick_encoder_choice(software, "auto")
}

pub fn pick_encoder_choice(software: bool, choice: &str) -> String {
    if software || choice == "libx264" {
        return "libx264".into();
    }
    if choice == "h264_nvenc" && encoder_opens("h264_nvenc") {
        return "h264_nvenc".into();
    }
    if choice == "h264_vaapi" && encoder_opens("h264_vaapi") {
        return "h264_vaapi".into();
    }
    if encoder_opens("h264_nvenc") {
        return "h264_nvenc".into();
    }
    if encoder_opens("h264_vaapi") {
        return "h264_vaapi".into();
    }
    "libx264".into()
}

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

pub fn rgba_to_nv12(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let width = width as usize;
    let height = height as usize;
    let mut out = vec![0u8; width * height + width * height / 2];
    if rgba.len() < width * height * 4 || width == 0 || height == 0 {
        return out;
    }
    let (y_plane, uv_plane) = out.split_at_mut(width * height);
    unsafe {
        let src = rgba.as_ptr();
        let y_ptr = y_plane.as_mut_ptr();
        let uv_ptr = uv_plane.as_mut_ptr();
        for y in 0..height {
            let row = y * width;
            for x in 0..width {
                let i = (row + x) * 4;
                let r = *src.add(i) as i32;
                let g = *src.add(i + 1) as i32;
                let b = *src.add(i + 2) as i32;
                *y_ptr.add(row + x) = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16) as u8;
            }
        }
        let mut uv = 0usize;
        let mut y = 0usize;
        while y < height {
            let row = y * width;
            let mut x = 0usize;
            while x < width {
                let i = (row + x) * 4;
                let r = *src.add(i) as i32;
                let g = *src.add(i + 1) as i32;
                let b = *src.add(i + 2) as i32;
                *uv_ptr.add(uv) = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128) as u8;
                *uv_ptr.add(uv + 1) = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128) as u8;
                uv += 2;
                x += 2;
            }
            y += 2;
        }
    }
    out
}

pub fn encode_args(profile: &EncodeProfile) -> Vec<String> {
    encode_args_with_audio(profile, "pipe:3")
}

pub fn encode_args_with_audio(profile: &EncodeProfile, audio_input: &str) -> Vec<String> {
    let gop = profile.gop().to_string();
    let rate = format!("{}k", profile.kbps);
    let mut args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "nv12".into(),
        "-s".into(),
        format!("{}x{}", profile.width, profile.height),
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
    ];
    if audio_input.starts_with("pipe:") {
        args.extend(["-blocksize".into(), "1920".into()]);
    }
    args.extend([
        "-i".into(),
        audio_input.into(),
        "-map".into(),
        "0:v".into(),
        "-map".into(),
        "1:a".into(),
    ]);
    let mut filters: Vec<String> = Vec::new();
    let _ = &profile.downscale;
    match profile.encoder.as_str() {
        "h264_nvenc" => {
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
            filters.push("format=nv12,hwupload".into());
            args.extend([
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
    if !filters.is_empty() {
        args.extend(["-vf".into(), filters.join(",")]);
    }
    args.extend([
        "-b:v".into(), rate.clone(),
        "-maxrate".into(), rate.clone(),
        "-bufsize".into(), rate,
        "-g".into(), gop.clone(),
        "-keyint_min".into(), gop,
        "-c:a".into(), "aac".into(),
        "-b:a".into(), format!("{}k", profile.audio_kbps),
        "-ar".into(), profile.sample_rate.to_string(),
        "-ac".into(), profile.channels.to_string(),
        "-r".into(), profile.fps.to_string(),
        "-fps_mode".into(), "cfr".into(),
        "-enc_time_base:v".into(), format!("1/{}", profile.fps),
        "-f".into(), "mpegts".into(),
        "pipe:1".into(),
    ]);
    args
}

pub fn encode_direct_args(profile: &EncodeProfile, url: &str) -> Vec<String> {
    let mut args = encode_args(profile);
    if args.len() >= 3 {
        args.truncate(args.len() - 3);
    }
    args.extend([
        "-flush_packets".into(),
        "1".into(),
        "-f".into(),
        "flv".into(),
        url.to_string(),
    ]);
    args
}

pub fn remux_args() -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-probesize".into(),
        "500000".into(),
        "-analyzeduration".into(),
        "500000".into(),
        "-f".into(),
        "mpegts".into(),
        "-i".into(),
        "pipe:0".into(),
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        "0:a:0".into(),
        "-c".into(),
        "copy".into(),
        "-bsf:a".into(),
        "aac_adtstoasc".into(),
        "-flush_packets".into(),
        "1".into(),
        "-f".into(),
        "flv".into(),
        "pipe:1".into(),
    ]
}

pub fn rtmp_copy_args(url: &str) -> Vec<String> {
    let mut args = remux_args();
    if let Some(last) = args.last_mut() {
        *last = url.to_string();
    }
    args
}

pub fn record_args(path: &str) -> Vec<String> {
    record_args_format(path, "mkv")
}

pub fn record_args_format(path: &str, format: &str) -> Vec<String> {
    let mux = if format == "mp4" { "mp4" } else { "matroska" };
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
        mux.into(),
        path.into(),
    ]
}

pub fn recording_name(now: chrono::DateTime<chrono::Local>) -> String {
    recording_name_format(now, "mkv")
}

pub fn recording_name_format(now: chrono::DateTime<chrono::Local>, format: &str) -> String {
    let ext = if format == "mp4" { "mp4" } else { "mkv" };
    now.format(&format!("OffBrand-%Y%m%d-%H%M%S.{ext}")).to_string()
}

#[cfg(test)]
fn flv_has_aac_sequence_header(data: &[u8]) -> bool {
    if data.len() < 13 || &data[..3] != b"FLV" {
        return false;
    }
    let mut i = 13;
    while i + 11 <= data.len() {
        let tag_type = data[i];
        let data_size =
            ((data[i + 1] as usize) << 16) | ((data[i + 2] as usize) << 8) | data[i + 3] as usize;
        let body = i + 11;
        if body + data_size > data.len() {
            break;
        }
        if tag_type == 8 && data_size >= 4 {
            let sound_format = data[body] >> 4;
            let aac_packet_type = data[body + 1];
            return sound_format == 10 && aac_packet_type == 0;
        }
        i = body + data_size + 4;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgba_gray_converts_to_nv12() {
        let rgba = vec![48u8, 48, 48, 255, 48, 48, 48, 255, 48, 48, 48, 255, 48, 48, 48, 255];
        let nv12 = rgba_to_nv12(&rgba, 2, 2);
        assert_eq!(nv12.len(), 6);
        assert!(nv12[..4].iter().all(|y| *y < 80), "{nv12:?}");
        assert!(nv12[4] > 100 && nv12[5] > 100, "{nv12:?}");
    }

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
        assert!(joined.contains("-blocksize 1920 -i pipe:3"), "{joined}");
        let remux = remux_args().join(" ");
        assert!(remux.contains("-c copy"));
        assert!(remux.contains("-f flv"));
        assert!(remux.contains("-probesize 500000"));
        assert!(remux.contains("-analyzeduration 500000"));
        assert!(remux.contains("-map 0:v:0"));
        assert!(remux.contains("-map 0:a:0"));
        assert!(remux.contains("-bsf:a aac_adtstoasc"));
        assert!(!remux.contains("-probesize 100000"));
        assert!(!remux.contains("-analyzeduration 0"));
        assert!(!remux.contains("rtmp"));
        assert!(!remux.contains("libx264"));
        assert!(!remux.contains("nvenc"));
        let copy = rtmp_copy_args("rtmp://127.0.0.1/live/key").join(" ");
        assert!(copy.contains("-c copy"));
        assert!(copy.contains("-f flv"));
        assert!(copy.contains("-bsf:a aac_adtstoasc"));
        assert!(copy.contains("rtmp://127.0.0.1/live/key"));
        assert!(!copy.contains("libx264"));
    }

    #[test]
    fn remux_mpegts_to_flv_keeps_aac_sequence_header() {
        let dir = tempfile::tempdir().unwrap();
        let ts = dir.path().join("smoke.ts");
        let flv = dir.path().join("smoke.flv");
        let ffmpeg = ffmpeg_bin();
        let status = std::process::Command::new(&ffmpeg)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=320x240:rate=30",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=1000:sample_rate=48000",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-tune",
                "zerolatency",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-t",
                "1",
                "-f",
                "mpegts",
            ])
            .arg(&ts)
            .status()
            .expect("ffmpeg mpegts");
        assert!(status.success());
        let input = std::fs::File::open(&ts).unwrap();
        let output = std::process::Command::new(&ffmpeg)
            .args(remux_args())
            .stdin(input)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .output()
            .expect("ffmpeg remux");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        std::fs::write(&flv, &output.stdout).unwrap();
        let probe = std::process::Command::new(ffprobe_bin().unwrap_or_else(|| "ffprobe".into()))
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name,sample_rate,channels",
                "-of",
                "csv=p=0",
            ])
            .arg(&flv)
            .output()
            .expect("ffprobe");
        assert!(
            probe.status.success(),
            "{}",
            String::from_utf8_lossy(&probe.stderr)
        );
        let line = String::from_utf8_lossy(&probe.stdout);
        assert_eq!(line.trim(), "aac,48000,2");
        let bytes = std::fs::read(&flv).unwrap();
        assert!(flv_has_aac_sequence_header(&bytes));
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
    fn studio_output_choices_reach_the_encode_args() {
        let mut studio = crate::model::Studio::default();
        studio.keyframe_sec = 4;
        studio.sample_rate = 44100;
        studio.audio_channels = 1;
        studio.output_size = "1080p".into();
        studio.downscale = "lanczos".into();
        studio.encoder = "libx264".into();
        studio.software_encode = true;
        let mut profile = EncodeProfile::from_studio("1080p", 30, 2500, false, true);
        profile.apply_studio(&studio);
        let joined = encode_args(&profile).join(" ");
        assert!(joined.contains("-g 120"), "{joined}");
        assert!(joined.contains("-ar 44100"), "{joined}");
        assert!(joined.contains("-ac 1"), "{joined}");
        assert!(joined.contains("-s 1920x1080"), "{joined}");
        assert!(joined.contains("-pix_fmt nv12"), "{joined}");
        let direct = encode_direct_args(&profile, "rtmp://127.0.0.1/live/key").join(" ");
        assert!(direct.contains("-f flv rtmp://127.0.0.1/live/key"), "{direct}");
        assert!(!direct.contains("mpegts"), "{direct}");
        assert!(!direct.contains("pipe:1"), "{direct}");
        assert!(!joined.contains("scale="), "{joined}");
        assert_eq!(profile.encoder, "libx264");
    }

    #[test]
    fn output_sizes_fps_gop_and_bitrate_defaults() {
        assert_eq!(normalize_output_size("2K"), "1440p");
        assert_eq!(normalize_output_size("2560x1440"), "1440p");
        assert_eq!(output_pixels("1440p"), (2560, 1440));
        assert_eq!(output_pixels("1080p"), (1920, 1080));
        assert_eq!(output_pixels("720p"), (1280, 720));
        assert_eq!(default_video_kbps("720p", 30), 2500);
        assert_eq!(default_video_kbps("720p", 60), 4500);
        assert_eq!(default_video_kbps("1080p", 30), 6000);
        assert_eq!(default_video_kbps("1080p", 60), 9000);
        assert_eq!(default_video_kbps("1440p", 30), 12000);
        assert_eq!(default_video_kbps("1440p", 60), 16000);
        for (size, fps, w, h) in [
            ("720p", 30, 1280, 720),
            ("720p", 60, 1280, 720),
            ("1080p", 30, 1920, 1080),
            ("1080p", 60, 1920, 1080),
            ("1440p", 30, 2560, 1440),
            ("1440p", 60, 2560, 1440),
        ] {
            let kbps = default_video_kbps(size, fps);
            let profile = EncodeProfile::from_studio(size, fps, kbps, false, true);
            assert_eq!((profile.width, profile.height, profile.fps), (w, h, fps));
            assert_eq!(profile.gop(), fps * 2);
            let joined = encode_args(&profile).join(" ");
            assert!(joined.contains(&format!("-r {fps}")), "{joined}");
            assert!(joined.contains(&format!("-g {}", fps * 2)), "{joined}");
            assert!(joined.contains(&format!("-b:v {kbps}k")), "{joined}");
            assert!(joined.contains(&format!("-s {w}x{h}")), "{joined}");
            assert!(!joined.contains("scale="), "{joined}");
        }
        let mut sixty = EncodeProfile::from_studio("1080p", 60, 9000, false, true);
        sixty.keyframe_sec = 2;
        assert_eq!(sixty.gop(), 120);
        let mut vaapi = EncodeProfile::from_studio("1440p", 60, 16000, false, false);
        vaapi.encoder = "h264_vaapi".into();
        let vaapi_args = encode_args(&vaapi).join(" ");
        assert!(
            vaapi_args.contains("format=nv12,hwupload"),
            "{vaapi_args}"
        );
    }

    #[test]
    fn recording_name_matches_current_app() {
        let t = chrono::Local::now();
        let name = recording_name(t);
        assert!(name.starts_with("OffBrand-"));
        assert!(name.ends_with(".mkv"));
    }
}
