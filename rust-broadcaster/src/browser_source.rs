use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::frames::Picture;
use crate::media::FileBank;

pub fn browser_url_is_direct_image(url: &str) -> bool {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    path.starts_with("data:image/")
        || path.ends_with(".png")
        || path.ends_with(".jpg")
        || path.ends_with(".jpeg")
        || path.ends_with(".gif")
        || path.ends_with(".webp")
        || path.ends_with(".bmp")
}

pub fn transparent_picture(width: u32, height: u32) -> Picture {
    let width = width.max(8);
    let height = height.max(8);
    Picture::new(width, height, vec![0; (width * height * 4) as usize])
}

pub struct BrowserSourceHost {
    views: HashMap<String, LiveBrowser>,
    #[cfg(target_os = "linux")]
    context: Option<wry::WebContext>,
    last_snap: Instant,
    ready: bool,
}

struct LiveBrowser {
    url: String,
    reload: u64,
    width: u32,
    height: u32,
    #[cfg(target_os = "linux")]
    view: wry::WebView,
    #[cfg(target_os = "linux")]
    window: gtk::Window,
    pending: std::sync::Arc<parking_lot::Mutex<Option<Picture>>>,
    busy: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Default for BrowserSourceHost {
    fn default() -> Self {
        Self {
            views: HashMap::new(),
            #[cfg(target_os = "linux")]
            context: None,
            last_snap: Instant::now() - Duration::from_millis(50),
            ready: false,
        }
    }
}

impl BrowserSourceHost {
    pub fn sync(
        &mut self,
        live: &[(String, String, u32, u32, u64)],
        files: &FileBank,
    ) {
        let keep: Vec<String> = live.iter().map(|row| row.0.clone()).collect();
        let stale: Vec<String> = self
            .views
            .keys()
            .filter(|id| !keep.iter().any(|keep_id| keep_id == *id))
            .cloned()
            .collect();
        for id in stale {
            self.unload(&id);
            files.remove(&id);
        }
        for (id, url, width, height, reload) in live {
            let width = (*width).max(8);
            let height = (*height).max(8);
            let restart = self.views.get(id).is_none_or(|view| {
                view.url != *url || view.reload != *reload || view.width != width || view.height != height
            });
            if restart {
                self.unload(id);
                files.put(id, transparent_picture(width, height));
                if let Err(_err) = self.open(id, url, width, height, *reload) {
                    files.put(id, transparent_picture(width, height));
                }
            }
        }
        self.pump(files);
    }

    pub fn reload(&mut self, id: &str) {
        if let Some(view) = self.views.get_mut(id) {
            view.reload = view.reload.saturating_add(1);
            #[cfg(target_os = "linux")]
            {
                let _ = view.view.reload();
            }
        }
    }

    pub fn pump(&mut self, files: &FileBank) {
        #[cfg(target_os = "linux")]
        {
            if self.ready {
                pump_gtk();
            }
        }
        let due = self.last_snap.elapsed() >= Duration::from_millis(40);
        if due {
            self.last_snap = Instant::now();
        }
        let ids: Vec<String> = self.views.keys().cloned().collect();
        for id in ids {
            if let Some(picture) = self.views.get(&id).and_then(|view| view.pending.lock().take()) {
                files.put(&id, picture);
            }
            if due {
                self.request_snapshot(&id);
            }
        }
    }

    fn unload(&mut self, id: &str) {
        if let Some(view) = self.views.remove(id) {
            #[cfg(target_os = "linux")]
            close_browser_window(&view.window, &view.view);
            #[cfg(not(target_os = "linux"))]
            {
                let _ = view;
            }
        }
    }

    fn open(
        &mut self,
        id: &str,
        url: &str,
        width: u32,
        height: u32,
        reload: u64,
    ) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            self.ensure_linux()?;
            use gtk::prelude::*;
            use wry::{WebViewBuilderExtUnix, WebViewExtUnix};
            let window = gtk::OffscreenWindow::new();
            let window: gtk::Window = window.upcast();
            if let Some(visual) = gtk::prelude::WidgetExt::screen(&window)
                .and_then(|screen| screen.rgba_visual())
            {
                window.set_visual(Some(&visual));
            }
            window.set_app_paintable(true);
            let fixed = gtk::Fixed::new();
            window.add(&fixed);
            window.set_default_size(width as i32, height as i32);
            window.show_all();
            let context = self
                .context
                .as_mut()
                .ok_or_else(|| "Could not open the browser cookie store.".to_string())?;
            let view = wry::WebViewBuilder::new_with_web_context(context)
                .with_url(url)
                .with_transparent(true)
                .with_bounds(wry::Rect {
                    position: wry::dpi::LogicalPosition::new(0.0, 0.0).into(),
                    size: wry::dpi::LogicalSize::new(width as f64, height as f64).into(),
                })
                .build_gtk(&fixed)
                .map_err(|err| format!("Could not open the browser source: {err}"))?;
            configure_browser_webview(&view);
            let _ = view.webview();
            self.views.insert(
                id.to_string(),
                LiveBrowser {
                    url: url.to_string(),
                    reload,
                    width,
                    height,
                    view,
                    window,
                    pending: std::sync::Arc::new(parking_lot::Mutex::new(None)),
                    busy: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                },
            );
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (id, url, width, height, reload);
            Err("Browser sources need the desktop webview.".into())
        }
    }

    fn request_snapshot(&mut self, id: &str) {
        #[cfg(target_os = "linux")]
        {
            let Some(view) = self.views.get(id) else {
                return;
            };
            if view
                .busy
                .swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                return;
            }
            use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
            use wry::WebViewExtUnix;
            let webview = view.view.webview();
            let pending = view.pending.clone();
            let busy = view.busy.clone();
            webview.snapshot(
                SnapshotRegion::Visible,
                SnapshotOptions::TRANSPARENT_BACKGROUND,
                None::<&gtk::gio::Cancellable>,
                move |result| {
                    let picture = result.ok().and_then(cairo_to_picture);
                    *pending.lock() = picture;
                    busy.store(false, std::sync::atomic::Ordering::SeqCst);
                },
            );
            pump_gtk();
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = id;
        }
    }

    #[cfg(target_os = "linux")]
    fn ensure_linux(&mut self) -> Result<(), String> {
        if !self.ready {
            crate::dock_webview::apply_linux_wayland_offscreen_webkit_env();
            gtk::init().map_err(|err| format!("Could not start the browser source: {err}"))?;
            self.ready = true;
        }
        if self.context.is_none() {
            let dir = crate::persist::profile_dir()
                .join("broadcaster")
                .join("browser-webview-data");
            std::fs::create_dir_all(&dir)
                .map_err(|err| format!("Could not open the browser cookie store: {err}"))?;
            self.context = Some(wry::WebContext::new(Some(dir)));
        }
        Ok(())
    }
}

