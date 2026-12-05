'use strict';
// One ScreenCast request at a time. A saved source is reused. A second call
// does not open another picker. Cancel and delete both end the request.

function createDisplayPicker() {
  let current = null;
  const saved = { screen: null, window: null };
  return {
    savedId(kind) {
      const row = saved[kind];
      return row && row.id ? String(row.id) : '';
    },
    remember(kind, source) {
      const which = kind === 'screen' ? 'screen' : 'window';
      if (source && source.id) saved[which] = source;
    },
    forget(kind) {
      if (kind === 'screen' || kind === 'window') saved[kind] = null;
      else { saved.screen = null; saved.window = null; }
      current = null;
    },
    request({ kind, replace = false, load }) {
      const which = kind === 'screen' ? 'screen' : 'window';
      if (!replace && saved[which]) return Promise.resolve({ source: saved[which], picker: false, kind: which });
      if (current && current.kind === which && !replace) return current.promise;
      let promise;
      promise = Promise.resolve()
        .then(() => (typeof load === 'function' ? load(which) : null))
        .then((source) => {
          if (source && source.id) saved[which] = source;
          return { source: source || null, picker: true, kind: which };
        })
        .finally(() => {
          if (current && current.promise === promise) current = null;
        });
      current = { kind: which, promise };
      return promise;
    },
  };
}

function decideDesktopOpen({ kind, token, replace = false, pending = false } = {}) {
  const which = kind === 'screen' ? 'screen' : 'window';
  if (pending && !replace) return { mode: 'join', kind: which, id: token || '' };
  if (token && !replace) return { mode: 'restore', kind: which, id: String(token) };
  return { mode: 'picker', kind: which, id: '' };
}

const desktopPicker = createDisplayPicker();

module.exports = { createDisplayPicker, desktopPicker, decideDesktopOpen };
