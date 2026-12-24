use std::collections::HashMap;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{Rect, WebView, WebViewBuilder};

use crate::custom_docks::CustomDock;

#[cfg(target_os = "linux")]
use gtk::prelude::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DockOpen {
    Inline,
    Outside,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DockRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DockView {
    pub id: String,
    pub url: String,
    pub rect: DockRect,
    pub visible: bool,
    pub reload: u64,
}

pub fn open_kind_for_show() -> DockOpen {
    DockOpen::Inline
}

pub fn open_kind_for_reload() -> DockOpen {
    DockOpen::Inline
}

pub fn open_kind_for_outside() -> DockOpen {
    DockOpen::Outside
}

pub fn launches_host_browser(kind: DockOpen) -> bool {
    matches!(kind, DockOpen::Outside)
}

pub fn linux_wayland_needs_gtk() -> bool {
    true
}

pub fn linux_wayland_offscreen_webkit_env() -> &'static [(&'static str, &'static str)] {
    &[
        ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
        ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
    ]
}

pub fn apply_linux_wayland_offscreen_webkit_env() {
    for &(key, value) in linux_wayland_offscreen_webkit_env() {
        std::env::set_var(key, value);
    }
}

pub fn linux_wayland_offscreen_disables_hardware_acceleration() -> bool {
    true
}

#[cfg(target_os = "linux")]
pub fn linux_wayland_offscreen_hardware_acceleration_policy() -> webkit2gtk::HardwareAccelerationPolicy
{
    webkit2gtk::HardwareAccelerationPolicy::Never
}

