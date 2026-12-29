use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::frames::Picture;
use crate::media::FileBank;

pub fn speech_shim_script() -> &'static str {
    r#"(function () {
  if (!window.speechSynthesis) {
    window.speechSynthesis = {
      pending: false,
      speaking: false,
      paused: false,
      onvoiceschanged: null,
      getVoices: function () { return []; },
      speak: function () {},
      cancel: function () {},
      pause: function () {},
      resume: function () {},
      addEventListener: function () {},
      removeEventListener: function () {},
      dispatchEvent: function () { return true; }
    };
  }
  if (typeof window.SpeechSynthesisUtterance !== "function") {
    window.SpeechSynthesisUtterance = function (text) {
      this.text = text || "";
      this.rate = 1;
      this.pitch = 1;
      this.volume = 1;
      this.voice = null;
      this.onend = null;
      this.onerror = null;
      this.onstart = null;
      this.addEventListener = function () {};
      this.removeEventListener = function () {};
      this.dispatchEvent = function () { return true; };
    };
  }
  var synth = window.speechSynthesis;
  if (!synth || synth.__obstStudio) return;
  synth.__obstStudio = true;
  var voices = [{ name: "Off-Brand Studio", lang: "en-US", default: true, localService: true, voiceURI: "obst-studio" }];
  synth.getVoices = function () { return voices; };
  function tokenFromPage() {
    var path = String(location.pathname || "");
    var match = path.match(/\/(?:overlay|chat-overlay|alerts|widget)\/([A-Za-z0-9_-]{16,})/);
    return match ? match[1] : "";
  }
  function finish(utterance, ok) {
    try {
      var ev = new Event(ok ? "end" : "error");
      if (ok && typeof utterance.onend === "function") utterance.onend(ev);
      if (!ok && typeof utterance.onerror === "function") utterance.onerror(ev);
      utterance.dispatchEvent(ev);
    } catch (e) {}
  }
  function playUrl(utterance, url, fallback) {
    var audio = new Audio(url);
    audio.onended = function () { finish(utterance, true); };
    audio.onerror = function () { fallback(); };
    var started = audio.play();
    if (started && typeof started.catch === "function") started.catch(function () { fallback(); });
  }
  function localSpeak(utterance, text) {
    window.__obstUtterance = utterance;
    if (window.ipc && window.ipc.postMessage) {
      window.ipc.postMessage("obst-tts:" + text);
    } else {
      finish(utterance, false);
    }
  }
  window.__obstPlayWav = function (url) {
    var utterance = window.__obstUtterance;
    if (!utterance) return;
    playUrl(utterance, url, function () { finish(utterance, false); });
  };
  synth.speak = function (utterance) {
    var text = utterance && utterance.text ? String(utterance.text) : "";
    if (!text) { finish(utterance, false); return; }
    var token = tokenFromPage();
    if (!token) { localSpeak(utterance, text); return; }
    fetch("/overlay-tts/" + token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text })
    }).then(function (response) {
      return response.ok ? response.json() : Promise.reject();
    }).then(function (body) {
      if (body && typeof body.url === "string" && body.url.indexOf("/chat-audio/") === 0) {
        playUrl(utterance, body.url, function () { localSpeak(utterance, text); });
      } else {
        localSpeak(utterance, text);
      }
    }).catch(function () { localSpeak(utterance, text); });
  };
  synth.cancel = function () {};
  try { synth.dispatchEvent(new Event("voiceschanged")); } catch (e) {}
  if (typeof synth.onvoiceschanged === "function") synth.onvoiceschanged();
})();"#
}

pub fn browser_stream_identity_env(source_id: &str) -> String {
    crate::audio::browser_stream_name(source_id)
}

pub fn clear_browser_stream_identity() {
    std::env::remove_var("OBST_BROWSER_STREAM");
    for key in [
        "PULSE_PROP",
        "PULSE_PROP_OVERRIDE",
        "PULSE_PROP_application.name",
        "PULSE_PROP_media.name",
        "PULSE_PROP_OVERRIDE_application.name",
        "PULSE_PROP_OVERRIDE_media.name",
    ] {
        std::env::remove_var(key);
    }
}

