'use strict';
// Local relay: one publisher, N file sinks, byte-for-byte copy.
// The publisher is a single TCP connection on 127.0.0.1. A second connection is dropped.
// There is no transcode here. Destination URLs and stream keys are rejected.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { assertSinkId, assertNotRemote } = require('./sinks');

function loopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function bearerOk(req, token) {
  const h = req.headers.authorization || '';
  const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(h);
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createRelay({ dir, token = crypto.randomBytes(32).toString('base64url'), highWaterMark = 0 } = {}) {
  if (!dir) throw new Error('relay needs a directory');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let phase = 'idle'; // idle | armed | live
  let finishing = null;
  let publisher = null;
  let streams = [];
  let publisherBytes = 0;
  let flowBlocked = 0;
  const taps = [];
  let sessionDir = null;
  let sinkMeta = [];
  let audio = false;
  let armTimer = null;
  let liveResolve = null;
  let liveReject = null;
  let doneResolve = null;
  let livePromise = Promise.resolve();
  let donePromise = Promise.resolve();
  const listeners = new Set();

  function snapshot() {
    return {
      phase,
      publisherBytes,
      droppedBytes: taps.reduce((n, t) => n + (t.dropped || 0), 0),
      audio,
      sessionDir,
      sinks: sinkMeta.map((s) => ({ id: s.id, label: s.label, path: s.file })),
    };
  }
  function emit() {
    const s = snapshot();
    for (const fn of listeners) fn(s);
  }

  function clearArmTimer() {
    if (armTimer) { clearTimeout(armTimer); armTimer = null; }
  }

  function endStreams() {
    const pending = streams.map((s) => new Promise((resolve) => {
      const stream = s.stream;
      if (!stream || stream.closed || stream.writableEnded || stream.destroyed) { resolve(); return; }
      const timer = setTimeout(() => { try { stream.destroy(); } catch { /* already closed */ } resolve(); }, 1000);
      stream.end(() => { clearTimeout(timer); resolve(); });
    }));
    streams = [];
    flowBlocked = 0;
    return Promise.all(pending);
  }

  // flowBlocked is only the sinks of THIS session. A paused publisher hides the
  // encoder's TCP close until it is resumed, so a stale count deadlocks the next send.
  function syncBackpressure() {
    let n = 0;
    for (const s of [...streams, ...taps]) {
      if (s.held || s.maxQueueBytes || !s.stream) { s.blocked = false; continue; }
      const needs = !!(s.blocked && s.stream.writableNeedDrain);
      s.blocked = needs;
      if (needs) n += 1;
    }
    flowBlocked = n;
    if (!publisher) return n;
    if (n === 0) publisher.resume();
    else publisher.pause();
    return n;
  }

  function releasePublisher() {
    for (const s of streams) s.blocked = false;
    for (const t of taps) if (!t.maxQueueBytes) t.blocked = false;
    flowBlocked = 0;
    if (publisher) publisher.resume();
  }

  let closing = false;
  function finishPublisher() {
    if (finishing) return finishing;
    if (closing) return donePromise;
    if (phase === 'idle' && !publisher && streams.length === 0) return donePromise;
    const wasArmed = phase === 'armed';
    closing = true;
    phase = 'idle';
    const sock = publisher;
    publisher = null;
    clearArmTimer();
    if (wasArmed && liveReject) liveReject(Object.assign(new Error('relay arm cancelled'), { code: 'ARM_CANCELLED' }));
    finishing = endStreams().then(() => {
      closing = false;
      finishing = null;
      const snap = snapshot();
      if (doneResolve) doneResolve(snap);
      emit();
      return snap;
    });
    if (sock) { try { sock.destroy(); } catch { /* already closing */ } }
    for (const tap of taps.splice(0)) {
      try { tap.stream.end(); } catch { /* already closed */ }
    }
    return finishing;
  }

  function addTap(writable, opts = {}) {
    const maxQueueBytes = Number(opts.maxQueueBytes) || 0;
    const tap = { stream: writable, blocked: false, queue: [], queued: 0, dropped: 0, maxQueueBytes };
    const flush = () => {
      while (tap.queue.length && !tap.blocked) {
        const buf = tap.queue.shift();
        tap.queued -= buf.length;
        if (!tap.stream.writable) { tap.dropped += buf.length; continue; }
        if (!tap.stream.write(buf)) tap.blocked = true;
      }
    };
    tap.flush = flush;
    taps.push(tap);
    writable.on('drain', () => {
      if (!tap.blocked) return;
      tap.blocked = false;
      if (tap.maxQueueBytes) flush();
      else syncBackpressure();
    });
    writable.on('error', () => {});
    return () => {
      const i = taps.indexOf(tap);
      if (i >= 0) taps.splice(i, 1);
    };
  }

  const media = net.createServer((socket) => {
    if (!loopback(socket.remoteAddress) || phase !== 'armed' || publisher) {
      socket.destroy();
      return;
    }
    clearArmTimer();
    phase = 'live';
    publisher = socket;
    publisherBytes = 0;
    socket.setNoDelay(true);
    const writers = () => [...streams, ...taps];
    socket.on('data', (buf) => {
      publisherBytes += buf.length;
      for (const s of writers()) {
        if (s.maxQueueBytes) {
          if (s.queued + buf.length > s.maxQueueBytes) s.dropped += buf.length;
          else { s.queue.push(buf); s.queued += buf.length; s.flush(); }
          continue;
        }
        if (s.held || !s.stream.writable) continue;
        if (!s.stream.write(buf)) s.blocked = true;
      }
      syncBackpressure();
    });
    for (const s of streams) {
      s.stream.on('drain', () => syncBackpressure());
    }
    // Only this socket may finish its own session. A late close from the previous
    // publisher must not cancel the next arm.
    const ended = () => { if (publisher === socket) finishPublisher(); };
    socket.on('end', ended);
    socket.on('close', ended);
    socket.on('error', () => ended());
    if (liveResolve) liveResolve();
    emit();
  });

  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      const json = JSON.stringify(body);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json), 'cache-control': 'no-store' });
      res.end(json);
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      send(200, { ok: true, role: 'broadcaster-relay' });
      return;
    }
    if (!bearerOk(req, token)) { send(401, { error: 'unauthorized' }); return; }
    if (req.method === 'GET' && url.pathname === '/status') { send(200, snapshot()); return; }
    if (req.method === 'POST' && url.pathname === '/session/stop') {
      if (publisher) publisher.destroy();
      else finishPublisher();
      send(200, { ok: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      let raw = '';
      req.on('data', (c) => { raw += c; if (raw.length > 4096) req.destroy(); });
      req.on('end', () => {
        let body;
        try { body = raw ? JSON.parse(raw) : {}; } catch { send(400, { error: 'bad json' }); return; }
        try {
          const armed = arm(body);
          send(200, { ok: true, mediaPort: addressOf(media).port, sinks: armed.sinks });
        } catch (e) {
          send(e.code === 'ENCODER_BUSY' || e.code === 'RELAY_BUSY' ? 409 : 400, { error: e.code || 'bad request' });
        }
      });
      return;
    }
    send(404, { error: 'not found' });
  });

  function arm({ sinks, audio: withAudio = false } = {}) {
    if (phase !== 'idle' || finishing) {
      const err = new Error('relay already has a publisher');
      err.code = 'RELAY_BUSY';
      throw err;
    }
    if (!Array.isArray(sinks) || sinks.length === 0) {
      const err = new Error('pick at least one local sink');
      err.code = 'NO_SINKS';
      throw err;
    }
    const chosen = [];
    const seen = new Set();
    for (const id of sinks) {
      assertNotRemote(id);
      const row = assertSinkId(id);
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      chosen.push(row);
    }
    sessionDir = fs.mkdtempSync(path.join(dir, 'send-'));
    sinkMeta = chosen.map((row) => ({ ...row, file: path.join(sessionDir, `${row.id}.ts`) }));
    const streamOpts = highWaterMark > 0 ? { highWaterMark } : undefined;
    streams = sinkMeta.map((row) => ({ id: row.id, blocked: false, stream: fs.createWriteStream(row.file, streamOpts) }));
    flowBlocked = 0;
    for (const s of streams) s.stream.on('error', () => {});
    publisherBytes = 0;
    audio = !!withAudio;
    phase = 'armed';
    livePromise = new Promise((resolve, reject) => { liveResolve = resolve; liveReject = reject; });
    donePromise = new Promise((resolve) => { doneResolve = resolve; });
    clearArmTimer();
    armTimer = setTimeout(() => {
      if (phase === 'armed') finishPublisher();
    }, 10000);
    if (armTimer.unref) armTimer.unref();
    emit();
    return { mediaPort: addressOf(media).port, sinks: chosen.map((s) => s.id), live: livePromise, done: donePromise, sessionDir };
  }

  function holdSink(id) {
    const row = streams.find((s) => s.id === id);
    if (!row || row.held) return false;
    row.held = true;
    row.blocked = false;
    try { row.stream.end(); } catch { /* already closed */ }
    syncBackpressure();
    return true;
  }

  function resumeSink(id) {
    const meta = sinkMeta.find((s) => s.id === id);
    if (!meta) return false;
    let row = streams.find((s) => s.id === id);
    if (row && !row.held) return true;
    const stream = fs.createWriteStream(meta.file, highWaterMark > 0 ? { flags: 'a', highWaterMark } : { flags: 'a' });
    stream.on('error', () => {});
    if (!row) {
      row = { id, blocked: false, held: false, stream };
      streams.push(row);
    } else {
      row.stream = stream;
      row.held = false;
      row.blocked = false;
    }
    stream.on('drain', () => syncBackpressure());
    return true;
  }

  function abort() {
    return finishPublisher();
  }

  function addressOf(srv) { return srv.address(); }

  return new Promise((resolve, reject) => {
    media.once('error', reject);
    media.listen(0, '127.0.0.1', () => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        media.removeListener('error', reject);
        resolve({
          token,
          url: `http://127.0.0.1:${server.address().port}`,
          port: server.address().port,
          mediaPort: media.address().port,
          address: server.address().address,
          mediaAddress: media.address().address,
          arm,
          releasePublisher,
          holdSink,
          resumeSink,
          addTap,
          abort,
          snapshot,
          subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
          close() {
            return finishPublisher().catch(() => {}).then(() => new Promise((done) => {
              media.close(() => server.close(() => done()));
            }));
          },
        });
      });
    });
  });
}

module.exports = { createRelay };
