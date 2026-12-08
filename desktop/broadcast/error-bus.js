'use strict';
// One sink for crashes. A missing sink drops the event instead of throwing.

let sink = () => {};

function reportAppError(event) {
  try { sink(event || {}); } catch { /* reporting must not take the app down */ }
}

function setErrorSink(fn) {
  sink = typeof fn === 'function' ? fn : () => {};
}

module.exports = { reportAppError, setErrorSink };
