//! OBS-style dynamic bitrate. The controller only decides the next kbps.
//! The live session applies that number to the encoder.

use std::time::{Duration, Instant};

/// Safe floor while upload is congested. High enough for a watchable 720p copy.
pub const FLOOR_KBPS: u32 = 900;
pub const MIN_TARGET_KBPS: u32 = 1000;
pub const MAX_TARGET_KBPS: u32 = 12000;
const STEP_DOWN_MIN: u32 = 250;
const STEP_UP: u32 = 150;
const STEP_GAP: Duration = Duration::from_millis(1000);
const RECOVER_AFTER: Duration = Duration::from_millis(2500);
const WRITE_SLOW_MS: u32 = 80;
const BUFFER_HIGH: u32 = 192 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DynamicState {
    Off,
    Holding,
    Congested,
    Recovering,
}

impl DynamicState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Holding => "holding",
            Self::Congested => "congested",
            Self::Recovering => "recovering",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "Dynamic off",
            Self::Holding => "Dynamic holding",
            Self::Congested => "Dynamic congested",
            Self::Recovering => "Dynamic recovering",
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Sample {
    pub write_ms: u32,
    pub buffer_bytes: u32,
    pub dropped: u32,
}

pub struct Controller {
    pub enabled: bool,
    pub target_kbps: u32,
    pub active_kbps: u32,
    pub state: DynamicState,
    last_step: Instant,
    clear_since: Option<Instant>,
    last_dropped: u32,
}

impl Controller {
    pub fn new(target_kbps: u32, enabled: bool) -> Self {
        let target = clamp_target(target_kbps);
        Self {
            enabled,
            target_kbps: target,
            active_kbps: target,
            state: if enabled {
                DynamicState::Holding
            } else {
                DynamicState::Off
            },
            last_step: Instant::now() - STEP_GAP,
            clear_since: None,
            last_dropped: 0,
        }
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if !enabled {
            self.active_kbps = self.target_kbps;
            self.state = DynamicState::Off;
            self.clear_since = None;
        } else if self.state == DynamicState::Off {
            self.state = DynamicState::Holding;
        }
    }

    pub fn set_target(&mut self, target_kbps: u32) {
        self.target_kbps = clamp_target(target_kbps);
        if !self.enabled || self.active_kbps > self.target_kbps {
            self.active_kbps = self.target_kbps;
        }
        if self.enabled && self.active_kbps == self.target_kbps {
            self.state = DynamicState::Holding;
        }
    }

    /// Returns a new active bitrate when the encoder should change.
    pub fn tick(&mut self, sample: Sample, now: Instant) -> Option<u32> {
        if !self.enabled {
            let changed = self.active_kbps != self.target_kbps;
            self.active_kbps = self.target_kbps;
            self.state = DynamicState::Off;
            return changed.then_some(self.active_kbps);
        }
        let dropped_more = sample.dropped > self.last_dropped;
        self.last_dropped = sample.dropped;
        let congested = sample.write_ms >= WRITE_SLOW_MS
            || sample.buffer_bytes >= BUFFER_HIGH
            || dropped_more;
        if congested {
            self.clear_since = None;
            self.state = DynamicState::Congested;
            if now.duration_since(self.last_step) < STEP_GAP {
                return None;
            }
            let floor = FLOOR_KBPS.min(self.target_kbps);
            if self.active_kbps <= floor {
                return None;
            }
            let cut = (self.active_kbps / 5).max(STEP_DOWN_MIN);
            let next = self.active_kbps.saturating_sub(cut).max(floor);
            if next == self.active_kbps {
                return None;
            }
            self.active_kbps = next;
            self.last_step = now;
            return Some(next);
        }
        if self.active_kbps >= self.target_kbps {
            self.active_kbps = self.target_kbps;
            self.state = DynamicState::Holding;
            self.clear_since = None;
            return None;
        }
        let clear_since = *self.clear_since.get_or_insert(now);
        if now.duration_since(clear_since) < RECOVER_AFTER {
            self.state = DynamicState::Congested;
            return None;
        }
        self.state = DynamicState::Recovering;
        if now.duration_since(self.last_step) < STEP_GAP {
            return None;
        }
        let next = (self.active_kbps + STEP_UP).min(self.target_kbps);
        if next == self.active_kbps {
            self.state = DynamicState::Holding;
            return None;
        }
        self.active_kbps = next;
        self.last_step = now;
        if self.active_kbps >= self.target_kbps {
            self.state = DynamicState::Holding;
        }
        Some(next)
    }
}

