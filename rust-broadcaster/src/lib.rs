//! Off-Brand Stream Tools studio engine and shared types.
//! The desktop binary in `main.rs` draws the studio; this library holds the
//! encode, relay, scene, and persistence rules so they can be tested without a window.

pub mod account;
pub mod audio;
pub mod bot_connect;
pub mod brand;
pub mod canvas;
pub mod capture;
pub mod chat;
pub mod clips;
pub mod cloud_tunnel;
pub mod composite;
pub mod congestion;
pub mod custom_docks;
pub mod dynamic_bitrate;
pub mod cutout;
pub mod electron_session;
pub mod encode;
pub mod filters;
pub mod frames;
pub mod game;
pub mod ingest;
pub mod mcp_server;
pub mod media;
pub mod mixer;
pub mod model;
pub mod obstcut;
pub mod open_url;
pub mod overlay;
pub mod persist;
#[cfg(target_os = "linux")]
pub mod portal;
#[cfg(not(target_os = "linux"))]
#[path = "portal_other.rs"]
pub mod portal;
pub mod program;
pub mod redact;
pub mod relay;
pub mod rtmp;
pub mod session;
pub mod sinks;
pub mod source_props;
pub mod stream_info;
pub mod stream_log;
pub mod studio;
pub mod theme;
pub mod tls;
pub mod transitions;
pub mod tray;
pub mod tts;
pub mod updater;
pub mod voice;
pub mod voice_listen;
pub mod whisper;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_NAME: &str = "Off-Brand Stream Tools";
pub const CANVAS_W: u32 = 1280;
pub const CANVAS_H: u32 = 720;
