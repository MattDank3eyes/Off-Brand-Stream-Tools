'use strict';
// Restarts one RTMP output. The capture process and the preview are not this
// machine's job: a drop only moves this output to reconnecting and asks the
// caller to open a new copy of the same encoded bytes.

const DEFAULT_DELAYS = Object.freeze([1000, 2000, 4000, 8000, 15000]);

function createReconnect({ delays = DEFAULT_DELAYS } = {}) {
  let state = 'idle';
  let reconnects = 0;
  let attempt = 0;
  const steps = delays.length ? delays : DEFAULT_DELAYS;
  return {
    get state() { return state; },
    get reconnects() { return reconnects; },
    markConnecting() {
      if (state !== 'reconnecting') state = 'connecting';
    },
    markLive() {
      state = 'live';
      attempt = 0;
    },
    markDropped() {
      if (state === 'stopped') return null;
      reconnects += 1;
      state = 'reconnecting';
      const wait = steps[Math.min(attempt, steps.length - 1)];
      attempt += 1;
      return wait;
    },
    stop() {
      state = 'stopped';
      return null;
    },
  };
}

function attachOutput({ start, machine, onChange, isStopped }) {
  let timer = null;
  let generation = 0;
  let handle = null;
  function notify() { if (typeof onChange === 'function') onChange(machine); }
  function clear() {
    if (timer) { clearTimeout(timer); timer = null; }
  }
  async function connect() {
    if (isStopped()) return;
    const gen = ++generation;
    machine.markConnecting();
    notify();
    try {
      handle = await start();
      if (gen !== generation || isStopped()) {
        try { handle.stop(); } catch { /* the output is already gone */ }
        return;
      }
      machine.markLive();
      notify();
      const dropped = () => fail(gen);
      handle.done.then(dropped, dropped);
    } catch {
      fail(gen);
    }
  }
  function fail(gen) {
    if (gen !== generation || isStopped() || machine.state === 'stopped') return;
    generation += 1;
    try { if (handle) handle.stop(); } catch { /* already closed */ }
    handle = null;
    const wait = machine.markDropped();
    notify();
    if (wait == null) return;
    clear();
    timer = setTimeout(() => { connect(); }, wait);
  }
  return {
    connect,
    stop() {
      machine.stop();
      generation += 1;
      clear();
      try { if (handle) handle.stop(); } catch { /* already closed */ }
      handle = null;
      notify();
    },
  };
}

module.exports = { DEFAULT_DELAYS, createReconnect, attachOutput };
