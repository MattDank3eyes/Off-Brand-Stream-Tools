'use strict';
// A pick that never settles must not freeze the rest of the app. The timer and
// the cancel both run on the event loop, so a stuck portal call cannot stop paints.

class CancelToken {
  constructor() {
    this.cancelled = false;
    this._fns = [];
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    const fns = this._fns.splice(0);
    for (const fn of fns) {
      try { fn(); } catch { /* a listener must not block the cancel */ }
    }
  }

  onCancel(fn) {
    if (this.cancelled) { fn(); return; }
    this._fns.push(fn);
  }
}

function withDeadline(work, ms, label, cancel) {
  const name = label || 'window picker';
  const limit = Math.max(1, Number(ms) || 1);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`${name} timed out`)), limit);
    if (cancel && typeof cancel.onCancel === 'function') {
      cancel.onCancel(() => finish(reject, new Error('Cancelled')));
    }
    const pending = typeof work === 'function' ? Promise.resolve().then(work) : Promise.resolve(work);
    pending.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

module.exports = { CancelToken, withDeadline };