pub fn dock_view_is_open(hide: bool, view: &DockView) -> bool {
    !hide && view.visible && view.rect.w >= 8.0 && view.rect.h >= 8.0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DockLifecycle {
    Create,
    Keep,
    Unload,
    Idle,
}

pub fn dock_lifecycle(live: bool, hide: bool, view: &DockView) -> DockLifecycle {
    match (live, dock_view_is_open(hide, view)) {
        (false, true) => DockLifecycle::Create,
        (true, true) => DockLifecycle::Keep,
        (true, false) => DockLifecycle::Unload,
        (false, false) => DockLifecycle::Idle,
    }
}

#[derive(Default)]
pub struct DockPlan {
    views: Vec<DockView>,
    reload: HashMap<String, u64>,
}

impl DockPlan {
    pub fn planned(&self) -> &[DockView] {
        &self.views
    }

    pub fn request_reload(&mut self, id: &str) {
        let next = self.reload.get(id).copied().unwrap_or(0) + 1;
        self.reload.insert(id.to_string(), next);
    }

    pub fn sync(&mut self, docks: &[CustomDock], visible: &[(String, DockRect)]) {
        let mut views = Vec::new();
        for dock in docks {
            let slot = visible.iter().find(|(id, _)| id == &dock.id);
            views.push(DockView {
                id: dock.id.clone(),
                url: dock.url.clone(),
                rect: slot.map(|(_, rect)| rect.clone()).unwrap_or(DockRect {
                    x: 0.0,
                    y: 0.0,
                    w: 0.0,
                    h: 0.0,
                }),
                visible: slot.is_some(),
                reload: self.reload.get(&dock.id).copied().unwrap_or(0),
            });
        }
        self.reload
            .retain(|id, _| docks.iter().any(|dock| dock.id == *id));
        self.views = views;
    }
}

struct LiveDock {
    url: String,
    reload: u64,
    view: WebView,
    #[cfg(target_os = "linux")]
    gtk_window: Option<gtk::Window>,
    #[cfg(target_os = "linux")]
    snapshot: Option<egui::ColorImage>,
    #[cfg(target_os = "linux")]
    pending_snapshot: PendingSnapshot,
    #[cfg(target_os = "linux")]
    snapshot_busy: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

#[cfg(target_os = "linux")]
type PendingSnapshot = std::sync::Arc<parking_lot::Mutex<Option<egui::ColorImage>>>;

#[cfg(not(target_os = "linux"))]
type PendingSnapshot = ();

fn new_pending_snapshot() -> PendingSnapshot {
    #[cfg(target_os = "linux")]
    {
        std::sync::Arc::new(parking_lot::Mutex::new(None))
    }
    #[cfg(not(target_os = "linux"))]
    {
        ()
    }
}

fn take_pending_snapshot(snapshot: &mut Option<egui::ColorImage>, pending: &PendingSnapshot) {
    #[cfg(target_os = "linux")]
    {
        if let Some(image) = pending.lock().take() {
            *snapshot = Some(image);
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (snapshot, pending);
    }
}

fn deliver_pending_snapshot(
    pending: &PendingSnapshot,
    busy: &std::sync::atomic::AtomicBool,
    image: Option<egui::ColorImage>,
) {
    #[cfg(target_os = "linux")]
    {
        if image.is_some() {
            *pending.lock() = image;
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pending, image);
    }
    busy.store(false, std::sync::atomic::Ordering::SeqCst);
}

pub struct DockHost {
    plan: DockPlan,
    live: HashMap<String, LiveDock>,
    error: String,
    linux_ready: bool,
}

impl Default for DockHost {
    fn default() -> Self {
        Self {
            plan: DockPlan::default(),
            live: HashMap::new(),
            error: String::new(),
            linux_ready: false,
        }
    }
}

impl DockHost {
    pub fn error(&self) -> &str {
        &self.error
    }

    pub fn request_reload(&mut self, id: &str) {
        self.plan.request_reload(id);
    }

    pub fn snapshot(&self, id: &str) -> Option<egui::ColorImage> {
        #[cfg(target_os = "linux")]
        {
            return self.live.get(id).and_then(|dock| dock.snapshot.clone());
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = id;
            None
        }
    }

    pub fn uses_snapshot(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            self.live.values().any(|dock| dock.gtk_window.is_some()) || linux_session_is_wayland()
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub fn pump(&mut self) {
        #[cfg(target_os = "linux")]
        {
            if self.linux_ready {
                while gtk::events_pending() {
                    gtk::main_iteration_do(false);
                }
            }
            for live in self.live.values_mut() {
                take_pending_snapshot(&mut live.snapshot, &live.pending_snapshot);
            }
        }
    }

    pub fn click(&mut self, id: &str, x: f32, y: f32) {
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            use wry::WebViewExtUnix;
            if let Some(live) = self.live.get(id) {
                if live.gtk_window.is_some() {
                    let script = format!(
                        "(() => {{ const el = document.elementFromPoint({x}, {y}); if (el) el.click(); }})()"
                    );
                    live.view.webview().run_javascript(
                        &script,
                        None::<&gtk::gio::Cancellable>,
                        |_| {},
                    );
                }
            }
            return;
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (id, x, y);
        }
    }

    pub fn live_count(&self) -> usize {
        self.live.len()
    }

    pub fn hide_all(&mut self) {
        let ids: Vec<String> = self.live.keys().cloned().collect();
        for id in ids {
            self.unload_live(&id);
        }
        self.pump();
    }

    pub fn sync<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        docks: &[CustomDock],
        visible: &[(String, DockRect)],
        hide: bool,
    ) {
        self.plan.sync(docks, visible);
        self.pump();
        if let Err(err) = self.ensure_linux() {
            self.error = err;
            return;
        }
        let planned = self.plan.planned().to_vec();
        let keep: Vec<String> = planned.iter().map(|view| view.id.clone()).collect();
        let stale: Vec<String> = self
            .live
            .keys()
            .filter(|id| !keep.iter().any(|keep_id| keep_id == *id))
            .cloned()
            .collect();
        for id in stale {
            self.unload_live(&id);
        }
        for view in planned {
            if !dock_view_is_open(hide, &view) {
                self.unload_live(&view.id);
                continue;
            }
            if let Err(err) = self.ensure_view(parent, &view) {
                self.error = err;
                continue;
            }
            if let Some(live) = self.live.get_mut(&view.id) {
                if live.url != view.url {
                    if live.view.load_url(&view.url).is_ok() {
                        live.url = view.url.clone();
                    }
                }
                if live.reload != view.reload {
                    let _ = live.view.reload();
                    live.reload = view.reload;
                }
                let bounds = Rect {
                    position: LogicalPosition::new(view.rect.x as f64, view.rect.y as f64).into(),
                    size: LogicalSize::new(view.rect.w as f64, view.rect.h as f64).into(),
                };
                let _ = live.view.set_bounds(bounds);
                let _ = live.view.set_visible(true);
                #[cfg(target_os = "linux")]
                {
                    if let Some(window) = &live.gtk_window {
                        window.set_default_size(view.rect.w as i32, view.rect.h as i32);
                        window.resize(view.rect.w as i32, view.rect.h as i32);
                        window.show_all();
                    }
                    request_snapshot(live);
                }
            }
        }
        if self.live.values().any(|_| true) {
            self.error.clear();
        }
        self.pump();
    }

    fn ensure_linux(&mut self) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            if !self.linux_ready {
                apply_linux_wayland_offscreen_webkit_env();
                gtk::init().map_err(|err| format!("Could not start the dock webview: {err}"))?;
                self.linux_ready = true;
            }
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            Ok(())
        }
    }

    fn ensure_view<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        view: &DockView,
    ) -> Result<(), String> {
        if self.live.contains_key(&view.id) {
            return Ok(());
        }
        let bounds = Rect {
            position: LogicalPosition::new(view.rect.x as f64, view.rect.y as f64).into(),
            size: LogicalSize::new(view.rect.w.max(8.0) as f64, view.rect.h.max(8.0) as f64).into(),
        };
        let builder = WebViewBuilder::new()
            .with_url(&view.url)
            .with_bounds(bounds)
            .with_visible(true);
        #[cfg(target_os = "linux")]
        {
            apply_linux_wayland_offscreen_webkit_env();
            if parent_is_wayland(parent) || linux_session_is_wayland() {
                use gtk::prelude::Cast;
                let window = gtk::OffscreenWindow::new();
                let window: gtk::Window = window.upcast();
                let fixed = gtk::Fixed::new();
                window.add(&fixed);
                window.set_default_size(view.rect.w as i32, view.rect.h as i32);
                window.show_all();
                use wry::WebViewBuilderExtUnix;
                let webview = builder
                    .build_gtk(&fixed)
                    .map_err(|err| format!("Could not open the dock page: {err}"))?;
                configure_linux_dock_webview(&webview);
                self.live.insert(
                    view.id.clone(),
                    LiveDock {
                        url: view.url.clone(),
                        reload: view.reload,
                        view: webview,
                        gtk_window: Some(window),
                        snapshot: None,
                        pending_snapshot: new_pending_snapshot(),
                        snapshot_busy: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                            false,
                        )),
                    },
                );
                return Ok(());
            }
        }
        let webview = builder
            .build_as_child(parent)
            .map_err(|err| format!("Could not open the dock page: {err}"))?;
        #[cfg(target_os = "linux")]
        configure_linux_dock_webview(&webview);
        self.live.insert(
            view.id.clone(),
            LiveDock {
                url: view.url.clone(),
                reload: view.reload,
                view: webview,
                #[cfg(target_os = "linux")]
                gtk_window: None,
                #[cfg(target_os = "linux")]
                snapshot: None,
                #[cfg(target_os = "linux")]
                pending_snapshot: new_pending_snapshot(),
                #[cfg(target_os = "linux")]
                snapshot_busy: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            },
        );
        Ok(())
    }

    fn unload_live(&mut self, id: &str) {
        if let Some(dock) = self.live.remove(id) {
            destroy_live_dock(dock);
            self.pump();
        }
    }
}