impl Drop for BrowserSourceHost {
    fn drop(&mut self) {
        let ids: Vec<String> = self.views.keys().cloned().collect();
        for id in ids {
            self.unload(&id);
        }
    }
}

#[cfg(target_os = "linux")]
fn configure_browser_webview(view: &wry::WebView) {
    crate::dock_webview::apply_linux_wayland_offscreen_webkit_env();
    use webkit2gtk::{SettingsExt, WebViewExt};
    use wry::WebViewExtUnix;
    let webview = view.webview();
    webview.set_background_color(&gtk::gdk::RGBA::new(0.0, 0.0, 0.0, 0.0));
    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_hardware_acceleration_policy(
            crate::dock_webview::linux_wayland_offscreen_hardware_acceleration_policy(),
        );
    }
}

#[cfg(target_os = "linux")]
fn close_browser_window(window: &gtk::Window, view: &wry::WebView) {
    use gtk::prelude::*;
    use wry::WebViewExtUnix;
    window.hide();
    pump_gtk();
    let webview = view.webview();
    if let Some(parent) = webview.parent() {
        if let Ok(container) = parent.downcast::<gtk::Container>() {
            container.remove(&webview);
        }
    }
    unsafe {
        webview.destroy();
    }
    window.close();
    unsafe {
        window.destroy();
    }
    pump_gtk();
}

#[cfg(target_os = "linux")]
fn pump_gtk() {
    if !gtk::is_initialized_main_thread() && !gtk::is_initialized() {
        return;
    }
    while gtk::events_pending() {
        gtk::main_iteration_do(false);
    }
}

#[cfg(target_os = "linux")]
fn cairo_to_picture(surface: cairo::Surface) -> Option<Picture> {
    surface.flush();
    let source = cairo::ImageSurface::try_from(surface).ok()?;
    let format = source.format();
    if !matches!(format, cairo::Format::ARgb32 | cairo::Format::Rgb24) {
        return None;
    }
    let width = source.width();
    let height = source.height();
    if width <= 0 || height <= 0 {
        return None;
    }
    let mut image = cairo::ImageSurface::create(cairo::Format::ARgb32, width, height).ok()?;
    {
        let cr = cairo::Context::new(&image).ok()?;
        cr.set_operator(cairo::Operator::Source);
        cr.set_source_surface(&source, 0.0, 0.0).ok()?;
        cr.paint().ok()?;
    }
    image.flush();
    let width = width as usize;
    let height = height as usize;
    let stride = image.stride() as usize;
    let data = image.data().ok()?;
    let mut rgba = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        let row = y * stride;
        for x in 0..width {
            let i = row + x * 4;
            if i + 3 >= data.len() {
                return None;
            }
            let b = data[i];
            let g = data[i + 1];
            let r = data[i + 2];
            let a = data[i + 3];
            let color = eframe::egui::Color32::from_rgba_premultiplied(r, g, b, a);
            let straight = color.to_srgba_unmultiplied();
            rgba.extend_from_slice(&straight);
        }
    }
    Some(Picture::new(width as u32, height as u32, rgba))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_source_routes_images_apart_from_html_pages() {
        assert!(browser_url_is_direct_image("https://cdn.example/overlay.png"));
        assert!(browser_url_is_direct_image("https://cdn.example/a.JPG?x=1"));
        assert!(!browser_url_is_direct_image(
            "https://www.antislave.com/overlay/mattdank3eyes"
        ));
        let picture = transparent_picture(16, 8);
        assert_eq!(picture.width, 16);
        assert_eq!(picture.height, 8);
        assert!(picture.rgba.iter().all(|byte| *byte == 0));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cairo_to_picture_keeps_transparent_pixels() {
        let surface = cairo::ImageSurface::create(cairo::Format::ARgb32, 2, 2).unwrap();
        let picture = cairo_to_picture(surface.as_ref().clone()).expect("picture");
        assert_eq!(picture.width, 2);
        assert_eq!(picture.height, 2);
        assert!(picture.rgba.chunks_exact(4).all(|px| px[3] == 0));
    }
}