pub fn arm_browser_stream_identity(source_id: &str) {
    clear_browser_stream_identity();
    std::env::set_var("OBST_BROWSER_STREAM", browser_stream_identity_env(source_id));
}

pub fn install_browser_webkit_preload() {
    let Some(path) = webkit_preload_path() else {
        return;
    };
    let current = std::env::var("LD_PRELOAD").unwrap_or_default();
    if current.split(':').any(|part| part == path) {
        return;
    }
    let next = if current.is_empty() {
        path
    } else {
        format!("{path}:{current}")
    };
    std::env::set_var("LD_PRELOAD", next);
}

fn webkit_preload_path() -> Option<String> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("libobst_webkit_preload.so"));
            candidates.push(dir.join("../lib/libobst_webkit_preload.so"));
        }
    }
    candidates.push(std::path::PathBuf::from("libobst_webkit_preload.so"));
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
fn studio_webkit_pids() -> Vec<u32> {
    let ours = std::process::id();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Ok(cmd) = std::fs::read(format!("/proc/{pid}/cmdline")) else {
            continue;
        };
        if !String::from_utf8_lossy(&cmd).contains("WebKitWebProcess") {
            continue;
        }
        let mut current = pid;
        for _ in 0..6 {
            if current == ours {
                out.push(pid);
                break;
            }
            let Ok(status) = std::fs::read_to_string(format!("/proc/{current}/status")) else {
                break;
            };
            let Some(parent) = status.lines().find_map(|line| line.strip_prefix("PPid:")) else {
                break;
            };
            let Ok(next) = parent.trim().parse::<u32>() else {
                break;
            };
            if next == 0 || next == current {
                break;
            }
            current = next;
        }
    }
    out
}

