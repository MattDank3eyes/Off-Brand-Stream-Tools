use std::fs::OpenOptions;
use std::io::Write;
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ashpd::desktop::screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType};
use parking_lot::Mutex;
use pipewire as pw;
use pw::spa;
use pw::spa::pod::Pod;

use crate::frames::{pack_video_frame, scale_rgba, FrameSlot, Picture};
use crate::persist;
use crate::{CANVAS_H, CANVAS_W};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CastKind {
    Screen,
    Window,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CastPick {
    pub active: bool,
    pub window: bool,
    pub node: u32,
}

static SCREEN_PICK: Mutex<CastPick> = Mutex::new(CastPick {
    active: false,
    window: false,
    node: 0,
});
static WINDOW_PICK: Mutex<CastPick> = Mutex::new(CastPick {
    active: false,
    window: false,
    node: 0,
});

pub fn cast_pick() -> CastPick {
    let window = WINDOW_PICK.lock().clone();
    if window.active {
        return window;
    }
    SCREEN_PICK.lock().clone()
}

fn set_cast_pick(kind: CastKind, window: bool, node: u32) {
    let pick = CastPick {
        active: true,
        window,
        node,
    };
    match kind {
        CastKind::Window => *WINDOW_PICK.lock() = pick,
        CastKind::Screen => *SCREEN_PICK.lock() = pick,
    }
}

fn clear_cast_pick(kind: CastKind) {
    match kind {
        CastKind::Window => *WINDOW_PICK.lock() = CastPick::default(),
        CastKind::Screen => *SCREEN_PICK.lock() = CastPick::default(),
    }
}

pub fn capture_log(line: &str) {
    let dir = persist::profile_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("capture.log");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

pub struct CastHandle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl CastHandle {
    pub fn from_thread(stop: Arc<AtomicBool>, join: JoinHandle<()>) -> Self {
        Self {
            stop,
            join: Some(join),
        }
    }

    pub fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub fn poll_join(&mut self) -> bool {
        let Some(join) = self.join.as_ref() else {
            return true;
        };
        if !join.is_finished() {
            return false;
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
        true
    }

    pub fn stop_and_wait(mut self) {
        self.request_stop();
        let deadline = Instant::now() + Duration::from_millis(500);
        while !self.poll_join() {
            if Instant::now() >= deadline {
                let _ = self.join.take();
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

pub fn start_screencast(
    kind: CastKind,
    slot: FrameSlot,
    note: Arc<Mutex<String>>,
) -> Result<CastHandle, String> {
    let label = match kind {
        CastKind::Screen => "screen",
        CastKind::Window => "window",
    };
    crate::brand::install_user_desktop();
    if let Ok(path) = std::env::var("GIO_LAUNCHED_DESKTOP_FILE") {
        capture_log(&format!("portal app id {label} desktop {path}"));
    }
    capture_log(&format!("start {label} capture"));
    *note.lock() = format!("Waiting for the {label} picker.");
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let join = thread::spawn(move || {
        if let Err(err) = run_capture(kind, slot, stop_thread, note.clone()) {
            capture_log(&format!("{label} capture failed: {err}"));
            *note.lock() = err;
        }
    });
    Ok(CastHandle {
        stop,
        join: Some(join),
    })
}

fn run_capture(
    kind: CastKind,
    slot: FrameSlot,
    stop: Arc<AtomicBool>,
    note: Arc<Mutex<String>>,
) -> Result<(), String> {
    let runtime = portal_runtime()?;
    let stop_portal = stop.clone();
    let opened = runtime.block_on(async {
        tokio::select! {
            result = open_portal(kind) => result,
            _ = wait_for_stop(stop_portal) => Err("Capture stopped.".into()),
            _ = tokio::time::sleep(Duration::from_secs(12)) => {
                Err("The saved window could not be restored. Capture fell back without blocking the studio.".into())
            }
        }
    });
    let (proxy, session, fd, node, window) = match opened {
        Ok(opened) => opened,
        Err(err) if kind == CastKind::Window => {
            capture_log(&format!("window restore failed: {err}; falling back"));
            *note.lock() = "Window capture fell back. Pick the window again from Properties.".into();
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    set_cast_pick(kind, window || kind == CastKind::Window, node);
    capture_log(&format!("portal stream node {node}"));
    *note.lock() = format!("PipeWire node {node}");
    let result = pull_frames(fd, node, slot, stop, note);
    clear_cast_pick(kind);
    match runtime.block_on(async {
        tokio::time::timeout(Duration::from_millis(250), session.close()).await
    }) {
        Ok(Ok(())) => capture_log("portal session closed"),
        Ok(Err(err)) => capture_log(&format!("portal session close failed: {err}")),
        Err(_) => capture_log("portal session close timed out"),
    }
    drop(session);
    drop(proxy);
    result
}

fn portal_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .thread_name("obst-portal")
                .build()
                .map_err(|err| err.to_string())
        })
        .as_ref()
        .map_err(|err| err.clone())
}

async fn open_portal(
    kind: CastKind,
) -> Result<
    (
        Screencast,
        ashpd::desktop::Session<Screencast>,
        OwnedFd,
        u32,
        bool,
    ),
    String,
> {
    let source = portal_sources(kind).await;
    match open_portal_sources(source).await {
        Ok(opened) => Ok(opened),
        Err(err)
            if kind == CastKind::Screen
                && source != SourceType::MONITOR
                && portal_rejected_sources(&err) =>
        {
            capture_log(&format!(
                "portal sources {source:?} failed: {err}; falling back to monitor"
            ));
            open_portal_sources(SourceType::MONITOR).await
        }
        Err(err) => Err(err),
    }
}

fn screen_sources(available: SourceType) -> SourceType {
    let chosen = available.intersection(SourceType::MONITOR | SourceType::WINDOW);
    if chosen.is_empty() {
        SourceType::MONITOR
    } else {
        chosen
    }
}

async fn portal_sources(kind: CastKind) -> SourceType {
    if kind == CastKind::Window {
        return SourceType::WINDOW;
    }
    let available = match Screencast::new().await {
        Ok(proxy) => proxy.available_source_types().await,
        Err(err) => Err(err),
    };
    match available {
        Ok(available) => {
            capture_log(&format!("portal available sources {available:?}"));
            screen_sources(available)
        }
        Err(err) => {
            capture_log(&format!("portal available sources failed: {err}"));
            SourceType::MONITOR | SourceType::WINDOW
        }
    }
}

async fn open_portal_sources(
    source: SourceType,
) -> Result<
    (
        Screencast,
        ashpd::desktop::Session<Screencast>,
        OwnedFd,
        u32,
        bool,
    ),
    String,
> {
    let mut last_err = String::new();
    for cursor in [CursorMode::EMBEDDED, CursorMode::HIDDEN] {
        capture_log(&format!("portal select {source:?} cursor {cursor:?}"));
        match open_portal_with_cursor(source, cursor).await {
            Ok(opened) => return Ok(opened),
            Err(err) => {
                capture_log(&format!("portal cursor {cursor:?} failed: {err}"));
                if portal_was_cancelled(&err) {
                    return Err(
                        "Screen or window capture was cancelled. The source stays in the scene."
                            .into(),
                    );
                }
                last_err = err;
            }
        }
    }
    Err(last_err)
}

pub fn portal_was_cancelled(err: &str) -> bool {
    let err = err.to_ascii_lowercase();
    err.contains("cancel") || err.contains("dismiss")
}

fn portal_rejected_sources(err: &str) -> bool {
    !portal_was_cancelled(err)
        && (err.starts_with("ScreenCast select")
            || err.starts_with("ScreenCast picker")
            || err.starts_with("ScreenCast start"))
}

async fn open_portal_with_cursor(
    source: SourceType,
    cursor: CursorMode,
) -> Result<
    (
        Screencast,
        ashpd::desktop::Session<Screencast>,
        OwnedFd,
        u32,
        bool,
    ),
    String,
> {
    let proxy = Screencast::new()
        .await
        .map_err(|e| format!("ScreenCast portal: {e}"))?;
    let session = proxy
        .create_session(Default::default())
        .await
        .map_err(|e| format!("ScreenCast session: {e}"))?;
    let selected = match proxy
        .select_sources(
            &session,
            SelectSourcesOptions::default()
                .set_cursor_mode(cursor)
                .set_sources(source)
                .set_multiple(false),
        )
        .await
    {
        Ok(request) => request,
        Err(err) => {
            let _ = session.close().await;
            return Err(format!("ScreenCast select: {err}"));
        }
    };
    if let Err(err) = selected.response() {
        let _ = session.close().await;
        return Err(format!("ScreenCast picker: {err}"));
    }
    let started = proxy.start(&session, None, Default::default()).await;
    let streams = match started {
        Ok(request) => match request.response() {
            Ok(streams) => streams,
            Err(err) => {
                let _ = session.close().await;
                return Err(format!("ScreenCast start response: {err}"));
            }
        },
        Err(err) => {
            let _ = session.close().await;
            return Err(format!("ScreenCast start: {err}"));
        }
    };
    let stream = streams
        .streams()
        .first()
        .ok_or_else(|| "The portal returned no PipeWire stream.".to_string())?;
    let node = stream.pipe_wire_node_id();
    let window = stream.source_type() == Some(SourceType::WINDOW);
    let fd = proxy
        .open_pipe_wire_remote(&session, Default::default())
        .await
        .map_err(|e| format!("PipeWire remote: {e}"))?;
    Ok((proxy, session, fd, node, window))
}

fn fit_preview(width: u32, height: u32, rgba: Vec<u8>) -> (u32, u32, Vec<u8>) {
    if width <= CANVAS_W && height <= CANVAS_H {
        return (width, height, rgba);
    }
    let scale = (CANVAS_W as f32 / width as f32).min(CANVAS_H as f32 / height as f32);
    let dw = ((width as f32) * scale).round().max(2.0) as u32;
    let dh = ((height as f32) * scale).round().max(2.0) as u32;
    let scaled = scale_rgba(&rgba, width, height, dw, dh);
    (dw, dh, scaled)
}

struct UserData {
    format: spa::param::video::VideoInfoRaw,
    slot: FrameSlot,
    logged_format: bool,
    next_frame: Instant,
}

fn pull_frames(
    fd: OwnedFd,
    node: u32,
    slot: FrameSlot,
    stop: Arc<AtomicBool>,
    note: Arc<Mutex<String>>,
) -> Result<(), String> {
    pw::init();
    let mainloop = pipewire_step("MainLoopRc::new", pw::main_loop::MainLoopRc::new(None))?;
    let context = pipewire_step("ContextRc::new", pw::context::ContextRc::new(&mainloop, None))?;
    let core = pipewire_step("connect_fd_rc", context.connect_fd_rc(fd, None))?;
    let stream = pipewire_step("StreamBox::new", pw::stream::StreamBox::new(
        &core,
        "obst-studio",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
        },
    ))?;

    let data = UserData {
        format: Default::default(),
        slot,
        logged_format: false,
        next_frame: Instant::now(),
    };
    let note_state = note.clone();
    let _listener = stream
        .add_local_listener_with_user_data(data)
        .state_changed(move |_, _, old, new| {
            capture_log(&format!("pipewire {old:?} -> {new:?}"));
            if let pw::stream::StreamState::Error(err) = new {
                *note_state.lock() = format!("Screen capture stopped: {err}");
            }
        })
        .param_changed(|_, user, id, param| {
            let Some(param) = param else { return };
            if id != spa::param::ParamType::Format.as_raw() {
                return;
            }
            let Ok((media, subtype)) = spa::param::format_utils::parse_format(param) else {
                return;
            };
            if media != spa::param::format::MediaType::Video
                || subtype != spa::param::format::MediaSubtype::Raw
            {
                return;
            }
            if user.format.parse(param).is_ok() && !user.logged_format {
                let size = user.format.size();
                capture_log(&format!(
                    "pipewire format {:?} {}x{}",
                    user.format.format(),
                    size.width,
                    size.height
                ));
                user.logged_format = true;
            }
        })
        .process(|stream, user| {
            let Some(mut buffer) = stream.dequeue_buffer() else {
                return;
            };
            let datas = buffer.datas_mut();
            if datas.is_empty() {
                return;
            }
            let data = &mut datas[0];
            let size = user.format.size();
            let width = size.width;
            let height = size.height;
            if width < 2 || height < 2 {
                return;
            }
            let now = Instant::now();
            if now < user.next_frame {
                return;
            }
            user.next_frame = now + Duration::from_millis(33);
            let stride = data.chunk().stride().unsigned_abs() as usize;
            let stride = if stride == 0 {
                (width * 4) as usize
            } else {
                stride
            };
            let offset = data.chunk().offset() as usize;
            let Some(mut rgba) = read_frame_bytes(data) else {
                capture_log(&format!(
                    "pipewire buffer had no readable pixels, type {:?}",
                    data.type_()
                ));
                return;
            };
            let format = user.format.format();
            let swap = format == spa::param::video::VideoFormat::BGRA
                || format == spa::param::video::VideoFormat::BGRx;
            let opaque_alpha = format == spa::param::video::VideoFormat::BGRx
                || format == spa::param::video::VideoFormat::RGBx;
            let row = (width as usize) * 4;
            let tight = offset == 0 && stride == row && rgba.len() >= row * height as usize;
            if tight {
                let end = row * height as usize;
                if swap || opaque_alpha {
                    for px in rgba[..end].chunks_exact_mut(4) {
                        if swap {
                            px.swap(0, 2);
                        }
                        if opaque_alpha {
                            px[3] = 255;
                        }
                    }
                }
                rgba.truncate(end);
            } else {
                let Some(packed) =
                    pack_video_frame(&rgba, width, height, stride, offset, swap, opaque_alpha)
                else {
                    capture_log("pipewire frame was shorter than the negotiated size");
                    return;
                };
                rgba = packed;
            }
            let (width, height, rgba) = fit_preview(width, height, rgba);
            user.slot.put(Picture::new(width, height, rgba));
        })
        .register()
        .map_err(|e| e.to_string())?;

    let obj = spa::pod::object!(
        spa::utils::SpaTypes::ObjectParamFormat,
        spa::param::ParamType::EnumFormat,
        spa::pod::property!(
            spa::param::format::FormatProperties::MediaType,
            Id,
            spa::param::format::MediaType::Video
        ),
        spa::pod::property!(
            spa::param::format::FormatProperties::MediaSubtype,
            Id,
            spa::param::format::MediaSubtype::Raw
        ),
        spa::pod::property!(
            spa::param::format::FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            spa::param::video::VideoFormat::BGRx,
            spa::param::video::VideoFormat::BGRx,
            spa::param::video::VideoFormat::RGBx,
            spa::param::video::VideoFormat::RGBA,
            spa::param::video::VideoFormat::BGRA
        ),
        spa::pod::property!(
            spa::param::format::FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            spa::utils::Rectangle {
                width: 1920,
                height: 1080
            },
            spa::utils::Rectangle {
                width: 1,
                height: 1
            },
            spa::utils::Rectangle {
                width: 3840,
                height: 2160
            }
        ),
        spa::pod::property!(
            spa::param::format::FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            spa::utils::Fraction { num: 30, denom: 1 },
            spa::utils::Fraction { num: 0, denom: 1 },
            spa::utils::Fraction { num: 60, denom: 1 }
        ),
    );
    let values: Vec<u8> = spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &spa::pod::Value::Object(obj),
    )
    .map_err(|e| e.to_string())?
    .0
    .into_inner();
    let pod =
        Pod::from_bytes(&values).ok_or_else(|| "PipeWire format pod was empty.".to_string())?;
    let mut params = [pod];
    pipewire_step(
        "stream.connect",
        stream.connect(
            spa::utils::Direction::Input,
            Some(node),
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
            &mut params,
        ),
    )?;

    let loop_ref = mainloop.clone();
    let stop_flag = stop.clone();
    let timer = mainloop.loop_().add_timer(move |_| {
        if stop_flag.load(Ordering::SeqCst) {
            loop_ref.quit();
        }
    });
    let _ = timer.update_timer(
        Some(std::time::Duration::from_millis(50)),
        Some(std::time::Duration::from_millis(50)),
    );
    mainloop.run();
    capture_log("pipewire loop ended");
    Ok(())
}

fn pipewire_step<T, E: std::fmt::Display>(step: &str, result: Result<T, E>) -> Result<T, String> {
    result.map_err(|err| {
        let message = format!("PipeWire {step} failed: {err}");
        capture_log(&message);
        message
    })
}

async fn wait_for_stop(stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn read_frame_bytes(data: &mut spa::buffer::Data) -> Option<Vec<u8>> {
    if let Some(bytes) = data.data() {
        return Some(bytes.to_vec());
    }
    let kind = data.type_();
    if kind != spa::buffer::DataType::MemFd && kind != spa::buffer::DataType::DmaBuf {
        return None;
    }
    let fd = data.fd();
    let len = data.as_raw().maxsize as usize;
    let offset = data.as_raw().mapoffset as libc::off_t;
    if fd < 0 || len == 0 {
        return None;
    }
    let ptr = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            len,
            libc::PROT_READ,
            libc::MAP_SHARED,
            fd,
            offset,
        )
    };
    if ptr == libc::MAP_FAILED {
        capture_log("pipewire mmap of the capture buffer failed");
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len) }.to_vec();
    unsafe {
        libc::munmap(ptr, len);
    }
    Some(bytes)
}

pub fn portal_ready() -> bool {
    std::env::var("WAYLAND_DISPLAY")
        .map(|v| !v.is_empty())
        .unwrap_or(false)
        && std::env::var("DBUS_SESSION_BUS_ADDRESS")
            .map(|v| !v.is_empty())
            .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancelled_picker_is_not_another_cursor_mode() {
        assert!(portal_was_cancelled(
            "ScreenCast start response: Portal request was cancelled"
        ));
        assert!(portal_was_cancelled("Portal request was canceled"));
        assert!(!portal_was_cancelled("PipeWire remote error: -2 no global"));
        assert!(!portal_was_cancelled("xdg-desktop-portal-kde: rejecting"));
    }

    #[test]
    fn screen_capture_asks_for_the_monitors_and_windows_the_portal_offers() {
        let both = SourceType::MONITOR | SourceType::WINDOW;
        assert_eq!(
            screen_sources(both | SourceType::VIRTUAL),
            both,
            "AvailableSourceTypes 7 should offer a screen or an app window"
        );
        assert_eq!(screen_sources(SourceType::MONITOR), SourceType::MONITOR);
        assert_eq!(screen_sources(SourceType::WINDOW), SourceType::WINDOW);
        assert_eq!(screen_sources(SourceType::empty()), SourceType::MONITOR);
    }

    #[test]
    fn a_rejected_source_request_can_fall_back_but_a_cancel_cannot() {
        assert!(portal_rejected_sources(
            "ScreenCast select: InvalidArgument"
        ));
        assert!(!portal_rejected_sources(
            "ScreenCast picker: Portal request was cancelled"
        ));
        assert!(!portal_rejected_sources("PipeWire remote: connection failed"));
    }

    #[test]
    fn stop_and_wait_returns_when_the_capture_thread_does_not_exit() {
        let stop = Arc::new(AtomicBool::new(false));
        let join = thread::spawn(|| thread::sleep(Duration::from_secs(5)));
        let handle = CastHandle::from_thread(stop, join);
        let started = Instant::now();
        handle.stop_and_wait();
        assert!(started.elapsed() < Duration::from_millis(900));
    }

    #[test]
    fn the_shared_portal_runtime_survives_sequential_threads() {
        for expected in 1..=3 {
            let worker = thread::spawn(move || {
                let runtime = portal_runtime().expect("portal runtime");
                runtime.block_on(async move { expected })
            });
            assert_eq!(worker.join().expect("portal worker"), expected);
        }
    }
}
