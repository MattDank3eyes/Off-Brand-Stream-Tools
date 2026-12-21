//! Local fan-out destinations. Labels stay alphabetical.
//! Kick green is reserved for Kick's own pill and is never the studio accent.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sink {
    pub id: &'static str,
    pub label: &'static str,
}

/// Alphabetical by label: AntiSlave, Kick, Rumble, Twitch, X, YouTube.
pub const SINKS: &[Sink] = &[
    Sink { id: "antislave", label: "AntiSlave" },
    Sink { id: "kick", label: "Kick" },
    Sink { id: "rumble", label: "Rumble" },
    Sink { id: "twitch", label: "Twitch" },
    Sink { id: "x", label: "X" },
    Sink { id: "youtube", label: "YouTube" },
];

pub fn sink_by_id(id: &str) -> Option<&'static Sink> {
    SINKS.iter().find(|s| s.id == id)
}

pub fn labels_are_alphabetical() -> bool {
    SINKS.windows(2).all(|pair| pair[0].label <= pair[1].label)
}

/// Kick lime. Used only when painting Kick's own destination pill.
pub const KICK_PILL: [u8; 3] = [0x53, 0xfc, 0x18];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destinations_are_alphabetical() {
        assert!(labels_are_alphabetical());
        let labels: Vec<_> = SINKS.iter().map(|s| s.label).collect();
        assert_eq!(labels, ["AntiSlave", "Kick", "Rumble", "Twitch", "X", "YouTube"]);
    }
}
