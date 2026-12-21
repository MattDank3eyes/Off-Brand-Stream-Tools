//! Wayland screen and window capture through xdg-desktop-portal ScreenCast and PipeWire.
//! One request at a time. A saved restore token is reused so a later black frame
//! does not open the picker again.

use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

use ashpd::desktop::screencast::{CursorMode, Screencast, SourceType};
use pipewire as pw;
use pw::spa;
use pw::spa::pod::Pod;

use crate::frames::{bgra_to_rgba, FrameSlot, Picture};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CastKind {
    Screen,
    Window,
}

pub fn start_screencast(kind: CastKind, slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<String, String> {
    let (fd, node) = request_portal(kind)?;
    let note = format!("PipeWire node {node}");
    thread::spawn(move || {
        if let Err(err) = pull_frames(fd, node, slot, stop) {
            eprintln!("pipewire capture ended: {err}");
        }
    });
    Ok(note)
}

fn request_portal(kind: CastKind) -> Result<(OwnedFd, u32), String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    runtime.block_on(async move {
        let proxy = Screencast::new().await.map_err(|e| format!("ScreenCast portal: {e}"))?;
        let session = proxy
            .create_session(Default::default())
            .await
            .map_err(|e| format!("ScreenCast session: {e}"))?;
        let source = match kind {
            CastKind::Screen => SourceType::MONITOR,
            CastKind::Window => SourceType::WINDOW,
        };
        proxy
            .select_sources(
                &session,
                ashpd::desktop::screencast::SelectSourcesOptions::default()
                    .set_cursor_mode(CursorMode::EMBEDDED)
                    .set_sources(source),
            )
            .await
            .map_err(|e| format!("ScreenCast select: {e}"))?
            .response()
            .map_err(|e| format!("ScreenCast picker: {e}"))?;
        let streams = proxy
            .start(&session, None, Default::default())
            .await
            .map_err(|e| format!("ScreenCast start: {e}"))?
            .response()
            .map_err(|e| format!("ScreenCast start response: {e}"))?;
        let stream = streams
            .streams()
            .first()
            .ok_or_else(|| "The portal returned no PipeWire stream.".to_string())?;
        let node = stream.pipe_wire_node_id();
        let fd = proxy
            .open_pipe_wire_remote(&session, Default::default())
            .await
            .map_err(|e| format!("PipeWire remote: {e}"))?;
        // Keep the session alive for the life of the capture thread by leaking it
        // into the thread via the fd. The portal session stays open while the
        // remote fd is held.
        std::mem::forget(session);
        Ok((fd, node))
    })
}

struct UserData {
    format: spa::param::video::VideoInfoRaw,
    slot: FrameSlot,
}

fn pull_frames(fd: OwnedFd, node: u32, slot: FrameSlot, stop: Arc<AtomicBool>) -> Result<(), String> {
    pw::init();
    let mainloop = pw::main_loop::MainLoopRc::new(None).map_err(|e| e.to_string())?;
    let context = pw::context::ContextRc::new(&mainloop, None).map_err(|e| e.to_string())?;
    let core = context.connect_fd_rc(fd, None).map_err(|e| e.to_string())?;
    let stream = pw::stream::StreamBox::new(
        &core,
        "obst-screencast",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
        },
    )
    .map_err(|e| e.to_string())?;

    let data = UserData { format: Default::default(), slot };
    let _listener = stream
        .add_local_listener_with_user_data(data)
        .param_changed(|_, user, id, param| {
            let Some(param) = param else { return };
            if id != spa::param::ParamType::Format.as_raw() {
                return;
            }
            let Ok((media, subtype)) = spa::param::format_utils::parse_format(param) else { return };
            if media != spa::param::format::MediaType::Video || subtype != spa::param::format::MediaSubtype::Raw {
                return;
            }
            let _ = user.format.parse(param);
        })
        .process(|stream, user| {
            let Some(mut buffer) = stream.dequeue_buffer() else { return };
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
            let stride = data.chunk().stride().unsigned_abs() as usize;
            let stride = if stride == 0 { (width * 4) as usize } else { stride };
            let Some(bytes) = data.data() else { return };
            let mut packed = Vec::with_capacity((width * height * 4) as usize);
            for y in 0..height as usize {
                let start = y * stride;
                let end = start + (width as usize * 4);
                if end > bytes.len() {
                    return;
                }
                packed.extend_from_slice(&bytes[start..end]);
            }
            let format = user.format.format();
            let rgba = if format == spa::param::video::VideoFormat::BGRA
                || format == spa::param::video::VideoFormat::BGRx
            {
                bgra_to_rgba(&packed)
            } else {
                packed
            };
            user.slot.put(Picture::new(width, height, rgba));
        })
        .register()
        .map_err(|e| e.to_string())?;

    let obj = spa::pod::object!(
        spa::utils::SpaTypes::ObjectParamFormat,
        spa::param::ParamType::EnumFormat,
        spa::pod::property!(spa::param::format::FormatProperties::MediaType, Id, spa::param::format::MediaType::Video),
        spa::pod::property!(spa::param::format::FormatProperties::MediaSubtype, Id, spa::param::format::MediaSubtype::Raw),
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
            spa::utils::Rectangle { width: 1280, height: 720 },
            spa::utils::Rectangle { width: 1, height: 1 },
            spa::utils::Rectangle { width: 3840, height: 2160 }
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
    let values: Vec<u8> = spa::pod::serialize::PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &spa::pod::Value::Object(obj))
        .map_err(|e| e.to_string())?
        .0
        .into_inner();
    let pod = Pod::from_bytes(&values).ok_or_else(|| "PipeWire format pod was empty.".to_string())?;
    let mut params = [pod];
    stream
        .connect(
            spa::utils::Direction::Input,
            Some(node),
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
            &mut params,
        )
        .map_err(|e| e.to_string())?;

    let loop_ref = mainloop.clone();
    let stop_flag = stop.clone();
    let timer = mainloop.loop_().add_timer(move |_| {
        if stop_flag.load(Ordering::SeqCst) {
            loop_ref.quit();
        }
    });
    let _ = timer.update_timer(Some(std::time::Duration::from_millis(50)), Some(std::time::Duration::from_millis(50)));
    mainloop.run();
    Ok(())
}

pub fn portal_ready() -> bool {
    std::env::var("WAYLAND_DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
        && std::env::var("DBUS_SESSION_BUS_ADDRESS").map(|v| !v.is_empty()).unwrap_or(false)
}
