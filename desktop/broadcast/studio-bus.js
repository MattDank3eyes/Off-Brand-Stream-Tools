'use strict';
// Preview is what you edit. Program is what a send uses.
// Studio Mode off keeps them locked. Take copies preview onto program.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OffBrandStudio = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createStudioBus(sceneId) {
    const first = sceneId || '';
    const bus = {
      studio: false,
      previewId: first,
      programId: first,
      fading: false,
    };
    function edit(id) {
      bus.previewId = id;
      if (!bus.studio) bus.programId = id;
      return bus;
    }
    function setStudio(on) {
      bus.studio = !!on;
      if (!bus.studio) bus.programId = bus.previewId;
      return bus;
    }
    function take(fadeMs) {
      const ms = Math.max(0, Number(fadeMs) || 0);
      const from = bus.programId;
      const to = bus.previewId;
      if (!bus.studio || from === to) {
        bus.programId = to;
        return { kind: 'cut', from, to, ms: 0 };
      }
      if (ms <= 0) {
        bus.programId = to;
        return { kind: 'cut', from, to, ms: 0 };
      }
      bus.fading = true;
      return {
        kind: 'fade',
        from,
        to,
        ms,
        commit() { bus.programId = to; bus.fading = false; },
      };
    }
    return { bus, edit, setStudio, take };
  }
  return { createStudioBus };
}));
