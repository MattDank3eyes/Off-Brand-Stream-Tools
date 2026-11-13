'use strict';
// One already-encoded MPEG-TS uplink is remuxed (-c copy, no second video encoder) and
// published to an RTMP(S) address. The remux process arguments are only local pipes.
// The server URL and stream key stay in this process.
const { spawn } = require('child_process');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { redact } = require('./redact');

const REMUX_ARGS = Object.freeze(['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0', '-c', 'copy', '-f', 'flv', 'pipe:1']);

function parseRtmpTarget(serverUrl, streamKey) {
  let url;
  try { url = new URL(String(serverUrl || '').trim()); } catch {
    throw Object.assign(new Error('The stream URL must start with rtmp:// or rtmps://.'), { code: 'BAD_RTMP_URL' });
  }
  if (url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:') {
    throw Object.assign(new Error('The stream URL must start with rtmp:// or rtmps://.'), { code: 'BAD_RTMP_URL' });
  }
  const key = String(streamKey || '');
  if (!key.trim() || /[\r\n]/.test(key)) {
    throw Object.assign(new Error('The stream key is empty.'), { code: 'BAD_RTMP_KEY' });
  }
  const parts = url.pathname.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const app = parts[0] || 'live';
  const streamName = [...parts.slice(1), key].filter(Boolean).join('/');
  const port = url.port ? Number(url.port) : (url.protocol === 'rtmps:' ? 443 : 1935);
  if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('The stream URL host or port is not usable.'), { code: 'BAD_RTMP_URL' });
  }
  return {
    host: url.hostname,
    port,
    tls: url.protocol === 'rtmps:',
    app,
    streamName,
    tcUrl: `${url.protocol}//${url.host}/${app}`,
  };
}

function amfString(value) {
  const body = Buffer.from(String(value));
  const out = Buffer.alloc(3 + body.length);
  out[0] = 0x02;
  out.writeUInt16BE(body.length, 1);
  body.copy(out, 3);
  return out;
}
function amfNumber(value) {
  const out = Buffer.alloc(9);
  out[0] = 0x00;
  out.writeDoubleBE(value, 1);
  return out;
}
const AMF_NULL = Buffer.from([0x05]);
function amfBoolean(value) {
  return Buffer.from([0x01, value ? 0x01 : 0x00]);
}
function amfObject(pairs) {
  const parts = [Buffer.from([0x03])];
  for (const [key, val] of pairs) {
    const name = Buffer.from(key);
    const head = Buffer.alloc(2 + name.length);
    head.writeUInt16BE(name.length, 0);
    name.copy(head, 2);
    parts.push(head, val);
  }
  parts.push(Buffer.from([0x00, 0x00, 0x09]));
  return Buffer.concat(parts);
}

function writeMessage(socket, csid, type, streamId, timestamp, payload, chunkSize) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const ts = timestamp >>> 0;
  const extended = ts >= 0xffffff;
  const header = Buffer.alloc(11);
  const tsField = extended ? 0xffffff : ts;
  header[0] = (tsField >>> 16) & 0xff;
  header[1] = (tsField >>> 8) & 0xff;
  header[2] = tsField & 0xff;
  header[3] = (body.length >>> 16) & 0xff;
  header[4] = (body.length >>> 8) & 0xff;
  header[5] = body.length & 0xff;
  header[6] = type;
  header.writeUInt32LE(streamId >>> 0, 7);
  const basic = Buffer.from([csid & 0x3f]);
  const ext = extended ? (() => { const b = Buffer.alloc(4); b.writeUInt32BE(ts, 0); return b; })() : Buffer.alloc(0);
  let sent = 0;
  const first = Math.min(chunkSize, body.length);
  socket.write(Buffer.concat([basic, header, ext, body.subarray(0, first)]));
  sent = first;
  while (sent < body.length) {
    const n = Math.min(chunkSize, body.length - sent);
    socket.write(Buffer.concat([Buffer.from([0xc0 | (csid & 0x3f)]), body.subarray(sent, sent + n)]));
    sent += n;
  }
}

