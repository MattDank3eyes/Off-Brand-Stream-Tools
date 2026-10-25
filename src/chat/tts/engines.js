'use strict';
// Server-side TTS engines (pluggable). Used when a user picks "server audio" or when the overlay reports
// that speechSynthesis has no voices (common in OBS's browser source) and auto-fallback is on.
//
// Engine interface: { id, label, available: boolean, note, synthesize(text, { voice, rate, volume }) -> Promise<{ mime, data }> }
//
//   espeak-ng  free, offline, GPLv3, Linux/Windows/macOS. Robotic but tiny and instant. `apt install espeak-ng`,
//              Windows: .msi from https://github.com/espeak-ng/espeak-ng/releases. Auto-detected on PATH.
//   piper      free, offline neural voices (much more natural), Linux/Windows/macOS. `pip install piper-tts`
//              (https://github.com/OHF-Voice/piper1-gpl) + a voice .onnx from https://huggingface.co/rhasspy/piper-voices.
//              Set PIPER_BIN and PIPER_MODEL.
//   google     Google Cloud Text-to-Speech REST API with an API key (GOOGLE_TTS_API_KEY). Paid beyond the free tier;
//              NOT tested here (no key).
// Text is passed on stdin (never as a command-line argument) and processes run without a shell.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_TEXT = 600;
const MAX_AUDIO = 8 * 1024 * 1024;
const TIMEOUT_MS = 20000;

function runProcess(bin, args, input, { timeoutMs = TIMEOUT_MS, collectStdout = true } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false }); } catch (e) { return reject(e); }
    const chunks = []; let size = 0; let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${path.basename(bin)} timed out`)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.stdout.on('data', (c) => {
      if (!collectStdout) return;
      size += c.length;
      if (size > MAX_AUDIO) { child.kill('SIGKILL'); return; }
      chunks.push(c);
    });
    child.stderr.on('data', (c) => { if (err.length < 2000) err += c.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${path.basename(bin)} exited with ${code}: ${err.trim().slice(0, 200)}`));
      resolve(Buffer.concat(chunks));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function createEngines(cfg = {}, { fetchImpl = globalThis.fetch } = {}) {
  // global concurrency cap (synthesis is CPU work shared by every user on a cloud server)
  let active = 0; const waiters = [];
  const limit = async (fn) => {
    if (active >= (cfg.maxConcurrent || 2)) await new Promise((r) => waiters.push(r));
    active++;
    try { return await fn(); } finally { active--; const w = waiters.shift(); if (w) w(); }
  };
  const clean = (t) => String(t || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MAX_TEXT);

  const engines = {
    'espeak-ng': {
      id: 'espeak-ng', label: 'eSpeak NG (offline)', available: !!cfg.espeakBin && !cfg.disabled,
      note: cfg.espeakBin ? '' : 'espeak-ng not found on PATH (set ESPEAK_NG_BIN)',
      async synthesize(text, { voice, rate = 1, volume = 1, pitch } = {}) {
        const v = /^[a-z]{2,3}(-[a-z0-9]{2,12}){0,2}(\+[a-z0-9]{1,12})?$/i.test(voice || '') ? voice : 'en-us';
        const args = ['--stdin', '--stdout', '-v', v, '-s', String(Math.round(175 * Math.min(2, Math.max(0.5, rate)))), '-a', String(Math.round(100 * Math.min(1, Math.max(0, volume))))];
        if (Number.isFinite(pitch)) args.push('-p', String(Math.round(Math.min(99, Math.max(0, pitch)))));
        const data = await limit(() => runProcess(cfg.espeakBin, args, clean(text)));
        if (data.length < 44) throw new Error('espeak-ng produced no audio');
        return { mime: 'audio/wav', data };
      },
    },
    piper: {
      id: 'piper', label: 'Piper (offline neural)', available: !!(cfg.piperBin && cfg.piperModel && fs.existsSync(cfg.piperModel)) && !cfg.disabled,
      note: cfg.piperBin && cfg.piperModel ? '' : 'set PIPER_BIN and PIPER_MODEL',
      async synthesize(text, { rate = 1, volume = 1 } = {}) {
        const out = path.join(os.tmpdir(), `sa-piper-${crypto.randomBytes(8).toString('hex')}.wav`);
        const args = ['-m', cfg.piperModel, '-f', out, '--length-scale', (1 / Math.min(2, Math.max(0.5, rate))).toFixed(2), '--volume', String(Math.min(1, Math.max(0, volume)))];
        try {
          await limit(() => runProcess(cfg.piperBin, args, clean(text), { collectStdout: false, timeoutMs: 45000 }));
          const st = fs.statSync(out);
          if (st.size > MAX_AUDIO || st.size < 44) throw new Error('piper output size unexpected');
          return { mime: 'audio/wav', data: fs.readFileSync(out) };
        } finally { fs.rm(out, { force: true }, () => {}); }
      },
    },
    google: {
      id: 'google', label: 'Google Cloud TTS (API key)', available: !!cfg.googleKey && !cfg.disabled,
      note: cfg.googleKey ? 'untested here' : 'set GOOGLE_TTS_API_KEY',
      async synthesize(text, { voice, rate = 1 } = {}) {
        // https://cloud.google.com/text-to-speech/docs/reference/rest/v1/text/synthesize
        const body = { input: { text: clean(text) }, voice: { languageCode: 'en-US' }, audioConfig: { audioEncoding: 'MP3', speakingRate: Math.min(2, Math.max(0.5, rate)) } };
        if (/^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9-]{1,40}$/.test(voice || '')) { body.voice.name = voice; body.voice.languageCode = voice.slice(0, 5); }
        const r = await limit(() => fetchImpl('https://texttospeech.googleapis.com/v1/text:synthesize', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': cfg.googleKey }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
        }));
        if (!r.ok) throw new Error(`Google TTS HTTP ${r.status}`);
        const j = await r.json();
        if (!j || typeof j.audioContent !== 'string') throw new Error('Google TTS: no audioContent');
        return { mime: 'audio/mpeg', data: Buffer.from(j.audioContent, 'base64') };
      },
    },
  };
  return {
    list: () => Object.values(engines).map((e) => ({ id: e.id, label: e.label, available: e.available, note: e.note })),
    available: (id) => !!(engines[id] && engines[id].available),
    firstAvailable: () => (Object.values(engines).find((e) => e.available) || {}).id || null,
    synthesize(id, text, opts) {
      const e = engines[id];
      if (!e || !e.available) return Promise.reject(new Error(`TTS engine ${id} is not available`));
      return e.synthesize(text, opts);
    },
    _engines: engines,
  };
}

module.exports = { createEngines, runProcess };
