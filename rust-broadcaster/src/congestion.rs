use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use crate::dynamic_bitrate::Sample;

#[derive(Clone, Default)]
pub struct Meter {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    write_ms: AtomicU32,
    buffer_bytes: AtomicU32,
    dropped: AtomicU32,
    bytes: AtomicU64,
}

impl Meter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn note_write(&self, started: Instant, bytes: usize) {
        let ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
        self.inner.write_ms.store(ms, Ordering::Relaxed);
        self.inner.bytes.fetch_add(bytes as u64, Ordering::Relaxed);
    }

    pub fn note_buffer(&self, bytes: usize) {
        self.inner
            .buffer_bytes
            .store(bytes.min(u32::MAX as usize) as u32, Ordering::Relaxed);
    }

    pub fn note_drop(&self) {
        self.inner.dropped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn sample(&self) -> Sample {
        Sample {
            write_ms: self.inner.write_ms.load(Ordering::Relaxed),
            buffer_bytes: self.inner.buffer_bytes.load(Ordering::Relaxed),
            dropped: self.inner.dropped.load(Ordering::Relaxed),
        }
    }

    pub fn clear(&self) {
        self.inner.write_ms.store(0, Ordering::Relaxed);
        self.inner.buffer_bytes.store(0, Ordering::Relaxed);
        self.inner.dropped.store(0, Ordering::Relaxed);
    }
}

pub fn continue_timestamp(last: u32, incoming: u32, offset: &mut u32) -> u32 {
    let adjusted = incoming.wrapping_add(*offset);
    if last > 0 && adjusted < last {
        *offset = last.wrapping_sub(incoming).wrapping_add(1);
        incoming.wrapping_add(*offset)
    } else {
        adjusted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meter_records_slow_writes_buffer_fill_and_drops() {
        let meter = Meter::new();
        meter.note_write(Instant::now() - std::time::Duration::from_millis(90), 1200);
        meter.note_buffer(200_000);
        meter.note_drop();
        meter.note_drop();
        let sample = meter.sample();
        assert!(sample.write_ms >= 80, "{}", sample.write_ms);
        assert_eq!(sample.buffer_bytes, 200_000);
        assert_eq!(sample.dropped, 2);
        meter.clear();
        let cleared = meter.sample();
        assert_eq!(cleared.write_ms, 0);
        assert_eq!(cleared.buffer_bytes, 0);
        assert_eq!(cleared.dropped, 0);
    }

    #[test]
    fn restarted_encode_keeps_rtmp_timestamps_moving_forward() {
        let mut offset = 0;
        let first = continue_timestamp(0, 40, &mut offset);
        assert_eq!(first, 40);
        let next = continue_timestamp(first, 80, &mut offset);
        assert_eq!(next, 80);
        let restarted = continue_timestamp(next, 10, &mut offset);
        assert!(restarted > next, "{restarted} should stay after {next}");
        let later = continue_timestamp(restarted, 50, &mut offset);
        assert!(later > restarted);
    }
}
