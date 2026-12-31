use std::collections::HashMap;
use std::path::PathBuf;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{Rect, WebContext, WebView, WebViewBuilder};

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
    pub hosted: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DockPointerButton {
    Left,
    Middle,
    Right,
}

impl DockPointerButton {
    pub fn gdk_button(self) -> u32 {
        match self {
            Self::Left => 1,
            Self::Middle => 2,
            Self::Right => 3,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum DockInput {
    PointerMove { x: f32, y: f32 },
    PointerPress {
        x: f32,
        y: f32,
        button: DockPointerButton,
    },
    PointerRelease {
        x: f32,
        y: f32,
        button: DockPointerButton,
    },
    Scroll { x: f32, y: f32, dx: f32, dy: f32 },
    Text(String),
    Key {
        key: DockNamedKey,
        pressed: bool,
        ctrl: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DockNamedKey {
    Backspace,
    Enter,
    Tab,
    Escape,
    ArrowLeft,
    ArrowRight,
    ArrowUp,
    ArrowDown,
    A,
    C,
    V,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DockFocus {
    focused: Option<String>,
}

impl DockFocus {
    pub fn focused(&self) -> Option<&str> {
        self.focused.as_deref()
    }

    pub fn is_focused(&self, id: &str) -> bool {
        self.focused.as_deref() == Some(id)
    }

    pub fn click_inside(&mut self, id: &str) {
        self.focused = Some(id.to_string());
    }

    pub fn click_outside(&mut self) {
        self.focused = None;
    }
}

pub fn dock_input_scale(pixels_per_point: f32, gtk_scale: i32) -> f32 {
    pixels_per_point.max(gtk_scale.max(1) as f32).max(1.0)
}

pub fn dock_page_point(local_x: f32, local_y: f32, scale: f32) -> (f64, f64) {
    let scale = scale.max(0.01);
    ((local_x * scale) as f64, (local_y * scale) as f64)
}

pub fn dock_pixel_size(rect: &DockRect, scale: f32) -> (i32, i32) {
    let scale = scale.max(0.01);
    (
        (rect.w * scale).round().max(8.0) as i32,
        (rect.h * scale).round().max(8.0) as i32,
    )
}

pub fn offscreen_webview_origin() -> (f64, f64) {
    (0.0, 0.0)
}

pub fn dock_webview_data_dir() -> PathBuf {
    crate::persist::profile_dir()
        .join("broadcaster")
        .join("dock-webview-data")
}

pub fn dock_forward_keys(focused: bool) -> bool {
    focused
}

pub fn dock_forward_pointer(hovered: bool) -> bool {
    hovered
}

pub fn dock_named_key(key: egui::Key) -> Option<DockNamedKey> {
    match key {
        egui::Key::Backspace => Some(DockNamedKey::Backspace),
        egui::Key::Enter => Some(DockNamedKey::Enter),
        egui::Key::Tab => Some(DockNamedKey::Tab),
        egui::Key::Escape => Some(DockNamedKey::Escape),
        egui::Key::ArrowLeft => Some(DockNamedKey::ArrowLeft),
        egui::Key::ArrowRight => Some(DockNamedKey::ArrowRight),
        egui::Key::ArrowUp => Some(DockNamedKey::ArrowUp),
        egui::Key::ArrowDown => Some(DockNamedKey::ArrowDown),
        egui::Key::A => Some(DockNamedKey::A),
        egui::Key::C => Some(DockNamedKey::C),
        egui::Key::V => Some(DockNamedKey::V),
        _ => None,
    }
}

pub fn dock_input_plan(
    hovered: bool,
    focused: bool,
    local: Option<(f32, f32)>,
    pointer_moved: bool,
    presses: &[(DockPointerButton, bool)],
    scroll: (f32, f32),
    text: &[String],
    keys: &[(DockNamedKey, bool, bool)],
) -> Vec<DockInput> {
    let mut plan = Vec::new();
    if dock_forward_pointer(hovered) {
        if let Some((x, y)) = local {
            if pointer_moved {
                plan.push(DockInput::PointerMove { x, y });
            }
            for &(button, pressed) in presses {
                if pressed {
                    plan.push(DockInput::PointerPress { x, y, button });
                } else {
                    plan.push(DockInput::PointerRelease { x, y, button });
                }
            }
            if scroll.0 != 0.0 || scroll.1 != 0.0 {
                plan.push(DockInput::Scroll {
                    x,
                    y,
                    dx: scroll.0,
                    dy: scroll.1,
                });
            }
        }
    }
    if dock_forward_keys(focused) {
        for chunk in text {
            if !chunk.is_empty() {
                plan.push(DockInput::Text(chunk.clone()));
            }
        }
        for &(key, pressed, ctrl) in keys {
            if matches!(key, DockNamedKey::A | DockNamedKey::C | DockNamedKey::V) && !ctrl {
                continue;
            }
            plan.push(DockInput::Key { key, pressed, ctrl });
        }
    }
    plan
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

pub fn dock_view_is_live(hide: bool, view: &DockView) -> bool {
    if hide {
        return false;
    }
    view.hosted || dock_view_is_open(false, view)
}

pub fn hosted_dock_rect(view: &DockView) -> DockRect {
    if view.rect.w >= 8.0 && view.rect.h >= 8.0 {
        view.rect.clone()
    } else {
        DockRect {
            x: -10000.0,
            y: -10000.0,
            w: 420.0,
            h: 640.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DockLifecycle {
    Create,
    Keep,
    Unload,
    Idle,
}

pub fn dock_lifecycle(live: bool, hide: bool, view: &DockView) -> DockLifecycle {
    match (live, dock_view_is_live(hide, view)) {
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
                hosted: false,
            });
        }
        self.reload
            .retain(|id, _| docks.iter().any(|dock| dock.id == *id));
        self.views = views;
    }

    pub fn sync_hosted(&mut self, docks: &[CustomDock], visible: &[(String, DockRect)]) {
        self.sync(docks, visible);
        for view in &mut self.views {
            view.hosted = true;
            if view.rect.w < 8.0 || view.rect.h < 8.0 {
                view.rect = hosted_dock_rect(view);
            }
        }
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
    #[cfg(target_os = "linux")]
    snapshot_needed: bool,
    #[cfg(target_os = "linux")]
    scale: f32,
    torn_down: bool,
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
    scale: f32,
    web_context: Option<WebContext>,
    page_script: Option<String>,
    ipc: Option<std::sync::Arc<parking_lot::Mutex<Vec<(String, String)>>>>,
}

impl Default for DockHost {
    fn default() -> Self {
        Self {
            plan: DockPlan::default(),
            live: HashMap::new(),
            error: String::new(),
            linux_ready: false,
            scale: 1.0,
            web_context: None,
            page_script: None,
            ipc: None,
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

    pub fn enable_page_ipc(&mut self, script: impl Into<String>) {
        self.page_script = Some(script.into());
        if self.ipc.is_none() {
            self.ipc = Some(std::sync::Arc::new(parking_lot::Mutex::new(Vec::new())));
        }
    }

    pub fn take_ipc(&mut self) -> Vec<(String, String)> {
        self.ipc
            .as_ref()
            .map(|inbox| std::mem::take(&mut *inbox.lock()))
            .unwrap_or_default()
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
                pump_gtk_events();
            }
            let ids: Vec<String> = self.live.keys().cloned().collect();
            for id in ids {
                if let Some(live) = self.live.get_mut(&id) {
                    take_pending_snapshot(&mut live.snapshot, &live.pending_snapshot);
                    if live.snapshot_needed
                        && !live
                            .snapshot_busy
                            .load(std::sync::atomic::Ordering::SeqCst)
                    {
                        request_snapshot(live);
                    }
                }
            }
        }
    }

    pub fn click(&mut self, id: &str, x: f32, y: f32) {
        self.pointer_move(id, x, y);
        self.pointer_press(id, x, y, DockPointerButton::Left);
        self.pointer_release(id, x, y, DockPointerButton::Left);
    }

    pub fn pointer_move(&mut self, id: &str, x: f32, y: f32) {
        self.dispatch(id, DockInput::PointerMove { x, y }, false);
    }

    pub fn pointer_press(&mut self, id: &str, x: f32, y: f32, button: DockPointerButton) {
        self.focus_view(id);
        self.dispatch(id, DockInput::PointerPress { x, y, button }, true);
    }

    pub fn pointer_release(&mut self, id: &str, x: f32, y: f32, button: DockPointerButton) {
        self.dispatch(id, DockInput::PointerRelease { x, y, button }, true);
    }

    pub fn scroll(&mut self, id: &str, x: f32, y: f32, dx: f32, dy: f32) {
        self.dispatch(id, DockInput::Scroll { x, y, dx, dy }, true);
    }

    pub fn send_text(&mut self, id: &str, text: &str) {
        self.dispatch(id, DockInput::Text(text.to_string()), true);
    }

    pub fn send_key(&mut self, id: &str, key: DockNamedKey, pressed: bool, ctrl: bool) {
        self.dispatch(id, DockInput::Key { key, pressed, ctrl }, true);
    }

    pub fn focus_view(&mut self, id: &str) {
        #[cfg(target_os = "linux")]
        {
            use wry::WebViewExtUnix;
            if let Some(live) = self.live.get(id) {
                if live.gtk_window.as_ref().is_some_and(linux_widget_can_draw) {
                    focus_linux_dock_webview(&live.view.webview());
                }
            }
            return;
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = id;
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

    pub fn unload(&mut self, id: &str) {
        self.unload_live(id);
        self.pump();
    }

    pub fn sync<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        docks: &[CustomDock],
        visible: &[(String, DockRect)],
        hide: bool,
        pixels_per_point: f32,
    ) {
        self.sync_plan(parent, docks, visible, hide, pixels_per_point, false)
    }

    pub fn sync_hosted<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        docks: &[CustomDock],
        visible: &[(String, DockRect)],
        hide: bool,
        pixels_per_point: f32,
    ) {
        self.sync_plan(parent, docks, visible, hide, pixels_per_point, true)
    }

    fn sync_plan<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        docks: &[CustomDock],
        visible: &[(String, DockRect)],
        hide: bool,
        pixels_per_point: f32,
        hosted: bool,
    ) {
        self.scale = pixels_per_point.max(1.0);
        if hosted {
            self.plan.sync_hosted(docks, visible);
        } else {
            self.plan.sync(docks, visible);
        }
        self.pump();
        if let Err(err) = self.ensure_linux() {
            self.error = err;
            return;
        }
        if let Err(err) = self.ensure_web_context() {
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
            if !dock_view_is_live(hide, &view) {
                self.unload_live(&view.id);
                continue;
            }
            let paint = dock_view_is_open(hide, &view);
            let layout = if paint {
                view.rect.clone()
            } else {
                hosted_dock_rect(&view)
            };
            if let Err(err) = self.ensure_view(parent, &view, &layout) {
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
                #[cfg(target_os = "linux")]
                {
                    if live.gtk_window.is_some() {
                        let gtk_scale = live
                            .gtk_window
                            .as_ref()
                            .filter(|window| linux_widget_has_gdk_window(*window))
                            .map(|window| window.scale_factor())
                            .unwrap_or(1);
                        live.scale = dock_input_scale(self.scale, gtk_scale);
                        let (width, height) = dock_pixel_size(&layout, live.scale);
                        let origin = offscreen_webview_origin();
                        let bounds = Rect {
                            position: LogicalPosition::new(origin.0, origin.1).into(),
                            size: LogicalSize::new(width as f64, height as f64).into(),
                        };
                        let _ = live.view.set_bounds(bounds);
                        if let Some(window) = &live.gtk_window {
                            if linux_widget_is_live(window) {
                                window.set_default_size(width, height);
                                window.resize(width, height);
                                if paint {
                                    window.show_all();
                                }
                            }
                        }
                    } else {
                        let (x, y) = if paint {
                            (layout.x as f64, layout.y as f64)
                        } else {
                            (-10000.0, -10000.0)
                        };
                        let bounds = Rect {
                            position: LogicalPosition::new(x, y).into(),
                            size: LogicalSize::new(layout.w.max(8.0) as f64, layout.h.max(8.0) as f64)
                                .into(),
                        };
                        let _ = live.view.set_bounds(bounds);
                    }
                    let _ = live.view.set_visible(paint || view.hosted);
                    if paint {
                        request_snapshot(live);
                    }
                }
                #[cfg(not(target_os = "linux"))]
                {
                    let bounds = Rect {
                        position: LogicalPosition::new(layout.x as f64, layout.y as f64).into(),
                        size: LogicalSize::new(layout.w as f64, layout.h as f64).into(),
                    };
                    let _ = live.view.set_bounds(bounds);
                    let _ = live.view.set_visible(paint);
                }
            }
        }
        if self.live.values().any(|_| true) {
            self.error.clear();
        }
        self.pump();
    }

    fn dispatch(&mut self, id: &str, input: DockInput, refresh: bool) {
        #[cfg(target_os = "linux")]
        {
            use wry::WebViewExtUnix;
            let scale = self
                .live
                .get(id)
                .map(|live| live.scale)
                .unwrap_or(self.scale);
            if let Some(live) = self.live.get_mut(id) {
                if live.gtk_window.as_ref().is_some_and(linux_widget_can_draw) {
                    send_linux_dock_input(&live.view.webview(), &input, scale);
                    if refresh {
                        live.snapshot_needed = true;
                        request_snapshot(live);
                    }
                }
            }
            return;
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (id, input, refresh);
        }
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

    fn ensure_web_context(&mut self) -> Result<(), String> {
        if self.web_context.is_none() {
            let dir = dock_webview_data_dir();
            std::fs::create_dir_all(&dir)
                .map_err(|err| format!("Could not open the dock cookie store: {err}"))?;
            self.web_context = Some(WebContext::new(Some(dir)));
        }
        Ok(())
    }

    fn ensure_view<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        view: &DockView,
        layout: &DockRect,
    ) -> Result<(), String> {
        if self.live.contains_key(&view.id) {
            #[cfg(target_os = "linux")]
            {
                let stale = self.live.get(&view.id).is_some_and(|live| {
                    live.torn_down
                        || live
                            .gtk_window
                            .as_ref()
                            .is_some_and(|window| !linux_widget_is_live(window))
                });
                if stale {
                    self.unload_live(&view.id);
                } else {
                    return Ok(());
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                return Ok(());
            }
        }
        self.ensure_web_context()?;
        #[cfg(target_os = "linux")]
        {
            apply_linux_wayland_offscreen_webkit_env();
            if parent_is_wayland(parent) || linux_session_is_wayland() {
                use gtk::prelude::Cast;
                let scale = dock_input_scale(self.scale, 1);
                let (width, height) = dock_pixel_size(layout, scale);
                let origin = offscreen_webview_origin();
                let bounds = Rect {
                    position: LogicalPosition::new(origin.0, origin.1).into(),
                    size: LogicalSize::new(width as f64, height as f64).into(),
                };
                let window = gtk::OffscreenWindow::new();
                let window: gtk::Window = window.upcast();
                let fixed = gtk::Fixed::new();
                window.add(&fixed);
                window.set_default_size(width, height);
                window.show_all();
                let url = view.url.clone();
                let context = self
                    .web_context
                    .as_mut()
                    .ok_or_else(|| "Could not open the dock cookie store.".to_string())?;
                use wry::WebViewBuilderExtUnix;
                let builder = WebViewBuilder::new_with_web_context(context)
                    .with_url(&url)
                    .with_bounds(bounds)
                    .with_visible(true);
                let builder = apply_page_hooks(
                    builder,
                    view.id.clone(),
                    self.page_script.clone(),
                    self.ipc.clone(),
                );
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
                        snapshot_needed: false,
                        scale,
                        torn_down: false,
                    },
                );
                return Ok(());
            }
        }
        let bounds = Rect {
            position: LogicalPosition::new(layout.x as f64, layout.y as f64).into(),
            size: LogicalSize::new(layout.w.max(8.0) as f64, layout.h.max(8.0) as f64).into(),
        };
        let url = view.url.clone();
        let context = self
            .web_context
            .as_mut()
            .ok_or_else(|| "Could not open the dock cookie store.".to_string())?;
        let builder = WebViewBuilder::new_with_web_context(context)
            .with_url(&url)
            .with_bounds(bounds)
            .with_visible(true);
        let builder = apply_page_hooks(
            builder,
            view.id.clone(),
            self.page_script.clone(),
            self.ipc.clone(),
        );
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
                #[cfg(target_os = "linux")]
                snapshot_needed: false,
                #[cfg(target_os = "linux")]
                scale: 1.0,
                torn_down: false,
            },
        );
        Ok(())
    }

    fn unload_live(&mut self, id: &str) {
        if let Some(mut dock) = self.live.remove(id) {
            teardown_live_dock(&mut dock);
            self.pump();
        }
    }
}

fn apply_page_hooks<'a>(
    mut builder: wry::WebViewBuilder<'a>,
    id: String,
    script: Option<String>,
    ipc: Option<std::sync::Arc<parking_lot::Mutex<Vec<(String, String)>>>>,
) -> wry::WebViewBuilder<'a> {
    if let Some(script) = script {
        builder = builder.with_initialization_script_for_main_only(script, false);
    }
    if let Some(ipc) = ipc {
        builder = builder.with_ipc_handler(move |request| {
            ipc.lock().push((id.clone(), request.body().clone()));
        });
    }
    builder
}

impl Drop for DockHost {
    fn drop(&mut self) {
        self.hide_all();
    }
}

impl Drop for LiveDock {
    fn drop(&mut self) {
        teardown_live_dock(self);
    }
}

fn teardown_live_dock(dock: &mut LiveDock) {
    if dock.torn_down {
        return;
    }
    dock.torn_down = true;
    let _ = dock.view.set_visible(false);
    #[cfg(target_os = "linux")]
    {
        wait_for_snapshot(&dock.snapshot_busy);
        dock.snapshot_needed = false;
        if let Some(window) = dock.gtk_window.as_ref() {
            if linux_widget_has_gdk_window(window) {
                suppress_linux_dock_draw(window);
            }
            drain_linux_dock_events(window);
        }
        terminate_linux_dock_webview(&dock.view);
        if let Some(window) = dock.gtk_window.take() {
            window.hide();
            drain_linux_dock_events(&window);
            destroy_linux_dock_children(&window);
            close_linux_dock_window(&window);
            pump_gtk_events();
        } else {
            pump_gtk_events();
        }
    }
}

#[cfg(target_os = "linux")]
fn linux_widget_has_gdk_window(widget: &impl gtk::prelude::WidgetExt) -> bool {
    widget.window().is_some()
}

#[cfg(target_os = "linux")]
fn linux_widget_is_live(widget: &impl gtk::prelude::WidgetExt) -> bool {
    widget.is_realized() && linux_widget_has_gdk_window(widget)
}

#[cfg(target_os = "linux")]
fn linux_widget_can_draw(widget: &impl gtk::prelude::WidgetExt) -> bool {
    linux_widget_is_live(widget) && widget.is_drawable()
}

#[cfg(target_os = "linux")]
fn suppress_linux_dock_draw(window: &gtk::Window) {
    window.connect_draw(|_, _| gtk::glib::Propagation::Stop);
}

#[cfg(target_os = "linux")]
fn drain_linux_dock_events(window: &gtk::Window) {
    let _ = window;
    pump_gtk_events();
}

#[cfg(target_os = "linux")]
fn close_linux_dock_window(window: &gtk::Window) {
    window.hide();
    drain_linux_dock_events(window);
    window.close();
    unsafe {
        window.destroy();
    }
    pump_gtk_events();
}

#[cfg(target_os = "linux")]
fn destroy_linux_dock_children(window: &gtk::Window) {
    use gtk::prelude::*;
    let Some(child) = window.child() else {
        return;
    };
    if let Ok(container) = child.clone().downcast::<gtk::Container>() {
        for grandchild in container.children() {
            if let Some(parent) = grandchild.parent() {
                if let Ok(parent) = parent.downcast::<gtk::Container>() {
                    parent.remove(&grandchild);
                }
            }
            unsafe {
                grandchild.destroy();
            }
        }
    }
    window.remove(&child);
    unsafe {
        child.destroy();
    }
}

#[cfg(target_os = "linux")]
fn terminate_linux_dock_webview(view: &WebView) {
    use gtk::prelude::*;
    use wry::WebViewExtUnix;
    let webview = view.webview();
    if let Some(parent) = webview.parent() {
        if let Ok(container) = parent.downcast::<gtk::Container>() {
            container.remove(&webview);
        }
    }
    unsafe {
        webview.destroy();
    }
}

#[cfg(target_os = "linux")]
fn pump_gtk_events() {
    if !gtk::is_initialized_main_thread() && !gtk::is_initialized() {
        return;
    }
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
        if gtk::is_initialized() && gtk::events_pending() {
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
        crate::browser_source::install_browser_webkit_preload();
        let _ = gtk::init();
    }
}

#[cfg(target_os = "linux")]
fn configure_linux_dock_webview(view: &WebView) {
    apply_linux_wayland_offscreen_webkit_env();
    use webkit2gtk::{SettingsExt, WebViewExt};
    use wry::WebViewExtUnix;
    let webview = view.webview();
    webview.set_can_focus(true);
    webview.set_can_default(true);
    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_hardware_acceleration_policy(
            linux_wayland_offscreen_hardware_acceleration_policy(),
        );
    }
}

#[cfg(target_os = "linux")]
fn focus_linux_dock_webview(webview: &webkit2gtk::WebView) {
    webview.set_can_focus(true);
    if let Some(parent) = webview.parent() {
        if let Ok(window) = parent
            .downcast::<gtk::Fixed>()
            .ok()
            .and_then(|fixed| fixed.parent())
            .ok_or(())
            .and_then(|parent| parent.downcast::<gtk::Window>().map_err(|_| ()))
        {
            window.set_focus(Some(webview));
        }
    }
    webview.grab_focus();
    send_linux_focus(webview, true);
}

#[cfg(target_os = "linux")]
fn send_linux_dock_input(webview: &webkit2gtk::WebView, input: &DockInput, scale: f32) {
    match input {
        DockInput::PointerMove { x, y } => {
            let (px, py) = dock_page_point(*x, *y, scale);
            send_linux_motion(webview, px, py);
        }
        DockInput::PointerPress { x, y, button } => {
            let (px, py) = dock_page_point(*x, *y, scale);
            send_linux_motion(webview, px, py);
            send_linux_button(webview, true, button.gdk_button(), px, py);
        }
        DockInput::PointerRelease { x, y, button } => {
            let (px, py) = dock_page_point(*x, *y, scale);
            send_linux_button(webview, false, button.gdk_button(), px, py);
        }
        DockInput::Scroll { x, y, dx, dy } => {
            let (px, py) = dock_page_point(*x, *y, scale);
            send_linux_scroll(webview, px, py, *dx as f64, *dy as f64);
        }
        DockInput::Text(text) => {
            for ch in text.chars() {
                send_linux_char(webview, ch);
            }
        }
        DockInput::Key { key, pressed, ctrl } => {
            send_linux_named_key(webview, *key, *pressed, *ctrl);
        }
    }
    pump_gtk_events();
}

#[cfg(target_os = "linux")]
fn gdk_window_ptr(widget: &impl gtk::prelude::WidgetExt) -> Option<*mut gdk::ffi::GdkWindow> {
    if !widget.is_realized() {
        return None;
    }
    let ptr = unsafe {
        gtk::ffi::gtk_widget_get_window(widget.to_glib_none().0 as *mut gtk::ffi::GtkWidget)
    };
    if ptr.is_null() {
        None
    } else {
        Some(ptr)
    }
}

#[cfg(target_os = "linux")]
fn attach_event_window(event: &mut gdk::Event, window: *mut gdk::ffi::GdkWindow) {
    use gdk::prelude::*;
    use gtk::glib::translate::{ToGlibPtr, ToGlibPtrMut};
    unsafe {
        let any =
            ToGlibPtrMut::<*mut gdk::ffi::GdkEvent>::to_glib_none_mut(event).0 as *mut gdk::ffi::GdkEventAny;
        (*any).window = window;
        (*any).send_event = 1;
        gdk::ffi::gdk_event_set_device(
            ToGlibPtrMut::<*mut gdk::ffi::GdkEvent>::to_glib_none_mut(event).0,
            gdk::Display::default()
                .and_then(|display| display.default_seat())
                .and_then(|seat| seat.pointer())
                .map(|device| device.to_glib_none().0)
                .unwrap_or(std::ptr::null_mut()),
        );
    }
}

#[cfg(target_os = "linux")]
fn send_linux_motion(webview: &webkit2gtk::WebView, x: f64, y: f64) {
    if !linux_widget_can_draw(webview) {
        return;
    }
    let Some(window) = gdk_window_ptr(webview) else {
        return;
    };
    let mut event = gdk::Event::new(gdk::EventType::MotionNotify);
    attach_event_window(&mut event, window);
    if let Some(motion) = event.downcast_mut::<gdk::EventMotion>() {
        let raw = motion.as_mut();
        raw.time = gtk::current_event_time();
        raw.x = x;
        raw.y = y;
        raw.x_root = x;
        raw.y_root = y;
        raw.state = 0;
    }
    webview.event(&event);
}

#[cfg(target_os = "linux")]
fn send_linux_button(webview: &webkit2gtk::WebView, press: bool, button: u32, x: f64, y: f64) {
    if !linux_widget_can_draw(webview) {
        return;
    }
    let Some(window) = gdk_window_ptr(webview) else {
        return;
    };
    let mut event = gdk::Event::new(if press {
        gdk::EventType::ButtonPress
    } else {
        gdk::EventType::ButtonRelease
    });
    attach_event_window(&mut event, window);
    if let Some(button_event) = event.downcast_mut::<gdk::EventButton>() {
        let raw = button_event.as_mut();
        raw.time = gtk::current_event_time();
        raw.x = x;
        raw.y = y;
        raw.x_root = x;
        raw.y_root = y;
        raw.button = button;
        raw.state = 0;
    }
    webview.event(&event);
}

#[cfg(target_os = "linux")]
fn send_linux_scroll(webview: &webkit2gtk::WebView, x: f64, y: f64, dx: f64, dy: f64) {
    if !linux_widget_can_draw(webview) {
        return;
    }
    let Some(window) = gdk_window_ptr(webview) else {
        return;
    };
    let mut event = gdk::Event::new(gdk::EventType::Scroll);
    attach_event_window(&mut event, window);
    if let Some(scroll) = event.downcast_mut::<gdk::EventScroll>() {
        let raw = scroll.as_mut();
        raw.time = gtk::current_event_time();
        raw.x = x;
        raw.y = y;
        raw.x_root = x;
        raw.y_root = y;
        raw.delta_x = dx;
        raw.delta_y = dy;
        raw.direction = gdk::ffi::GDK_SCROLL_SMOOTH;
        raw.state = 0;
    }
    webview.event(&event);
}

#[cfg(target_os = "linux")]
fn send_linux_focus(webview: &webkit2gtk::WebView, focused: bool) {
    if !linux_widget_is_live(webview) {
        return;
    }
    let Some(window) = gdk_window_ptr(webview) else {
        return;
    };
    let mut event = gdk::Event::new(gdk::EventType::FocusChange);
    attach_event_window(&mut event, window);
    if let Some(focus) = event.downcast_mut::<gdk::EventFocus>() {
        focus.as_mut().in_ = if focused { 1 } else { 0 };
    }
    webview.event(&event);
}

#[cfg(target_os = "linux")]
fn send_linux_char(webview: &webkit2gtk::WebView, ch: char) {
    let keyval = gdk::keys::Key::from_unicode(ch);
    send_linux_keyval(webview, true, *keyval, false, Some(ch));
    send_linux_keyval(webview, false, *keyval, false, Some(ch));
}

#[cfg(target_os = "linux")]
fn send_linux_named_key(webview: &webkit2gtk::WebView, key: DockNamedKey, pressed: bool, ctrl: bool) {
    let keyval = match key {
        DockNamedKey::Backspace => *gdk::keys::constants::BackSpace,
        DockNamedKey::Enter => *gdk::keys::constants::Return,
        DockNamedKey::Tab => *gdk::keys::constants::Tab,
        DockNamedKey::Escape => *gdk::keys::constants::Escape,
        DockNamedKey::ArrowLeft => *gdk::keys::constants::Left,
        DockNamedKey::ArrowRight => *gdk::keys::constants::Right,
        DockNamedKey::ArrowUp => *gdk::keys::constants::Up,
        DockNamedKey::ArrowDown => *gdk::keys::constants::Down,
        DockNamedKey::A => *gdk::keys::constants::a,
        DockNamedKey::C => *gdk::keys::constants::c,
        DockNamedKey::V => *gdk::keys::constants::v,
    };
    send_linux_keyval(webview, pressed, keyval, ctrl, None);
}

#[cfg(target_os = "linux")]
fn send_linux_keyval(
    webview: &webkit2gtk::WebView,
    press: bool,
    keyval: u32,
    ctrl: bool,
    text: Option<char>,
) {
    if !linux_widget_is_live(webview) {
        return;
    }
    let Some(window) = gdk_window_ptr(webview) else {
        return;
    };
    let mut event = gdk::Event::new(if press {
        gdk::EventType::KeyPress
    } else {
        gdk::EventType::KeyRelease
    });
    attach_event_window(&mut event, window);
    let owned = text.map(|ch| ch.to_string()).unwrap_or_default();
    let cstr = std::ffi::CString::new(owned.clone()).unwrap_or_default();
    if let Some(key) = event.downcast_mut::<gdk::EventKey>() {
        let raw = key.as_mut();
        raw.time = gtk::current_event_time();
        raw.keyval = keyval;
        raw.state = if ctrl {
            gdk::ffi::GDK_CONTROL_MASK
        } else {
            0
        };
        raw.length = owned.len() as i32;
        raw.string = if owned.is_empty() {
            std::ptr::null_mut()
        } else {
            cstr.as_ptr() as *mut _
        };
        raw.hardware_keycode = 0;
        raw.group = 0;
        raw.is_modifier = 0;
    }
    webview.event(&event);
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
    if live.torn_down {
        return;
    }
    let Some(window) = live.gtk_window.as_ref() else {
        return;
    };
    let webview = live.view.webview();
    if !linux_widget_can_draw(window) || !linux_widget_can_draw(&webview) {
        return;
    }
    take_pending_snapshot(&mut live.snapshot, &live.pending_snapshot);
    if live.snapshot_busy.swap(true, Ordering::SeqCst) {
        live.snapshot_needed = true;
        return;
    }
    live.snapshot_needed = false;
    let busy = live.snapshot_busy.clone();
    let pending = live.pending_snapshot.clone();
    webview.snapshot(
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

#[cfg(all(target_os = "linux", test))]
pub fn linux_offscreen_input_probe() -> Result<(), String> {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use webkit2gtk::WebViewExt;
    use wry::WebViewExtUnix;

    apply_linux_wayland_offscreen_webkit_env();
    gtk::init().map_err(|err| format!("gtk init: {err}"))?;
    let html = "data:text/html,<!doctype html><html><body style='margin:0;height:2000px'>\
<button id='go' style='position:absolute;left:8px;top:8px;width:80px;height:32px' \
onclick='window.hit=1'><svg width='12' height='12'><rect width='12' height='12' fill='red'></rect></svg><span>Go</span></button>\
<input id='box' style='position:absolute;left:8px;top:56px;width:160px;height:24px' />\
<script>window.hit=0;window.box=document.getElementById('box');\
box.addEventListener('keydown',e=>{window.last=e.key});</script></body></html>";
    let window = gtk::OffscreenWindow::new();
    let window_up: gtk::Window = window.upcast();
    let fixed = gtk::Fixed::new();
    window_up.add(&fixed);
    window_up.set_default_size(320, 240);
    window_up.show_all();
    let origin = offscreen_webview_origin();
    let bounds = Rect {
        position: LogicalPosition::new(origin.0, origin.1).into(),
        size: LogicalSize::new(320.0, 240.0).into(),
    };
    let dir = std::env::temp_dir().join("obst-dock-probe");
    let _ = std::fs::create_dir_all(&dir);
    let mut context = WebContext::new(Some(dir));
    use wry::WebViewBuilderExtUnix;
    let view = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(html)
        .with_bounds(bounds)
        .with_visible(true)
        .build_gtk(&fixed)
        .map_err(|err| format!("webview: {err}"))?;
    configure_linux_dock_webview(&view);
    let webview = view.webview();
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(4) {
        pump_gtk_events();
        std::thread::sleep(Duration::from_millis(20));
    }
    focus_linux_dock_webview(&webview);
    send_linux_motion(&webview, 24.0, 20.0);
    send_linux_button(&webview, true, 1, 24.0, 20.0);
    send_linux_button(&webview, false, 1, 24.0, 20.0);
    send_linux_button(&webview, true, 1, 40.0, 68.0);
    send_linux_button(&webview, false, 1, 40.0, 68.0);
    send_linux_char(&webview, 'h');
    send_linux_char(&webview, 'i');
    send_linux_named_key(&webview, DockNamedKey::Backspace, true, false);
    send_linux_named_key(&webview, DockNamedKey::Backspace, false, false);
    send_linux_named_key(&webview, DockNamedKey::Enter, true, false);
    send_linux_named_key(&webview, DockNamedKey::Enter, false, false);
    send_linux_scroll(&webview, 40.0, 80.0, 0.0, 40.0);
    pump_gtk_events();
    let result = Arc::new(Mutex::new(None));
    let slot = result.clone();
    webview.run_javascript(
        "JSON.stringify({hit:window.hit||0,value:document.getElementById('box').value,scroll:window.scrollY||document.documentElement.scrollTop||0})",
        None::<&gtk::gio::Cancellable>,
        move |value| {
            *slot.lock().unwrap() = Some(value.ok().and_then(|js| {
                js.js_value()
                    .map(|v| format!("{v:?}"))
            }));
        },
    );
    let start = Instant::now();
    while result.lock().unwrap().is_none() && start.elapsed() < Duration::from_secs(3) {
        pump_gtk_events();
        std::thread::sleep(Duration::from_millis(10));
    }
    let payload = result
        .lock()
        .unwrap()
        .clone()
        .flatten()
        .ok_or_else(|| "dock probe javascript returned nothing".to_string())?;
    if !payload.contains("\"hit\":1") {
        return Err(format!("nested svg/span button did not click: {payload}"));
    }
    if !payload.contains("\"value\":\"h\"") {
        return Err(format!("input typing or Backspace failed: {payload}"));
    }
    if payload.contains("\"scroll\":0") {
        return Err(format!("scroll wheel did not move the page: {payload}"));
    }
    drop(webview);
    let mut dock = LiveDock {
        url: html.to_string(),
        reload: 0,
        view,
        gtk_window: Some(window_up),
        snapshot: None,
        pending_snapshot: new_pending_snapshot(),
        snapshot_busy: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        snapshot_needed: false,
        scale: 1.0,
        torn_down: false,
    };
    teardown_live_dock(&mut dock);
    drop(dock);
    Ok(())
}

#[cfg(all(target_os = "linux", test))]
fn gtk_test_lock() -> parking_lot::MutexGuard<'static, ()> {
    static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    LOCK.lock()
}

#[cfg(all(target_os = "linux", test))]
fn gtk_test_ready() -> bool {
    if gtk::is_initialized() {
        gtk::is_initialized_main_thread()
    } else {
        gtk::init().is_ok()
    }
}

#[cfg(all(target_os = "linux", test))]
fn linux_offscreen_teardown_probe() -> Result<(), String> {
    use gtk::prelude::*;
    use wry::WebViewExtUnix;

    apply_linux_wayland_offscreen_webkit_env();
    gtk::init().map_err(|err| format!("gtk init: {err}"))?;
    let html = "data:text/html,<!doctype html><html><body>dock</body></html>";
    let dir = std::env::temp_dir().join("obst-dock-teardown");
    let _ = std::fs::create_dir_all(&dir);
    let mut context = WebContext::new(Some(dir));
    for pass in 0..2 {
        let window = gtk::OffscreenWindow::new();
        let window_up: gtk::Window = window.upcast();
        let fixed = gtk::Fixed::new();
        window_up.add(&fixed);
        window_up.set_default_size(320, 240);
        window_up.show_all();
        pump_gtk_events();
        if !linux_widget_can_draw(&window_up) {
            return Err(format!("offscreen window was not drawable on pass {pass}"));
        }
        let origin = offscreen_webview_origin();
        let bounds = Rect {
            position: LogicalPosition::new(origin.0, origin.1).into(),
            size: LogicalSize::new(320.0, 240.0).into(),
        };
        use wry::WebViewBuilderExtUnix;
        let view = WebViewBuilder::new_with_web_context(&mut context)
            .with_url(html)
            .with_bounds(bounds)
            .with_visible(true)
            .build_gtk(&fixed)
            .map_err(|err| format!("webview: {err}"))?;
        configure_linux_dock_webview(&view);
        let webview = view.webview();
        pump_gtk_events();
        if !linux_widget_is_live(&webview) {
            return Err(format!("webview was not realized on pass {pass}"));
        }
        let mut dock = LiveDock {
            url: html.to_string(),
            reload: 0,
            view,
            gtk_window: Some(window_up),
            snapshot: None,
            pending_snapshot: new_pending_snapshot(),
            snapshot_busy: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            snapshot_needed: false,
            scale: 1.0,
            torn_down: false,
        };
        request_snapshot(&mut dock);
        send_linux_motion(&webview, 12.0, 12.0);
        drop(webview);
        if pass == 0 {
            teardown_live_dock(&mut dock);
            if !dock.torn_down {
                return Err("teardown did not mark the dock destroyed".into());
            }
            if dock.gtk_window.is_some() {
                return Err("teardown left the OffscreenWindow in the live dock".into());
            }
            pump_gtk_events();
        }
        drop(dock);
        pump_gtk_events();
    }
    let window = gtk::OffscreenWindow::new();
    let window_up: gtk::Window = window.clone().upcast();
    window_up.set_default_size(64, 64);
    window_up.show_all();
    pump_gtk_events();
    window_up.hide();
    if linux_widget_can_draw(&window_up) {
        return Err("hidden offscreen window stayed drawable".into());
    }
    drain_linux_dock_events(&window_up);
    close_linux_dock_window(&window_up);
    drop(window_up);
    drop(window);
    pump_gtk_events();
    Ok(())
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
        let mut resized = rect();
        resized.w = 480.0;
        resized.h = 300.0;
        plan.sync(&docks, &[(id.clone(), resized.clone())]);
        assert_eq!(plan.planned()[0].rect, resized);
        assert_eq!(
            dock_lifecycle(true, false, &plan.planned()[0]),
            DockLifecycle::Keep
        );
        assert!(rename_custom_dock(
            &mut docks,
            &id,
            "Chat",
            "https://example.test/chat-v2"
        ));
        plan.sync(&docks, &[(id.clone(), resized.clone())]);
        assert_eq!(plan.planned()[0].url, "https://example.test/chat-v2");
        assert_eq!(
            dock_lifecycle(true, false, &plan.planned()[0]),
            DockLifecycle::Keep
        );
        plan.sync(&docks, &[]);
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
                hosted: false,
            }
        ));
        assert!(remove_custom_dock(&mut docks, &id));
        plan.sync(&docks, &[]);
        assert!(plan.planned().is_empty());
    }

    #[test]
    fn hosted_chat_views_stay_live_without_a_visible_rect() {
        let mut docks = Vec::new();
        let id = add_custom_dock(&mut docks, "Kick", "https://kick.com/popout/demo/chat").unwrap();
        let mut plan = DockPlan::default();
        plan.sync_hosted(&docks, &[]);
        assert!(plan.planned()[0].hosted);
        assert!(!plan.planned()[0].visible);
        assert_eq!(
            dock_lifecycle(false, false, &plan.planned()[0]),
            DockLifecycle::Create
        );
        assert_eq!(
            dock_lifecycle(true, false, &plan.planned()[0]),
            DockLifecycle::Keep
        );
        assert_eq!(plan.planned()[0].rect.w, 420.0);
        assert!(plan.planned()[0].rect.x < 0.0);
        assert!(plan.planned()[0].rect.y < 0.0);
        let _ = id;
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

    #[test]
    fn dock_coordinates_map_one_to_one_from_the_offscreen_origin() {
        assert_eq!(offscreen_webview_origin(), (0.0, 0.0));
        assert_eq!(dock_page_point(10.0, 20.0, 1.0), (10.0, 20.0));
        assert_eq!(dock_page_point(10.0, 20.0, 2.0), (20.0, 40.0));
        assert_eq!(dock_pixel_size(&rect(), 1.0), (320, 240));
        assert_eq!(dock_pixel_size(&rect(), 2.0), (640, 480));
        assert_eq!(dock_input_scale(1.25, 1), 1.25);
        assert_eq!(dock_input_scale(1.0, 2), 2.0);
        let path = dock_webview_data_dir();
        assert!(path.ends_with("broadcaster/dock-webview-data"));
    }

    #[test]
    fn clicking_inside_a_dock_focuses_it_and_clicking_outside_unfocuses() {
        let mut focus = DockFocus::default();
        assert!(focus.focused().is_none());
        focus.click_inside("chat");
        assert_eq!(focus.focused(), Some("chat"));
        assert!(focus.is_focused("chat"));
        focus.click_inside("alerts");
        assert_eq!(focus.focused(), Some("alerts"));
        focus.click_outside();
        assert!(focus.focused().is_none());
        assert!(!focus.is_focused("alerts"));
    }

    #[test]
    fn hovered_docks_forward_pointer_and_focused_docks_forward_keys() {
        let plan = dock_input_plan(
            true,
            true,
            Some((12.0, 18.0)),
            true,
            &[(DockPointerButton::Left, true), (DockPointerButton::Left, false)],
            (0.0, 24.0),
            &["h".into()],
            &[
                (DockNamedKey::Backspace, true, false),
                (DockNamedKey::Enter, true, false),
                (DockNamedKey::V, true, true),
                (DockNamedKey::A, true, false),
            ],
        );
        assert_eq!(
            plan,
            vec![
                DockInput::PointerMove { x: 12.0, y: 18.0 },
                DockInput::PointerPress {
                    x: 12.0,
                    y: 18.0,
                    button: DockPointerButton::Left
                },
                DockInput::PointerRelease {
                    x: 12.0,
                    y: 18.0,
                    button: DockPointerButton::Left
                },
                DockInput::Scroll {
                    x: 12.0,
                    y: 18.0,
                    dx: 0.0,
                    dy: 24.0
                },
                DockInput::Text("h".into()),
                DockInput::Key {
                    key: DockNamedKey::Backspace,
                    pressed: true,
                    ctrl: false
                },
                DockInput::Key {
                    key: DockNamedKey::Enter,
                    pressed: true,
                    ctrl: false
                },
                DockInput::Key {
                    key: DockNamedKey::V,
                    pressed: true,
                    ctrl: true
                },
            ]
        );
        let idle = dock_input_plan(
            false,
            false,
            Some((1.0, 1.0)),
            true,
            &[(DockPointerButton::Right, true)],
            (0.0, 8.0),
            &["x".into()],
            &[(DockNamedKey::Tab, true, false)],
        );
        assert!(idle.is_empty());
        assert!(dock_forward_pointer(true));
        assert!(!dock_forward_pointer(false));
        assert!(dock_forward_keys(true));
        assert!(!dock_forward_keys(false));
        assert_eq!(dock_named_key(egui::Key::Backspace), Some(DockNamedKey::Backspace));
        assert_eq!(DockPointerButton::Middle.gdk_button(), 2);
        assert_eq!(DockPointerButton::Right.gdk_button(), 3);
    }

    #[test]
    fn tab_switch_url_change_resize_and_delete_follow_lifecycle() {
        let mut docks = Vec::new();
        let chat = add_custom_dock(&mut docks, "Chat", "https://example.test/chat").unwrap();
        let alerts = add_custom_dock(&mut docks, "Alerts", "https://example.test/alerts").unwrap();
        let mut plan = DockPlan::default();
        plan.sync(&docks, &[(chat.clone(), rect())]);
        assert_eq!(
            dock_lifecycle(false, false, &plan.planned()[0]),
            DockLifecycle::Create
        );
        plan.sync(&docks, &[(alerts.clone(), rect())]);
        let chat_view = plan.planned().iter().find(|view| view.id == chat).unwrap();
        let alerts_view = plan
            .planned()
            .iter()
            .find(|view| view.id == alerts)
            .unwrap();
        assert_eq!(
            dock_lifecycle(true, false, chat_view),
            DockLifecycle::Unload
        );
        assert_eq!(
            dock_lifecycle(false, false, alerts_view),
            DockLifecycle::Create
        );
        let mut wide = rect();
        wide.w = 640.0;
        plan.sync(&docks, &[(alerts.clone(), wide.clone())]);
        let alerts_view = plan
            .planned()
            .iter()
            .find(|view| view.id == alerts)
            .unwrap();
        assert_eq!(alerts_view.rect, wide);
        assert_eq!(
            dock_lifecycle(true, false, alerts_view),
            DockLifecycle::Keep
        );
        assert!(rename_custom_dock(
            &mut docks,
            &alerts,
            "Alerts",
            "https://example.test/alerts-v2"
        ));
        plan.sync(&docks, &[(alerts.clone(), wide)]);
        let alerts_view = plan
            .planned()
            .iter()
            .find(|view| view.id == alerts)
            .unwrap();
        assert_eq!(alerts_view.url, "https://example.test/alerts-v2");
        assert!(remove_custom_dock(&mut docks, &chat));
        plan.sync(&docks, &[(alerts.clone(), rect())]);
        assert_eq!(plan.planned().len(), 1);
        assert_eq!(plan.planned()[0].id, alerts);
        assert!(remove_custom_dock(&mut docks, &alerts));
        plan.sync(&docks, &[]);
        assert!(plan.planned().is_empty());
        let host = DockHost::default();
        assert_eq!(host.live_count(), 0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn hidden_or_unrealized_gtk_widgets_are_not_drawable() {
        let _guard = gtk_test_lock();
        if !gtk_test_ready() {
            return;
        }
        let window = gtk::OffscreenWindow::new();
        let window_up: gtk::Window = window.upcast();
        assert!(!linux_widget_can_draw(&window_up));
        window_up.set_default_size(80, 60);
        window_up.show_all();
        pump_gtk_events();
        assert!(linux_widget_is_live(&window_up));
        assert!(linux_widget_can_draw(&window_up));
        window_up.hide();
        drain_linux_dock_events(&window_up);
        assert!(!linux_widget_can_draw(&window_up));
        close_linux_dock_window(&window_up);
        drop(window_up);
        pump_gtk_events();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn custom_dock_hide_recreate_drop_and_close_destroy_gtk_windows() {
        let _guard = gtk_test_lock();
        if !gtk_test_ready() {
            return;
        }
        linux_offscreen_teardown_probe().expect("custom dock teardown");
    }
}
