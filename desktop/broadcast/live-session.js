'use strict';
// One live session. One encoder. Destinations come and go without changing that.
// Idle is the only state after the encoder ends, including a crash.

function createLiveSession() {
  let phase = 'idle';
  let streaming = false;
  let note = '';

  function idle() {
    phase = 'idle';
    streaming = false;
    note = '';
    return { phase: 'idle', done: true, stopEncoder: true };
  }

  return {
    phase() { return phase; },
    streaming() { return streaming; },
    note() { return note; },
    begin() {
      if (phase !== 'idle') {
        const err = new Error('an encoder is already running');
        err.code = 'ENCODER_BUSY';
        throw err;
      }
      phase = 'live';
      streaming = true;
      note = '';
    },
    failStart() {
      return idle();
    },
    encoderEnded() {
      return idle();
    },
    destinationDown() {
      return { phase, streaming, interruptEncoder: false };
    },
    stop({ recording = false } = {}) {
      const wasStreaming = streaming;
      streaming = false;
      if (recording && wasStreaming && phase !== 'idle') {
        phase = 'recording';
        note = 'The stream stopped. Recording is still on.';
        return { stopEncoder: false, phase: 'live', recording: true, message: note };
      }
      note = '';
      phase = 'idle';
      return { stopEncoder: true, phase: 'idle', recording: false, message: '' };
    },
  };
}

module.exports = { createLiveSession };