function createReader() {
  let buf = Buffer.alloc(0);
  let chunkSize = 128;
  const messages = [];
  const partial = new Map();
  function headerSize(fmt, first) {
    const cs = first & 0x3f;
    let n = fmt === 0 ? 12 : fmt === 1 ? 8 : fmt === 2 ? 4 : 1;
    if (cs === 0) n += 1;
    if (cs === 1) n += 2;
    return n;
  }
  return {
    get chunkSize() { return chunkSize; },
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      for (;;) {
        if (buf.length < 1) break;
        const fmt = buf[0] >> 6;
        const need = headerSize(fmt, buf[0]);
        if (buf.length < need) break;
        const csid = buf[0] & 0x3f;
        const hlen = fmt === 0 ? 11 : fmt === 1 ? 7 : fmt === 2 ? 3 : 0;
        const h = buf.subarray(need - hlen, need);
        const prev = partial.get(csid) || { data: Buffer.alloc(0), length: 0, type: 0, streamId: 0, timestamp: 0 };
        const timestamp = hlen >= 3 ? ((h[0] << 16) | (h[1] << 8) | h[2]) : prev.timestamp;
        const length = hlen >= 6 ? ((h[3] << 16) | (h[4] << 8) | h[5]) : prev.length;
        const type = hlen >= 7 ? h[6] : prev.type;
        const streamId = hlen >= 11 ? h.readUInt32LE(7) : prev.streamId;
        const have = fmt === 3 ? prev.data.length : 0;
        const want = length - have;
        const take = Math.min(chunkSize, want);
        if (buf.length < need + take) break;
        const piece = buf.subarray(need, need + take);
        buf = buf.subarray(need + take);
        const data = have ? Buffer.concat([prev.data, piece]) : piece;
        if (data.length < length) {
          partial.set(csid, { data, length, type, streamId, timestamp });
          continue;
        }
        partial.delete(csid);
        if (type === 1 && data.length >= 4) chunkSize = data.readUInt32BE(0);
        out.push({ type, payload: data, streamId, timestamp });
      }
      return out;
    },
  };
}

function createFlvReader(onTag) {
  let buf = Buffer.alloc(0);
  let ready = false;
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (!ready) {
        if (buf.length < 9 || buf.subarray(0, 3).toString() !== 'FLV') return;
        const skip = buf.readUInt32BE(5) + 4;
        if (buf.length < skip) return;
        buf = buf.subarray(skip);
        ready = true;
      }
      while (buf.length >= 15) {
        const size = (buf[1] << 16) | (buf[2] << 8) | buf[3];
        if (buf.length < 15 + size) return;
        const type = buf[0];
        const timestamp = ((buf[7] << 24) | (buf[4] << 16) | (buf[5] << 8) | buf[6]) >>> 0;
        const data = Buffer.from(buf.subarray(11, 11 + size));
        buf = buf.subarray(15 + size);
        if (type === 8 || type === 9 || type === 18) onTag({ type, timestamp, data });
      }
    },
  };
}

function connectSocket(target) {
  return target.tls
    ? tls.connect({ host: target.host, port: target.port, servername: target.host })
    : net.connect({ host: target.host, port: target.port });
}

