use std::path::PathBuf;

use obst_studio::session;
use obst_studio::studio::StudioApp;
use obst_studio::VERSION;

fn main() -> eframe::Result {
    obst_studio::tls::install();
    obst_studio::brand::install_user_desktop();
    obst_studio::dock_webview::init_linux();
    let mut args = std::env::args().skip(1);
    let mut click_dir = None;
    let mut self_test = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--click-through" => {
                click_dir = Some(PathBuf::from(args.next().unwrap_or_else(|| "/tmp/obst-shots".into())));
            }
            "--self-test" => self_test = true,
            "--browser-audio-test" => {
                match obst_studio::browser_source::run_audio_probe() {
                    Ok(report) => {
                        println!("{report}");
                        return Ok(());
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        std::process::exit(1);
                    }
                }
            }
            "--preview-fps-test" => {
                click_dir = Some(PathBuf::from("/tmp/obst-preview-fps"));
                std::env::set_var("OBST_PREVIEW_FPS_TEST", "1");
            }
            "--fps-test" => {
                let fps = obst_studio::program::measure_composite_fps(90);
                println!("composite {fps:.1} fps");
                let mut studio = obst_studio::model::Studio::default();
                studio.add_source(obst_studio::model::SourceKind::Test);
                let slot = obst_studio::frames::FrameSlot::default();
                let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let _ = obst_studio::capture::start_generated(slot.clone(), stop.clone());
                let bus = obst_studio::program::ProgramBus::start(studio, slot.clone(), slot.clone(), slot.clone(), slot, obst_studio::media::FileBank::default(), obst_studio::media::CutoutSlot::default());
                std::thread::sleep(std::time::Duration::from_secs(2));
                println!("program {:.1} fps", bus.fps());
                let root = std::env::temp_dir().join("obst-live-fps");
                let _ = std::fs::create_dir_all(&root);
                let mut live_studio = obst_studio::model::Studio::default();
                live_studio.destinations[1].enabled = true;
                live_studio.software_encode = true;
                bus.post_start(live_studio.clone(), root.clone(), false);
                std::thread::sleep(std::time::Duration::from_secs(1));
                let before = bus.live_snapshot().map(|s| s.frames).unwrap_or(0);
                let mark = std::time::Instant::now();
                std::thread::sleep(std::time::Duration::from_secs(3));
                if let Some(snap) = bus.live_snapshot() {
                    let frames = snap.frames.saturating_sub(before);
                    let fps = frames as f32 / mark.elapsed().as_secs_f32().max(0.001);
                    println!("encode {:.1} fps frames={}", fps, frames);
                }
                bus.shutdown_live();
                bus.stop();
                stop.store(true, std::sync::atomic::Ordering::SeqCst);
                return Ok(());
            }
            "--encode-soak" => {
                let secs: u64 = args.next().and_then(|v| v.parse().ok()).unwrap_or(30);
                let root = std::env::temp_dir().join("obst-encode-soak");
                let _ = std::fs::create_dir_all(&root);
                let mut studio = obst_studio::model::Studio::default();
                studio.add_source(obst_studio::model::SourceKind::Test);
                studio.destinations[1].enabled = true;
                studio.software_encode = true;
                let slot = obst_studio::frames::FrameSlot::default();
                let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let bus = obst_studio::program::ProgramBus::start(studio.clone(), slot.clone(), slot.clone(), slot.clone(), slot, obst_studio::media::FileBank::default(), obst_studio::media::CutoutSlot::default());
                bus.post_start(studio.clone(), root.clone(), false);
                std::thread::sleep(std::time::Duration::from_secs(2));
                let before = bus.live_snapshot().map(|s| s.frames).unwrap_or(0);
                let mark = std::time::Instant::now();
                std::thread::sleep(std::time::Duration::from_secs(secs));
                if let Some(snap) = bus.live_snapshot() {
                    let frames = snap.frames.saturating_sub(before);
                    let fps = frames as f32 / mark.elapsed().as_secs_f32().max(0.001);
                    println!("encode {:.2} fps frames={} over {:.1}s program {:.1} fps", fps, frames, mark.elapsed().as_secs_f32(), bus.fps());
                }
                bus.shutdown_live();
                bus.stop();
                stop.store(true, std::sync::atomic::Ordering::SeqCst);
                return Ok(());
            }
            "--rtmp-soak" => {
                let secs: u64 = args.next().and_then(|v| v.parse().ok()).unwrap_or(8);
                let root = obst_studio::persist::profile_dir();
                let mut studio = obst_studio::model::Studio::default();
                studio.add_source(obst_studio::model::SourceKind::Test);
                studio.destinations[1].enabled = true;
                studio.destinations[2].enabled = true;
                studio.software_encode = true;
                let slot = obst_studio::frames::FrameSlot::default();
                let bus = obst_studio::program::ProgramBus::start(studio.clone(), slot.clone(), slot.clone(), slot.clone(), slot, obst_studio::media::FileBank::default(), obst_studio::media::CutoutSlot::default());
                bus.post_start(studio.clone(), root.clone(), false);
                std::thread::sleep(std::time::Duration::from_secs(secs));
                if let Some(snap) = bus.live_snapshot() {
                    println!("encode frames {} notes {}", snap.frames, snap.notes.join(" | "));
                    bus.shutdown_live();
                } else {
                    let err = "no live snapshot";
                    {
                        eprintln!("rtmp soak did not start: {err}");
                        std::process::exit(1);
                    }
                }
                bus.stop();
                return Ok(());
            }
            "--pipeline-test" => {
                let slot = obst_studio::frames::FrameSlot::default();
                let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                if let Err(err) = obst_studio::capture::start_generated(slot.clone(), stop.clone()) {
                    eprintln!("pipeline test source failed: {err}");
                    std::process::exit(1);
                }
                let start = std::time::Instant::now();
                while start.elapsed() < std::time::Duration::from_secs(3) {
                    if let Some(pic) = slot.latest() {
                        println!("pipeline frame {}x{} after {} ms", pic.width, pic.height, start.elapsed().as_millis());
                        stop.store(true, std::sync::atomic::Ordering::SeqCst);
                        return Ok(());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                eprintln!("pipeline test source produced no frame");
                std::process::exit(1);
            }
            "--portal-test" => {
                let slot = obst_studio::frames::FrameSlot::default();
                let note = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
                match obst_studio::capture::start_screen(slot.clone(), note) {
                    Ok(handle) => {
                        println!("portal waiting");
                        let start = std::time::Instant::now();
                        while start.elapsed() < std::time::Duration::from_secs(4) {
                            if slot.latest().is_some() {
                                println!("portal frame received");
                                handle.stop_and_wait();
                                return Ok(());
                            }
                            std::thread::sleep(std::time::Duration::from_millis(50));
                        }
                        handle.stop_and_wait();
                        eprintln!("portal opened but no frame arrived");
                        std::process::exit(1);
                    }
                    Err(err) => {
                        eprintln!("portal failed: {err}");
                        std::process::exit(1);
                    }
                }
            }
            "--cutout-preview" => {
                let input = args.next().unwrap_or_else(|| "testdata/person.jpg".into());
                let output = args.next().unwrap_or_else(|| "/tmp/obst-cutout.png".into());
                match cutout_preview(&input, &output) {
                    Ok(note) => {
                        println!("{note}");
                        return Ok(());
                    }
                    Err(err) => {
                        eprintln!("cutout preview failed: {err}");
                        std::process::exit(1);
                    }
                }
            }
            "--composite-bench" => {
                let ms = obst_studio::composite::bench_browser_composite(40);
                println!("composite_ms={ms:.2}");
                return Ok(());
            }
            "--version" => {
                println!("{VERSION}");
                return Ok(());
            }
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
    }

    if self_test {
        let root = std::env::temp_dir().join("obst-self-test");
        let _ = std::fs::create_dir_all(&root);
        match session::soak_test_pattern(&root, 16) {
            Ok((bytes, sink)) => {
                println!("self-test ok bytes={bytes} sink={}", sink.display());
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("self-test failed: {err}");
                std::process::exit(1);
            }
        }
    }

    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1440.0, 900.0])
            .with_min_inner_size([1100.0, 720.0])
            .with_title("Off-Brand Studio")
            .with_app_id(obst_studio::brand::APP_ID)
            .with_icon(obst_studio::brand::window_icon())
            .with_decorations(false)
            .with_resizable(true),
        renderer: eframe::Renderer::Wgpu,
        ..Default::default()
    };
    eframe::run_native(
        "off-brand-studio",
        options,
        Box::new(move |cc| Ok(Box::new(StudioApp::new(cc, click_dir.clone())))),
    )
}

fn cutout_preview(input: &str, output: &str) -> Result<String, String> {
    let raw = std::process::Command::new(obst_studio::encode::ffmpeg_bin())
        .args([
            "-hide_banner", "-loglevel", "error",
            "-i", input,
            "-vf", "scale=-2:270",
            "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    let height = 270u32;
    if raw.stdout.len() < (height * 4) as usize || raw.stdout.len() % (height as usize * 4) != 0 {
        return Err("person frame did not decode".into());
    }
    let width = (raw.stdout.len() / 4 / height as usize) as u32;
    let cutout = obst_studio::cutout::Cutout::load()?;
    let masked = cutout.mask_rgba(&raw.stdout, width, height)?;
    image::save_buffer(output, &masked, width, height, image::ColorType::Rgba8).map_err(|e| e.to_string())?;
    let alpha = |x: u32, y: u32| masked[((y * width + x) * 4 + 3) as usize];
    Ok(format!(
        "cutout {} person_alpha={} corner_alpha={} wrote {output}",
        cutout.provider,
        alpha(width / 2, 140),
        alpha(12, 12)
    ))
}

use eframe::egui;