pub fn clamp_target(kbps: u32) -> u32 {
    kbps.clamp(MIN_TARGET_KBPS, MAX_TARGET_KBPS)
}

pub fn clamp_active(kbps: u32, target: u32) -> u32 {
    let target = clamp_target(target);
    kbps.clamp(FLOOR_KBPS.min(target), target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn congested() -> Sample {
        Sample {
            write_ms: 120,
            buffer_bytes: 0,
            dropped: 0,
        }
    }

    fn clear() -> Sample {
        Sample::default()
    }

    #[test]
    fn congestion_steps_bitrate_down_toward_the_floor() {
        let start = Instant::now();
        let mut ctl = Controller::new(2500, true);
        let mut now = start;
        let mut last = ctl.active_kbps;
        for _ in 0..12 {
            now += STEP_GAP;
            if let Some(next) = ctl.tick(congested(), now) {
                assert!(next < last, "{next} should be below {last}");
                last = next;
            }
        }
        assert!(ctl.active_kbps <= 1000, "{}", ctl.active_kbps);
        assert!(ctl.active_kbps >= FLOOR_KBPS);
        assert_eq!(ctl.state, DynamicState::Congested);
        now += STEP_GAP;
        assert!(ctl.tick(congested(), now).is_none());
        assert_eq!(ctl.active_kbps, FLOOR_KBPS.min(2500));
    }

    #[test]
    fn recovered_upload_ramps_back_toward_the_target() {
        let mut ctl = Controller::new(2500, true);
        ctl.active_kbps = 1200;
        ctl.state = DynamicState::Congested;
        let mut now = Instant::now();
        assert!(ctl.tick(clear(), now).is_none());
        now += RECOVER_AFTER;
        let next = ctl.tick(clear(), now).expect("ramp");
        assert!(next > 1200);
        assert_eq!(ctl.state, DynamicState::Recovering);
        for _ in 0..20 {
            now += STEP_GAP;
            let _ = ctl.tick(clear(), now);
        }
        assert_eq!(ctl.active_kbps, 2500);
        assert_eq!(ctl.state, DynamicState::Holding);
    }

    #[test]
    fn dropped_frames_and_buffer_fill_count_as_congestion() {
        let mut ctl = Controller::new(4000, true);
        let now = Instant::now() + STEP_GAP;
        let drops = Sample {
            write_ms: 0,
            buffer_bytes: 0,
            dropped: 3,
        };
        assert!(ctl.tick(drops, now).is_some());
        let mut ctl = Controller::new(4000, true);
        let fill = Sample {
            write_ms: 0,
            buffer_bytes: BUFFER_HIGH,
            dropped: 0,
        };
        assert!(ctl.tick(fill, now).is_some());
    }

    #[test]
    fn disabled_dynamic_bitrate_stays_on_the_target() {
        let mut ctl = Controller::new(2500, false);
        ctl.active_kbps = 900;
        let next = ctl.tick(congested(), Instant::now() + STEP_GAP);
        assert_eq!(next, Some(2500));
        assert_eq!(ctl.state, DynamicState::Off);
        ctl.set_enabled(true);
        ctl.set_target(1800);
        assert_eq!(ctl.target_kbps, 1800);
        assert!(ctl.active_kbps <= 1800);
    }

    #[test]
    fn target_bitrate_is_clamped_to_the_studio_range() {
        assert_eq!(clamp_target(200), MIN_TARGET_KBPS);
        assert_eq!(clamp_target(20000), MAX_TARGET_KBPS);
        assert_eq!(clamp_active(100, 2500), FLOOR_KBPS);
        assert_eq!(clamp_active(4000, 2500), 2500);
    }
}