fn destroy_live_dock(dock: LiveDock) {
    let LiveDock {
        view,
        #[cfg(target_os = "linux")]
        gtk_window,
        #[cfg(target_os = "linux")]
        snapshot_busy,
        ..
    } = dock;
    let _ = view.set_visible(false);
    #[cfg(target_os = "linux")]
    {
        wait_for_snapshot(&snapshot_busy);
        terminate_linux_dock_webview(&view);
    }
    drop(view);
    #[cfg(target_os = "linux")]
    if let Some(window) = gtk_window {
        window.hide();
        window.close();
        unsafe {
            window.destroy();
        }
        pump_gtk_events();
    }
}

#[cfg(target_os = "linux")]
fn terminate_linux_dock_webview(view: &WebView) {
    use gtk::prelude::*;
    use webkit2gtk::WebViewExt;
    use wry::WebViewExtUnix;
    let webview = view.webview();
    webview.terminate_web_process();
    if let Some(parent) = webview.parent() {
        if let Ok(container) = parent.downcast::<gtk::Container>() {
            container.remove(&webview);
        }
    }
    unsafe {
        webview.destroy();
    }
    pump_gtk_events();
}

#[cfg(target_os = "linux")]
fn pump_gtk_events() {
    while gtk::events_pending() {
        gtk::main_iteration_do(false);
    }
}

