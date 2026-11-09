'use strict';
// Runs in the overlay page before its scripts. Taps Web Audio into the mixer and
// applies the layer volume. The page does not get node or ipc.
const { ipcRenderer } = require('electron');

let volume = 1;
let muted = false;

function applyMedia() {
  try {
    document.querySelectorAll('audio,video').forEach((el) => {
      el.volume = volume;
      el.muted = muted;
    });
  } catch { /* the document may not exist yet */ }
}

ipcRenderer.on('bc-overlay-gain', (_e, msg) => {
  volume = Math.max(0, Math.min(1, Number(msg && msg.volume != null ? msg.volume : 1)));
  muted = !!(msg && msg.muted);
  applyMedia();
});

function tapContext(ctx) {
  if (!ctx || ctx.__obstTapped) return ctx;
  try {
    ctx.__obstTapped = true;
    const gain = ctx.createGain();
    gain.gain.value = muted ? 0 : volume;
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    const orig = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (dest, output, input) {
      if (dest === ctx.destination) {
        try { orig.call(this, gain, output, input); } catch { /* already connected */ }
        return dest;
      }
      return orig.call(this, dest, output, input);
    };
    gain.connect(proc);
    proc.connect(ctx.destination);
    proc.onaudioprocess = (ev) => {
      if (muted || volume === 0) return;
      const left = ev.inputBuffer.getChannelData(0);
      const pcm = new Uint8Array(left.length * 2);
      for (let i = 0; i < left.length; i++) {
        const s = Math.max(-1, Math.min(1, left[i] * volume));
        const n = s < 0 ? s * 0x8000 : s * 0x7fff;
        const v = n | 0;
        pcm[i * 2] = v & 0xff;
        pcm[i * 2 + 1] = (v >> 8) & 0xff;
      }
      ipcRenderer.send('bc-overlay-pcm', { pcm });
    };
    ctx.resume().catch(() => {});
  } catch { /* a page without Web Audio still paints */ }
  return ctx;
}

const Native = window.AudioContext || window.webkitAudioContext;
if (Native) {
  const Wrapped = function WrappedAudio(...args) {
    return tapContext(new Native(...args));
  };
  Wrapped.prototype = Native.prototype;
  window.AudioContext = Wrapped;
  if (window.webkitAudioContext) window.webkitAudioContext = Wrapped;
}

window.addEventListener('DOMContentLoaded', applyMedia);