#[cfg(target_os = "linux")]
fn wait_for_new_webkit_process(before: &[u32]) {
    for _ in 0..40 {
        pump_gtk();
        let now = studio_webkit_pids();
        if now.iter().any(|pid| !before.contains(pid)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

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
    speech: std::sync::Arc<parking_lot::Mutex<Vec<String>>>,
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
        let interval = if self.views.is_empty() { 40 } else { 40 };
        let due = self.last_snap.elapsed() >= Duration::from_millis(interval);
        if due {
            self.last_snap = Instant::now();
        }
        let ids: Vec<String> = self.views.keys().cloned().collect();
        for id in ids {
            #[cfg(target_os = "linux")]
            if let Some(view) = self.views.get(&id) {
                keep_browser_unmapped(&view.window);
            }
            if let Some(picture) = self.views.get(&id).and_then(|view| view.pending.lock().take()) {
                files.put(&id, picture);
            }
            if due {
                self.request_snapshot(&id);
            }
            self.speak_pending(&id);
        }
    }

    fn speak_pending(&mut self, id: &str) {
        #[cfg(target_os = "linux")]
        {
            let Some(view) = self.views.get(id) else {
                return;
            };
            let lines: Vec<String> = view.speech.lock().drain(..).collect();
            for text in lines {
                let Ok(wav) = crate::tts::synthesize_wav(&text) else {
                    continue;
                };
                let url = format!(
                    "data:audio/wav;base64,{}",
                    base64::Engine::encode(&base64::engine::general_purpose::STANDARD, wav)
                );
                let script = format!("window.__obstPlayWav({})", serde_json::to_string(&url).unwrap_or_else(|_| "\"\"".into()));
                let _ = view.view.evaluate_script(&script);
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = id;
        }
    }

    fn unload(&mut self, id: &str) {
        if let Some(view) = self.views.remove(id) {
            crate::audio::forget_browser_source(id);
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
            let window = gtk::Window::new(gtk::WindowType::Toplevel);
            window.set_decorated(false);
            window.set_skip_taskbar_hint(true);
            window.set_skip_pager_hint(true);
            window.set_accept_focus(false);
            window.set_type_hint(gtk::gdk::WindowTypeHint::Utility);
            if let Some(visual) = gtk::prelude::WidgetExt::screen(&window)
                .and_then(|screen| screen.rgba_visual())
            {
                window.set_visual(Some(&visual));
            }
            window.set_app_paintable(true);
            let fixed = gtk::Fixed::new();
            window.add(&fixed);
            window.set_default_size(width as i32, height as i32);
            window.set_visible(false);
            window.realize();
            pump_gtk();
            keep_browser_unmapped(&window);
            let before = studio_webkit_pids();
            arm_browser_stream_identity(id);
            let context = self
                .context
                .as_mut()
                .ok_or_else(|| "Could not open the browser cookie store.".to_string())?;
            let speech = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
            let speech_ipc = speech.clone();
            let view = wry::WebViewBuilder::new_with_web_context(context)
                .with_url(url)
                .with_transparent(true)
                .with_initialization_script_for_main_only(speech_shim_script(), false)
                .with_ipc_handler(move |request| {
                    let body = request.body();
                    if let Some(text) = body.strip_prefix("obst-tts:") {
                        let clean: String = text.chars().filter(|ch| !ch.is_control()).take(240).collect();
                        if !clean.trim().is_empty() {
                            speech_ipc.lock().push(clean);
                        }
                    }
                })
                .with_bounds(wry::Rect {
                    position: wry::dpi::LogicalPosition::new(0.0, 0.0).into(),
                    size: wry::dpi::LogicalSize::new(width as f64, height as f64).into(),
                })
                .build_gtk(&fixed)
                .map_err(|err| format!("Could not open the browser source: {err}"))?;
            configure_browser_webview(&view);
            let webview = view.webview();
            use gtk::prelude::*;
            webview.realize();
            keep_browser_unmapped(&window);
            pump_gtk();
            wait_for_new_webkit_process(&before);
            for pid in studio_webkit_pids() {
                if !before.contains(&pid) {
                    crate::audio::remember_browser_pid(&pid.to_string(), id);
                }
            }
            clear_browser_stream_identity();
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
                    speech,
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
            install_browser_webkit_preload();
            clear_browser_stream_identity();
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

pub fn run_audio_probe() -> Result<String, String> {
    if crate::audio::test_audio_enabled() {
        return Err("OBST_TEST_AUDIO=1 skips capture.".into());
    }
    let mixer = crate::mixer::MixerHub::start(false);
    let studio = crate::model::Studio::default();
    mixer.sync(&studio.mixer, false, false, false, false, false);
    let dir = std::env::temp_dir().join("obst-browser-audio-test");
    let _ = std::fs::create_dir_all(&dir);
    let wav_path = dir.join("tone.wav");
    std::fs::write(&wav_path, tone_wav()).map_err(|err| err.to_string())?;
    let audio_page = dir.join("audio.html");
    let speech_page = dir.join("speech.html");
    std::fs::write(
        &audio_page,
        "<html><body><audio id='a' src='tone.wav' autoplay loop></audio><script>const a=document.getElementById('a');a.loop=true;a.play()</script></body></html>".to_string(),
    )
    .map_err(|err| err.to_string())?;
    std::fs::write(
        &speech_page,
        "<html><body><script>function speak(){speechSynthesis.speak(new SpeechSynthesisUtterance('Off Brand Studio browser speech test'))} speak(); setInterval(speak, 2500);</script></body></html>",
    )
    .map_err(|err| err.to_string())?;
    let server = std::process::Command::new("python3")
        .args(["-m", "http.server", "8765", "--bind", "127.0.0.1"])
        .current_dir(&dir)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|err| err.to_string())?;
    std::thread::sleep(Duration::from_millis(300));
    let audio_html = "http://127.0.0.1:8765/audio.html".to_string();
    let speech_html = "http://127.0.0.1:8765/speech.html".to_string();
    let _ = wav_path;
    let files = FileBank::default();
    let mut host = BrowserSourceHost::default();
    let watch = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mapped_seen = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(mapped_browser_windows()));
    let watch_flag = watch.clone();
    let mapped_flag = mapped_seen.clone();
    let watcher = std::thread::spawn(move || {
        while watch_flag.load(std::sync::atomic::Ordering::SeqCst) {
            let now = mapped_browser_x_windows();
            mapped_flag.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    host.sync(
        &[
            ("probe-audio".into(), audio_html, 320, 180, 0),
            ("probe-speech".into(), speech_html.into(), 320, 180, 0),
        ],
        &files,
    );
    let mut peak = -60.0f32;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(8) {
        host.pump(&files);
        peak = peak.max(mixer.level("alert"));
        mapped_seen.fetch_max(mapped_browser_windows(), std::sync::atomic::Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(40));
    }
    let streams = crate::audio::list_apps();
    let named = streams
        .iter()
        .filter(|stream| crate::audio::is_browser_audio_stream(stream))
        .map(|stream| stream.name.clone())
        .collect::<Vec<_>>()
        .join(",");
    let audio_match = streams.iter().any(|stream| crate::audio::browser_stream_matches(stream, "probe-audio"));
    let speech_match = streams.iter().any(|stream| crate::audio::browser_stream_matches(stream, "probe-speech"));
    host.sync(&[], &files);
    watch.store(false, std::sync::atomic::Ordering::SeqCst);
    let _ = watcher.join();
    let mapped = mapped_seen.load(std::sync::atomic::Ordering::SeqCst).max(mapped_browser_windows());
    mixer.stop();
    let mut server = server;
    let _ = server.kill();
    let _ = server.wait();
    Ok(format!(
        "alert_peak_db={peak:.1} browser_streams={named} audio_match={audio_match} speech_match={speech_match} mapped_windows={mapped}"
    ))
}

fn mapped_browser_x_windows() -> usize {
    std::process::Command::new("xwininfo")
        .args(["-root", "-tree"])
        .output()
        .ok()
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter(|line| line.contains("obst-studio") && line.contains("320x180"))
                .filter(|line| {
                    let id = line.trim().split_whitespace().next().unwrap_or("");
                    std::process::Command::new("xwininfo")
                        .args(["-id", id])
                        .output()
                        .ok()
                        .map(|info| String::from_utf8_lossy(&info.stdout).contains("IsViewable"))
                        .unwrap_or(false)
                })
                .count()
        })
        .unwrap_or(0)
}

fn mapped_browser_windows() -> usize {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::*;
        let gtk_mapped = gtk::Window::list_toplevels()
            .into_iter()
            .filter(|widget| widget.is_visible() || widget.is_mapped())
            .count();
        gtk_mapped.max(mapped_browser_x_windows())
    }
    #[cfg(not(target_os = "linux"))]
    {
        0
    }
}

fn tone_wav() -> Vec<u8> {
    let sample_rate = 48000u32;
    let samples = sample_rate;
    let mut pcm = Vec::with_capacity(samples as usize * 2);
    for i in 0..samples {
        let t = i as f32 / sample_rate as f32;
        let sample = ((t * 440.0 * std::f32::consts::TAU).sin() * 16000.0) as i16;
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    let data_len = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(&pcm);
    wav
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
    webview.set_is_muted(false);
    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_hardware_acceleration_policy(
            crate::dock_webview::linux_wayland_offscreen_hardware_acceleration_policy(),
        );
        settings.set_media_playback_requires_user_gesture(false);
        settings.set_media_playback_allows_inline(true);
        settings.set_enable_media(true);
        settings.set_enable_webaudio(true);
    }
}

#[cfg(target_os = "linux")]
fn keep_browser_unmapped(window: &gtk::Window) {
    use gtk::prelude::*;
    if window.get_visible() || window.is_mapped() {
        window.hide();
    }
    if let Some(gdk) = window.window() {
        if gdk.is_visible() {
            gdk.hide();
        }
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

    #[test]
    fn speech_shim_replaces_speak_and_plays_audio() {
        let script = speech_shim_script();
        assert!(script.contains("synth.speak"));
        assert!(script.contains("/overlay-tts/"));
        assert!(script.contains("new Audio"));
        assert!(script.contains("window.speechSynthesis"));
        assert!(script.contains("SpeechSynthesisUtterance"));
        assert!(script.contains("obst-tts:"));
        assert!(script.contains("__obstPlayWav"));
        arm_browser_stream_identity("alerts");
        assert_eq!(
            std::env::var("OBST_BROWSER_STREAM").as_deref(),
            Ok("obst-browser-alerts")
        );
        assert!(std::env::var_os("PULSE_PROP_OVERRIDE_application.name").is_none());
        arm_browser_stream_identity("speech");
        assert_eq!(
            std::env::var("OBST_BROWSER_STREAM").as_deref(),
            Ok("obst-browser-speech")
        );
        clear_browser_stream_identity();
        assert!(std::env::var_os("OBST_BROWSER_STREAM").is_none());
    }
}
