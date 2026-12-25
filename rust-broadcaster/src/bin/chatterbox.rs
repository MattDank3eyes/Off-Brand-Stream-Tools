use obst_studio::chatterbox_app::ChatterboxApp;
use obst_studio::VERSION;

fn main() -> eframe::Result {
    obst_studio::tls::install();
    obst_studio::dock_webview::init_linux();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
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
    let options = eframe::NativeOptions {
        viewport: eframe::egui::ViewportBuilder::default()
            .with_inner_size([1100.0, 760.0])
            .with_min_inner_size([720.0, 480.0])
            .with_title("Chatterbox")
            .with_decorations(false)
            .with_app_id("obst-chatterbox")
            .with_icon(obst_studio::brand::window_icon()),
        renderer: eframe::Renderer::Wgpu,
        ..Default::default()
    };
    eframe::run_native(
        "chatterbox",
        options,
        Box::new(move |cc| Ok(Box::new(ChatterboxApp::new(cc)))),
    )
}
