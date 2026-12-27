use std::time::{Duration, Instant};

pub const FLOOR_KBPS: u32 = 900;
pub const MIN_TARGET_KBPS: u32 = 1000;
pub const MAX_TARGET_KBPS: u32 = 25000;
const STEP_DOWN_MIN: u32 = 250;
const STEP_UP: u32 = 1000;
const STEP_DOWN_GAP: Duration = Duration::from_secs(15);
const RECOVER_AFTER: Duration = Duration::from_secs(30);
const SUSTAINED: Duration = Duration::from_secs(5);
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
    congested_since: Option<Instant>,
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
            last_step: Instant::now() - STEP_DOWN_GAP,
            clear_since: None,
            congested_since: None,
            last_dropped: 0,
        }
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if !enabled {
            self.active_kbps = self.target_kbps;
            self.state = DynamicState::Off;
            self.clear_since = None;
            self.congested_since = None;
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

    pub fn tick(&mut self, sample: Sample, now: Instant, publishing: bool) -> Option<u32> {
        if !self.enabled {
            let changed = self.active_kbps != self.target_kbps;
            self.active_kbps = self.target_kbps;
            self.state = DynamicState::Off;
            return changed.then_some(self.active_kbps);
        }
        let dropped_more = sample.dropped > self.last_dropped;
        self.last_dropped = sample.dropped;
        let congested = publishing
            && (sample.write_ms >= WRITE_SLOW_MS
                || sample.buffer_bytes >= BUFFER_HIGH
                || dropped_more);
        if congested {
            self.clear_since = None;
            let since = *self.congested_since.get_or_insert(now);
            self.state = DynamicState::Congested;
            if now.duration_since(since) < SUSTAINED {
                return None;
            }
            if now.duration_since(self.last_step) < STEP_DOWN_GAP {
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
            self.congested_since = Some(now);
            return Some(next);
        }
        self.congested_since = None;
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
        let next = if self.target_kbps.saturating_sub(self.active_kbps) <= STEP_UP {
            self.target_kbps
        } else {
            (self.active_kbps + STEP_UP).min(self.target_kbps)
        };
        if next == self.active_kbps {
            self.state = DynamicState::Holding;
            return None;
        }
        self.active_kbps = next;
        self.last_step = now;
        self.clear_since = Some(now);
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
    fn one_congestion_spike_does_not_step_bitrate() {
        let mut ctl = Controller::new(2500, true);
        let start = Instant::now();
        assert!(ctl.tick(congested(), start, true).is_none());
        assert_eq!(ctl.active_kbps, 2500);
        assert!(ctl.tick(clear(), start + Duration::from_secs(1), true).is_none());
        assert_eq!(ctl.active_kbps, 2500);
    }

    #[test]
    fn sustained_congestion_steps_down_after_five_seconds() {
        let mut ctl = Controller::new(5000, true);
        let start = Instant::now();
        assert!(ctl.tick(congested(), start, true).is_none());
        assert!(ctl
            .tick(congested(), start + Duration::from_secs(4), true)
            .is_none());
        let next = ctl
            .tick(congested(), start + Duration::from_secs(5), true)
            .expect("sustained step");
        assert!(next < 5000);
        assert_eq!(ctl.state, DynamicState::Congested);
    }

    #[test]
    fn step_down_waits_fifteen_seconds_between_cuts() {
        let mut ctl = Controller::new(5000, true);
        let start = Instant::now();
        let _ = ctl.tick(congested(), start, true);
        let first = ctl
            .tick(congested(), start + Duration::from_secs(5), true)
            .expect("first cut");
        assert!(ctl
            .tick(congested(), start + Duration::from_secs(10), true)
            .is_none());
        assert_eq!(ctl.active_kbps, first);
        let second = ctl
            .tick(congested(), start + Duration::from_secs(20), true)
            .expect("second cut");
        assert!(second < first);
    }

    #[test]
    fn disconnected_or_unpublished_sinks_do_not_count_as_congestion() {
        let mut ctl = Controller::new(2500, true);
        let start = Instant::now();
        for i in 0..8 {
            assert!(ctl
                .tick(congested(), start + Duration::from_secs(i), false)
                .is_none());
        }
        assert_eq!(ctl.active_kbps, 2500);
        let drops = Sample {
            write_ms: 0,
            buffer_bytes: 0,
            dropped: 9,
        };
        assert!(ctl
            .tick(drops, start + Duration::from_secs(9), false)
            .is_none());
        assert_eq!(ctl.active_kbps, 2500);
    }

    #[test]
    fn invalid_stream_key_samples_do_not_step_down_bitrate() {
        let mut ctl = Controller::new(3520, true);
        let start = Instant::now();
        for i in 0..20 {
            assert!(ctl
                .tick(congested(), start + Duration::from_secs(i), false)
                .is_none());
        }
        assert_eq!(ctl.active_kbps, 3520);
    }

    #[test]
    fn recovered_upload_waits_thirty_seconds_then_steps_up_coarsely() {
        let mut ctl = Controller::new(5000, true);
        ctl.active_kbps = 2000;
        ctl.state = DynamicState::Congested;
        let mut now = Instant::now();
        assert!(ctl.tick(clear(), now, true).is_none());
        now += Duration::from_secs(29);
        assert!(ctl.tick(clear(), now, true).is_none());
        now += Duration::from_secs(1);
        let next = ctl.tick(clear(), now, true).expect("coarse ramp");
        assert_eq!(next, 3000);
        assert_eq!(ctl.state, DynamicState::Recovering);
        now += RECOVER_AFTER;
        let jumped = ctl.tick(clear(), now, true).expect("jump or step");
        assert!(jumped >= 4000);
        now += RECOVER_AFTER;
        let done = ctl.tick(clear(), now, true).expect("reach target");
        assert_eq!(done, 5000);
        assert_eq!(ctl.state, DynamicState::Holding);
    }

    #[test]
    fn recovery_jumps_to_target_when_within_one_thousand() {
        let mut ctl = Controller::new(2500, true);
        ctl.active_kbps = 1800;
        ctl.state = DynamicState::Congested;
        let start = Instant::now();
        assert!(ctl.tick(clear(), start, true).is_none());
        let next = ctl
            .tick(clear(), start + RECOVER_AFTER, true)
            .expect("jump");
        assert_eq!(next, 2500);
        assert_eq!(ctl.state, DynamicState::Holding);
    }

    #[test]
    fn dropped_frames_and_buffer_fill_need_sustained_congestion() {
        let mut ctl = Controller::new(4000, true);
        let start = Instant::now();
        let drops = Sample {
            write_ms: 0,
            buffer_bytes: 0,
            dropped: 3,
        };
        assert!(ctl.tick(drops, start, true).is_none());
        let more_drops = Sample {
            write_ms: 0,
            buffer_bytes: 0,
            dropped: 6,
        };
        assert!(ctl
            .tick(more_drops, start + Duration::from_secs(5), true)
            .is_some());
        let mut ctl = Controller::new(4000, true);
        let fill = Sample {
            write_ms: 0,
            buffer_bytes: BUFFER_HIGH,
            dropped: 0,
        };
        assert!(ctl.tick(fill, start, true).is_none());
        assert!(ctl
            .tick(fill, start + Duration::from_secs(5), true)
            .is_some());
    }

    #[test]
    fn disabled_dynamic_bitrate_stays_on_the_target() {
        let mut ctl = Controller::new(2500, false);
        ctl.active_kbps = 900;
        let next = ctl.tick(congested(), Instant::now() + STEP_DOWN_GAP, true);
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
        assert_eq!(clamp_target(30000), MAX_TARGET_KBPS);
        assert_eq!(clamp_target(16000), 16000);
        assert_eq!(clamp_active(100, 2500), FLOOR_KBPS);
        assert_eq!(clamp_active(4000, 2500), 2500);
    }
}