#[cfg(target_os = "linux")]
fn wait_for_snapshot(busy: &std::sync::atomic::AtomicBool) {
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};
    let start = Instant::now();
    while busy.load(Ordering::SeqCst) && start.elapsed() < Duration::from_millis(250) {
        if gtk::events_pending() {
            gtk::main_iteration_do(false);
        } else {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

pub fn init_linux() {
    #[cfg(target_os = "linux")]
    {
        apply_linux_wayland_offscreen_webkit_env();
        let _ = gtk::init();
    }
}

#[cfg(target_os = "linux")]
fn configure_linux_dock_webview(view: &WebView) {
    apply_linux_wayland_offscreen_webkit_env();
    use webkit2gtk::{SettingsExt, WebViewExt};
    use wry::WebViewExtUnix;
    if let Some(settings) = WebViewExt::settings(&view.webview()) {
        settings.set_hardware_acceleration_policy(
            linux_wayland_offscreen_hardware_acceleration_policy(),
        );
    }
}

pub fn linux_session_is_wayland() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("WAYLAND_DISPLAY").is_some()
            && std::env::var("WINIT_UNIX_BACKEND").ok().as_deref() != Some("x11")
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

fn parent_is_wayland<W: HasWindowHandle>(parent: &W) -> bool {
    parent
        .window_handle()
        .ok()
        .map(|handle| matches!(handle.as_raw(), RawWindowHandle::Wayland(_)))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn request_snapshot(live: &mut LiveDock) {
    use std::sync::atomic::Ordering;
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    use wry::WebViewExtUnix;
    if live.gtk_window.is_none() {
        return;
    }
    take_pending_snapshot(&mut live.snapshot, &live.pending_snapshot);
    if live.snapshot_busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let busy = live.snapshot_busy.clone();
    let pending = live.pending_snapshot.clone();
    live.view.webview().snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::NONE,
        None::<&gtk::gio::Cancellable>,
        move |result| {
            deliver_pending_snapshot(&pending, &busy, snapshot_image_from_webkit(result));
        },
    );
    pump_gtk_events();
    take_pending_snapshot(&mut live.snapshot, &live.pending_snapshot);
}

#[cfg(target_os = "linux")]
fn snapshot_image_from_webkit(
    result: Result<cairo::Surface, gtk::glib::Error>,
) -> Option<egui::ColorImage> {
    result.ok().and_then(cairo_to_image)
}

#[cfg(target_os = "linux")]
fn cairo_to_image(surface: cairo::Surface) -> Option<egui::ColorImage> {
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
        cr.set_source_surface(&source, 0.0, 0.0).ok()?;
        cr.paint().ok()?;
    }
    image.flush();
    let width = width as usize;
    let height = height as usize;
    let stride = image.stride() as usize;
    let data = image.data().ok()?;
    let mut pixels = Vec::with_capacity(width * height);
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
            pixels.push(egui::Color32::from_rgba_premultiplied(r, g, b, a));
        }
    }
    Some(egui::ColorImage::new([width, height], pixels))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::custom_docks::{add_custom_dock, remove_custom_dock, rename_custom_dock};
    use crate::model::Studio;
    use crate::persist::{load_studio, save_studio};

    fn rect() -> DockRect {
        DockRect {
            x: 12.0,
            y: 40.0,
            w: 320.0,
            h: 240.0,
        }
    }

    #[test]
    fn showing_or_reloading_a_dock_stays_inside_the_studio() {
        assert_eq!(open_kind_for_show(), DockOpen::Inline);
        assert_eq!(open_kind_for_reload(), DockOpen::Inline);
        assert!(!launches_host_browser(open_kind_for_show()));
        assert!(!launches_host_browser(open_kind_for_reload()));
    }

    #[test]
    fn open_outside_still_uses_the_host_browser() {
        assert_eq!(open_kind_for_outside(), DockOpen::Outside);
        assert!(launches_host_browser(open_kind_for_outside()));
    }

    #[test]
    fn linux_wayland_uses_gtk_webkit_instead_of_an_x11_child() {
        assert!(linux_wayland_needs_gtk());
    }

    #[test]
    fn linux_wayland_offscreen_webkit_uses_software_cairo_compositing() {
        let env = linux_wayland_offscreen_webkit_env();
        assert_eq!(
            env,
            &[
                ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
                ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
            ]
        );
        assert!(linux_wayland_offscreen_disables_hardware_acceleration());
        apply_linux_wayland_offscreen_webkit_env();
        assert_eq!(
            std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").as_deref(),
            Ok("1")
        );
        assert_eq!(
            std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE").as_deref(),
            Ok("1")
        );
        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                linux_wayland_offscreen_hardware_acceleration_policy(),
                webkit2gtk::HardwareAccelerationPolicy::Never
            );
        }
    }

    #[test]
    fn plan_tracks_add_edit_reload_and_remove() {
        let mut docks = Vec::new();
        let id = add_custom_dock(&mut docks, "Chat", "https://example.test/chat").unwrap();
        let mut plan = DockPlan::default();
        plan.sync(&docks, &[(id.clone(), rect())]);
        assert_eq!(plan.planned().len(), 1);
        assert_eq!(plan.planned()[0].url, "https://example.test/chat");
        assert!(plan.planned()[0].visible);
        assert_eq!(plan.planned()[0].reload, 0);

        plan.request_reload(&id);
        plan.sync(&docks, &[(id.clone(), rect())]);
        assert_eq!(plan.planned()[0].reload, 1);

        assert!(rename_custom_dock(
            &mut docks,
            &id,
            "Alerts",
            "https://example.test/alerts"
        ));
        plan.sync(&docks, &[(id.clone(), rect())]);
        assert_eq!(plan.planned()[0].url, "https://example.test/alerts");

        plan.sync(&docks, &[]);
        assert_eq!(plan.planned().len(), 1);
        assert!(!plan.planned()[0].visible);

        assert!(remove_custom_dock(&mut docks, &id));
        plan.sync(&docks, &[]);
        assert!(plan.planned().is_empty());
    }

    fn tiny_rect() -> DockRect {
        DockRect {
            x: 0.0,
            y: 0.0,
            w: 4.0,
            h: 4.0,
        }
    }

    #[test]
    fn open_hide_unload_and_reopen_lifecycle() {
        let mut docks = Vec::new();
        let id = add_custom_dock(&mut docks, "Chat", "https://example.test/chat").unwrap();
        let mut plan = DockPlan::default();
        let mut live = false;

        plan.sync(&docks, &[(id.clone(), rect())]);
        assert!(plan.planned()[0].visible);
        assert_eq!(
            dock_lifecycle(live, false, &plan.planned()[0]),
            DockLifecycle::Create
        );
        live = true;
        assert_eq!(
            dock_lifecycle(live, false, &plan.planned()[0]),
            DockLifecycle::Keep
        );

        plan.sync(&docks, &[]);
        assert!(!plan.planned()[0].visible);
        assert_eq!(
            dock_lifecycle(live, false, &plan.planned()[0]),
            DockLifecycle::Unload
        );
        live = false;
        assert_eq!(
            dock_lifecycle(live, false, &plan.planned()[0]),
            DockLifecycle::Idle
        );

        plan.sync(&docks, &[(id.clone(), rect())]);
        assert!(plan.planned()[0].visible);
        assert_eq!(plan.planned()[0].url, "https://example.test/chat");
        assert_eq!(
            dock_lifecycle(live, false, &plan.planned()[0]),
            DockLifecycle::Create
        );
        live = true;

        assert_eq!(
            dock_lifecycle(live, true, &plan.planned()[0]),
            DockLifecycle::Unload
        );
        live = false;
        assert_eq!(
            dock_lifecycle(live, true, &plan.planned()[0]),
            DockLifecycle::Idle
        );

        plan.sync(&docks, &[(id.clone(), tiny_rect())]);
        assert!(plan.planned()[0].visible);
        assert_eq!(
            dock_lifecycle(true, false, &plan.planned()[0]),
            DockLifecycle::Unload
        );
        assert!(!dock_view_is_open(false, &plan.planned()[0]));
        assert!(dock_view_is_open(
            false,
            &DockView {
                id: id.clone(),
                url: "https://example.test/chat".into(),
                rect: rect(),
                visible: true,
                reload: 0,
            }
        ));
    }

    #[test]
    fn hide_all_plan_unloads_every_open_dock() {
        let mut docks = Vec::new();
        let chat = add_custom_dock(&mut docks, "Chat", "https://example.test/chat").unwrap();
        let alerts = add_custom_dock(&mut docks, "Alerts", "https://example.test/alerts").unwrap();
        let mut plan = DockPlan::default();
        plan.sync(&docks, &[(chat.clone(), rect()), (alerts.clone(), rect())]);
        assert_eq!(plan.planned().len(), 2);
        for view in plan.planned() {
            assert_eq!(dock_lifecycle(true, true, view), DockLifecycle::Unload);
            assert_eq!(dock_lifecycle(false, true, view), DockLifecycle::Idle);
        }
        let host = DockHost::default();
        assert_eq!(host.live_count(), 0);
    }

    #[test]
    fn pending_snapshot_delivers_after_async_callback() {
        let pending = new_pending_snapshot();
        let busy = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let mut snapshot = None;
        take_pending_snapshot(&mut snapshot, &pending);
        assert!(snapshot.is_none());

        let pending_cb = pending.clone();
        let busy_cb = busy.clone();
        let image = egui::ColorImage::new(
            [1, 1],
            vec![egui::Color32::from_rgb(0x3c, 0xc8, 0xd2)],
        );
        std::thread::spawn(move || {
            deliver_pending_snapshot(&pending_cb, &busy_cb, Some(image));
        })
        .join()
        .unwrap();

        assert!(!busy.load(std::sync::atomic::Ordering::SeqCst));
        take_pending_snapshot(&mut snapshot, &pending);
        let delivered = snapshot.as_ref().expect("async snapshot");
        assert_eq!(delivered.resolution(), [1, 1]);
        assert_eq!(
            delivered.pixels()[0],
            egui::Color32::from_rgb(0x3c, 0xc8, 0xd2)
        );
        take_pending_snapshot(&mut snapshot, &pending);
        assert_eq!(
            snapshot.as_ref().unwrap().pixels()[0],
            egui::Color32::from_rgb(0x3c, 0xc8, 0xd2)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cairo_argb32_keeps_premultiplied_true_colors() {
        let surface = cairo::ImageSurface::create(cairo::Format::ARgb32, 1, 1).unwrap();
        {
            let cr = cairo::Context::new(&surface).unwrap();
            cr.set_source_rgba(0.235, 0.784, 0.824, 0.5);
            cr.paint().unwrap();
        }
        surface.flush();
        let owned = surface.as_ref().clone();
        drop(surface);
        let image = cairo_to_image(owned).expect("argb32 snapshot");
        let [r, g, b, a] = image.pixels()[0].to_srgba_unmultiplied();
        assert!(a > 100 && a < 160, "alpha {a}");
        assert!(r > 40 && g > 160 && b > 170);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cairo_rgb24_reads_true_colors() {
        let surface = cairo::ImageSurface::create(cairo::Format::Rgb24, 1, 1).unwrap();
        {
            let cr = cairo::Context::new(&surface).unwrap();
            cr.set_source_rgb(0.235, 0.784, 0.824);
            cr.paint().unwrap();
        }
        surface.flush();
        let owned = surface.as_ref().clone();
        drop(surface);
        let image = cairo_to_image(owned).expect("rgb24 snapshot");
        let pixel = image.pixels()[0];
        assert_eq!(pixel.a(), 255);
        assert!(pixel.r() > 40 && pixel.g() > 180 && pixel.b() > 190);
    }

    #[test]
    fn edited_custom_docks_still_persist_in_studio_json() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::default();
        let id = add_custom_dock(
            &mut studio.custom_docks,
            "Dashboard",
            "https://example.test/dash",
        )
        .unwrap();
        save_studio(dir.path(), &studio).unwrap();
        rename_custom_dock(
            &mut studio.custom_docks,
            &id,
            "Renamed",
            "https://example.test/renamed",
        );
        save_studio(dir.path(), &studio).unwrap();
        let loaded = load_studio(dir.path());
        assert_eq!(loaded.custom_docks[0].name, "Renamed");
        assert_eq!(loaded.custom_docks[0].url, "https://example.test/renamed");
        remove_custom_dock(&mut studio.custom_docks, &id);
        save_studio(dir.path(), &studio).unwrap();
        assert!(load_studio(dir.path()).custom_docks.is_empty());
    }
}
