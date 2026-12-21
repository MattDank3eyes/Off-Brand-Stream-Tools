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
