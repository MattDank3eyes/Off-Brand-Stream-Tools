'use strict';
// Built-in alert sounds, synthesized with Web Audio (no files to load, works in OBS). AlertSounds.play(name, volume 0..1).
(function (root) {
  let ctx = null;
  const ac = () => { if (!ctx) { const C = root.AudioContext || root.webkitAudioContext; if (!C) return null; ctx = new C(); } if (ctx.state === 'suspended') ctx.resume().catch(() => {}); return ctx; };
  function tone(c, out, { f, t = 0, d = 0.3, type = 'sine', g = 0.5, to }) {
    const o = c.createOscillator(), v = c.createGain(), s = c.currentTime + t;
    o.type = type; o.frequency.setValueAtTime(f, s); if (to) o.frequency.exponentialRampToValueAtTime(to, s + d);
    v.gain.setValueAtTime(0.0001, s); v.gain.exponentialRampToValueAtTime(g, s + 0.012); v.gain.exponentialRampToValueAtTime(0.0001, s + d);
    o.connect(v); v.connect(out); o.start(s); o.stop(s + d + 0.05);
  }
  function noise(c, out, { t = 0, d = 0.5, g = 0.3 }) {
    const n = c.createBufferSource(), b = c.createBuffer(1, Math.floor(c.sampleRate * d), c.sampleRate), x = b.getChannelData(0);
    for (let i = 0; i < x.length; i++) x[i] = (Math.random() * 2 - 1) * Math.sin(Math.PI * i / x.length);
    const flt = c.createBiquadFilter(); flt.type = 'bandpass'; flt.frequency.setValueAtTime(400, c.currentTime + t); flt.frequency.exponentialRampToValueAtTime(3000, c.currentTime + t + d);
    const v = c.createGain(); v.gain.value = g; n.buffer = b; n.connect(flt); flt.connect(v); v.connect(out); n.start(c.currentTime + t);
  }
  const SOUNDS = {
    chime: (c, o) => { [880, 1108.7, 1318.5].forEach((f, i) => tone(c, o, { f, t: i * 0.09, d: 0.9, g: 0.35 })); },
    coin: (c, o) => { tone(c, o, { f: 988, d: 0.08, type: 'square', g: 0.18 }); tone(c, o, { f: 1319, t: 0.08, d: 0.4, type: 'square', g: 0.18 }); },
    levelup: (c, o) => { [523, 659, 784, 1047, 1319].forEach((f, i) => tone(c, o, { f, t: i * 0.07, d: 0.22, type: 'triangle', g: 0.35 })); },
    fanfare: (c, o) => { [[523, 0, 0.15], [523, 0.16, 0.15], [523, 0.32, 0.15], [698, 0.5, 0.7]].forEach(([f, t, d]) => { tone(c, o, { f, t, d, type: 'sawtooth', g: 0.12 }); tone(c, o, { f: f * 1.5, t, d, type: 'triangle', g: 0.12 }); }); },
    bell: (c, o) => { [[660, 1.6, 0.4], [1320, 1.2, 0.18], [1980, 0.8, 0.1]].forEach(([f, d, g]) => tone(c, o, { f, d, g })); },
    whoosh: (c, o) => { noise(c, o, { d: 0.6, g: 0.5 }); },
  };
  function play(name, volume) {
    const fn = SOUNDS[name]; if (!fn) return false;
    const c = ac(); if (!c) return false;
    const out = c.createGain(); out.gain.value = Math.max(0, Math.min(1, volume == null ? 0.8 : volume)); out.connect(c.destination);
    try { fn(c, out); return true; } catch { return false; }
  }
  root.AlertSounds = { play, names: Object.keys(SOUNDS) };
}(typeof self !== 'undefined' ? self : this));
