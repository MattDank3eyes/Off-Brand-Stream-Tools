'use strict';
// One screen or window portal request at a time. A second call joins the
// request that is already open. Cancel closes that request before another starts.

const HANDSHAKE_MS = 8000;
const PICKER_MS = 60000;

function portalWaitMs(pickerShown) {
  return pickerShown ? PICKER_MS : HANDSHAKE_MS;
}

function portalErrorCopy(reason) {
  return {
    title: 'The screen picker did not open.',
    detail: String(reason || 'The desktop portal did not answer.'),
    hint: 'If no KDE picker appeared, restart the screen-sharing service',
    retry: true,
  };
}

function portalLogLine({ kind, code, pickerShown, buffer, modifier, state } = {}) {
  return `portal ${kind || 'screen'} response ${code == null ? 'none' : code} pickerShown=${pickerShown ? 'true' : 'false'} buffer=${buffer || 'none'} modifier=${modifier || 'unknown'} state=${state || 'unknown'}`;
}

function createSettledGate() {
  let blocking = null;
  return {
    pending() { return !!blocking; },
    run(task) {
      if (blocking) return { started: false, promise: blocking };
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      blocking = promise;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
        if (blocking === promise) blocking = null;
      };
      try {
        Promise.resolve(task()).then((value) => finish(resolve, value), (error) => finish(reject, error));
      } catch (error) {
        finish(reject, error);
      }
      return { started: true, promise };
    },
  };
}

function createPortalFlight() {
  let current = null;
  return {
    pending() { return !!(current && !current.settled); },
    run(kind, task) {
      if (current && !current.settled) return { started: false, promise: current.promise };
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      const flight = {
        kind,
        settled: false,
        promise,
        close: null,
        cancel() {
          if (flight.settled) return;
          try { if (typeof flight.close === 'function') flight.close(); } catch { /* already closed */ }
          flight.settled = true;
          reject(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }));
          if (current === flight) current = null;
        },
      };
      current = flight;
      let result;
      try { result = task(flight); } catch (error) {
        flight.settled = true;
        reject(error);
        if (current === flight) current = null;
        return { started: true, promise };
      }
      Promise.resolve(result).then((value) => {
        if (flight.settled) return;
        flight.settled = true;
        resolve(value);
        if (current === flight) current = null;
      }, (error) => {
        if (flight.settled) return;
        flight.settled = true;
        reject(error);
        if (current === flight) current = null;
      });
      return { started: true, promise };
    },
    cancel() {
      if (current && !current.settled) current.cancel();
    },
  };
}

module.exports = {
  HANDSHAKE_MS, PICKER_MS, portalWaitMs, portalErrorCopy, portalLogLine, createPortalFlight, createSettledGate,
};
