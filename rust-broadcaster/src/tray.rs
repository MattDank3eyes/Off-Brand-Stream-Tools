//! StatusNotifier tray. The menu matches the 0.2.48 tray: overlays, updates, quit.
//! A missing watcher is reported and the studio keeps running.

use std::sync::mpsc::{self, Receiver, Sender};

use ksni::blocking::TrayMethods;
use ksni::menu::StandardItem;

#[derive(Debug, Clone)]
pub enum TrayCmd {
    Show,
    Copy(&'static str),
    Updates,
    Quit,
}

#[derive(Debug)]
struct StudioTray {
    tx: Sender<TrayCmd>,
}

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
    _handle: Option<ksni::blocking::Handle<StudioTray>>,
}

impl TrayHandle {
    pub fn start() -> Self {
        let (tx, rx) = mpsc::channel();
        let tray = StudioTray { tx };
        match tray.spawn() {
            Ok(handle) => Self { rx, note: "Tray icon is on the desktop.".into(), _handle: Some(handle) },
            Err(err) => Self { rx, note: format!("Tray did not start: {err}"), _handle: None },
        }
    }

    pub fn note(&self) -> &str {
        &self.note
    }
}
