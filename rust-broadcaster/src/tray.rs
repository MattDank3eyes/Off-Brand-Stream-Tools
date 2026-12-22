//! StatusNotifier tray. The menu matches the 0.2.48 tray: overlays, updates, quit.
//! A missing watcher is reported and the studio keeps running.

use std::sync::mpsc::{self, Receiver, Sender};

#[cfg(target_os = "linux")]
use ksni::blocking::TrayMethods;
#[cfg(target_os = "linux")]
use ksni::menu::StandardItem;

#[derive(Debug, Clone)]
pub enum TrayCmd {
    Show,
    Copy(&'static str),
    Updates,
    Quit,
}

#[cfg(target_os = "linux")]
#[derive(Debug)]
struct StudioTray {
    tx: Sender<TrayCmd>,
}

#[cfg(target_os = "linux")]
impl ksni::Tray for StudioTray {
    fn id(&self) -> String {
        "off-brand-studio".into()
    }

    fn title(&self) -> String {
        "Off-Brand Studio".into()
    }

    fn icon_name(&self) -> String {
        "camera-web".into()
    }

    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        let send = |cmd: TrayCmd| {
            let tx_label = cmd.clone();
            StandardItem {
                label: match &tx_label {
                    TrayCmd::Show => "Open studio".into(),
                    TrayCmd::Copy("overlay") => "Copy alert overlay URL".into(),
                    TrayCmd::Copy("chat") => "Copy chat overlay URL".into(),
                    TrayCmd::Copy("widget/viewers") => "Copy viewer widget URL".into(),
                    TrayCmd::Updates => "Check for updates".into(),
                    TrayCmd::Quit => "Quit Off-Brand Stream Tools".into(),
                    TrayCmd::Copy(_) => "Copy".into(),
                },
                activate: Box::new(move |this: &mut Self| {
                    let _ = this.tx.send(cmd.clone());
                }),
                ..Default::default()
            }
            .into()
        };
        vec![
            send(TrayCmd::Show),
            ksni::MenuItem::Separator,
            send(TrayCmd::Copy("overlay")),
            send(TrayCmd::Copy("chat")),
            send(TrayCmd::Copy("widget/viewers")),
            ksni::MenuItem::Separator,
            send(TrayCmd::Updates),
            send(TrayCmd::Quit),
        ]
    }
}

pub struct TrayHandle {
    pub rx: Receiver<TrayCmd>,
    note: String,
    #[cfg(target_os = "linux")]
    _handle: Option<ksni::blocking::Handle<StudioTray>>,
}

impl TrayHandle {
    pub fn start() -> Self {
        let (tx, rx) = mpsc::channel();
        #[cfg(target_os = "linux")]
        {
            let tray = StudioTray { tx };
            match tray.spawn() {
                Ok(handle) => {
                    return Self {
                        rx,
                        note: "Tray icon is on the desktop.".into(),
                        _handle: Some(handle),
                    }
                }
                Err(err) => {
                    return Self {
                        rx,
                        note: format!("Tray did not start: {err}"),
                        _handle: None,
                    }
                }
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = tx;
            Self {
                rx,
                note: "Tray controls stay in the studio window on this system.".into(),
            }
        }
    }

    pub fn note(&self) -> &str {
        &self.note
    }
}