function publishFlv(target, flv, { timeoutMs = 8000 } = {}) {
  const secrets = [target.streamName, target.tcUrl];
  const socket = connectSocket(target);
  socket.setNoDelay(true);
  socket.on('error', () => {});
  let chunkOut = 128;
  const reader = createReader();
      let streamId = 0;
      let results = 0;
      let phase = 'handshake';
  let hs = Buffer.alloc(0);
  const fail = (err, reject) => {
    err.message = redact(err.message, secrets);
    reject(err);
    try { socket.destroy(); } catch { /* ignore */ }
  };
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(Object.assign(new Error('RTMP copy did not connect'), { code: 'RTMP_TIMEOUT' }), reject), timeoutMs);
    socket.once('error', (e) => fail(e, reject));
    const onData = (chunk) => {
      if (phase === 'handshake') {
        hs = Buffer.concat([hs, chunk]);
        if (hs.length < 1 + 1536 + 1536) return;
        socket.write(hs.subarray(1, 1 + 1536));
        phase = 'command';
        const setChunk = Buffer.alloc(4);
        setChunk.writeUInt32BE(4096, 0);
        writeMessage(socket, 2, 1, 0, 0, setChunk, chunkOut);
        chunkOut = 4096;
        const connect = Buffer.concat([
          amfString('connect'), amfNumber(1),
          amfObject([
            ['app', amfString(target.app)],
            ['tcUrl', amfString(target.tcUrl)],
            ['fpad', amfBoolean(false)],
            ['objectEncoding', amfNumber(0)],
          ]),
        ]);
        writeMessage(socket, 3, 20, 0, 0, connect, chunkOut);
        writeMessage(socket, 3, 20, 0, 0, Buffer.concat([amfString('createStream'), amfNumber(2), AMF_NULL]), chunkOut);
        chunk = hs.subarray(1 + 1536 + 1536);
        hs = Buffer.alloc(0);
        if (!chunk.length) return;
      }
      for (const msg of reader.push(chunk)) {
        if (msg.type !== 20) continue;
        const text = msg.payload.toString('latin1');
        if (!streamId && text.includes('_result')) {
          results += 1;
          let last = 0;
          for (let i = 0; i < msg.payload.length - 8; i++) {
            if (msg.payload[i] !== 0) continue;
            const n = msg.payload.readDoubleBE(i + 1);
            if (n > 0 && n < 100000 && Number.isInteger(n)) last = n;
          }
          if (results >= 2 && last > 0) {
            streamId = last;
            writeMessage(socket, 8, 20, streamId, 0, Buffer.concat([
              amfString('publish'), amfNumber(0), AMF_NULL, amfString(target.streamName), amfString('live'),
            ]), chunkOut);
          }
        }
        if (text.includes('NetStream.Publish.Start') || text.includes('Publish.Start')) {
          clearTimeout(timer);
          phase = 'live';
          resolve({ streamId, chunkOut });
        }
      }
    };
    socket.on('data', onData);
    const hello = Buffer.alloc(1537);
    hello[0] = 3;
    crypto.randomBytes(1528).copy(hello, 9);
    socket.write(hello);
  });

  const done = ready.then(({ streamId, chunkOut: size }) => new Promise((resolve, reject) => {
    const flvReader = createFlvReader((tag) => {
      writeMessage(socket, 6, tag.type, streamId, tag.timestamp, tag.data, size);
    });
    flv.on('data', (b) => flvReader.push(b));
    const finish = () => { try { socket.end(); } catch { /* ignore */ } resolve(); };
    flv.on('end', finish);
    flv.on('close', finish);
    flv.on('error', (e) => reject(Object.assign(new Error(redact(e.message, secrets)), { code: 'REMUX' })));
    socket.on('error', (e) => reject(Object.assign(new Error(redact(e.message, secrets)), { code: 'RTMP' })));
  }));

  return { ready, done, stop() { try { socket.destroy(); } catch { /* ignore */ } return done.catch(() => ({})); } };
}

function startFromPipe(target, args, { ffmpegPath = 'ffmpeg' } = {}) {
  if (args.some((arg) => /rtmps?:\/\//i.test(arg) || arg.includes(target.streamName))) {
    throw new Error('encode arguments must not carry the stream');
  }
  const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = redact(stderr + d.toString(), [target.streamName, target.tcUrl]).slice(-2000); });
  child.on('error', () => {});
  const pub = publishFlv(target, child.stdout);
  return {
    args: args.slice(),
    stdin: child.stdin,
    ready: pub.ready,
    done: pub.done,
    stderr() { return stderr; },
    stop() {
      try { child.stdin.end(); } catch { /* ignore */ }
      const kill = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2000);
      if (kill.unref) kill.unref();
      return pub.stop();
    },
  };
}

function startPassthrough(target, opts) {
  return startFromPipe(target, REMUX_ARGS, opts);
}

function startCapped(target, kbps, opts) {
  const n = Math.max(400, Math.min(50000, Math.round(Number(kbps) || 400)));
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${n}k`, '-maxrate', `${n}k`, '-bufsize', `${n * 2}k`, '-c:a', 'copy', '-f', 'flv', 'pipe:1'];
  return startFromPipe(target, args, opts);
}

function startRescale(target, spec, opts) {
  const { rescaleArgs } = require('./rescale');
  return startFromPipe(target, rescaleArgs(spec || {}), opts);
}

function probeHandshake(target, { timeoutMs = 4000 } = {}) {
  const secrets = [target.streamName, target.tcUrl];
  const socket = connectSocket(target);
  socket.setNoDelay(true);
  return new Promise((resolve) => {
    let hs = Buffer.alloc(0);
    let done = false;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* already closed */ }
      resolve({ ok, handshake: true, published: false, detail: redact(detail || '', secrets) });
    };
    const timer = setTimeout(() => finish(false, 'Handshake timed out.'), timeoutMs);
    socket.once('error', (err) => finish(false, err.message));
    socket.on('data', (chunk) => {
      hs = Buffer.concat([hs, chunk]);
      if (hs.length < 1 + 1536 + 1536) return;
      try { socket.write(hs.subarray(1, 1 + 1536)); } catch { /* the ingest closed */ }
      finish(true, 'Handshake completed.');
    });
    const hello = Buffer.alloc(1537);
    hello[0] = 3;
    crypto.randomBytes(1528).copy(hello, 9);
    socket.write(hello);
  });
}

module.exports = { parseRtmpTarget, REMUX_ARGS, startPassthrough, startCapped, startRescale, probeHandshake };
