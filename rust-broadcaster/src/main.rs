use std::path::PathBuf;

use obst_studio::session;
use obst_studio::studio::StudioApp;
use obst_studio::VERSION;

fn main() -> eframe::Result {
    let mut args = std::env::args().skip(1);
    let mut click_dir = None;
    let mut self_test = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--click-through" => {
                click_dir = Some(PathBuf::from(args.next().unwrap_or_else(|| "/tmp/obst-shots".into())));
            }
            "--self-test" => self_test = true,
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
                let bus = obst_studio::program::ProgramBus::start(studio, slot.clone(), slot.clone(), slot, None);
                std::thread::sleep(std::time::Duration::from_secs(2));
                println!("program {:.1} fps", bus.fps());
                let root = std::env::temp_dir().join("obst-live-fps");
                let _ = std::fs::create_dir_all(&root);
                let mut live_studio = obst_studio::model::Studio::default();
                live_studio.destinations[1].enabled = true;
                live_studio.software_encode = true;
                match obst_studio::session::LiveSession::start(&live_studio, &root, false) {
                    Ok(session) => {
                        bus.attach_live(session);
                        std::thread::sleep(std::time::Duration::from_secs(1));
                        let before = bus.live_session().map(|s| s.lock().frames()).unwrap_or(0);
                        let mark = std::time::Instant::now();
                        std::thread::sleep(std::time::Duration::from_secs(3));
                        if let Some(session) = bus.live_session() {
                            let session = session.lock();
                            let frames = session.frames().saturating_sub(before);
                            let fps = frames as f32 / mark.elapsed().as_secs_f32().max(0.001);
                            println!("encode {:.1} fps frames={}", fps, frames);
                        }
                        if let Some(mut session) = bus.take_live() {
                            session.stop_all();
                        }
                    }
                    Err(err) => eprintln!("live fps encode did not start: {err}"),
                }
                bus.stop();
                stop.store(true, std::sync::atomic::Ordering::SeqCst);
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
                let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                match obst_studio::capture::start_screen(slot.clone(), stop.clone()) {
                    Ok(note) => {
                        println!("portal {note}");
                        let start = std::time::Instant::now();
                        while start.elapsed() < std::time::Duration::from_secs(4) {
                            if slot.latest().is_some() {
                                println!("portal frame received");
                                stop.store(true, std::sync::atomic::Ordering::SeqCst);
                                return Ok(());
                            }
                            std::thread::sleep(std::time::Duration::from_millis(50));
                        }
                        eprintln!("portal opened but no frame arrived");
                        std::process::exit(1);
                    }
                    Err(err) => {
                        eprintln!("portal failed: {err}");
                        std::process::exit(1);
                    }
                }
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
            .with_title("Off-Brand Studio"),
        renderer: eframe::Renderer::Wgpu,
        ..Default::default()
    };
    eframe::run_native(
        "off-brand-studio",
        options,
        Box::new(move |cc| Ok(Box::new(StudioApp::new(cc, click_dir.clone())))),
    )
}

use eframe::egui;
