'use strict';
// Overlay client for /overlay/<token> (OBS browser source). Kept in a file for a strict CSP (no inline script).
(function () {
  'use strict';
  // Settings come from the server (per-user, pushed as {type:"config"} on connect and on every save).
  // URL query params, when present, override them for this browser source only.
  const q = new URLSearchParams(location.search);
  const TOKEN = (location.pathname.match(/^\/overlay\/([A-Za-z0-9_-]+)$/) || [])[1] || '';
  const server = { tts: true, maxLen: 200, voice: '', hold: 6000 };
  const qp = (k) => (q.has(k) ? q.get(k) : null);
  const ttsOn = () => (qp('tts') !== null ? qp('tts') !== 'off' : server.tts);
  const maxLen = () => Math.max(10, Number(qp('maxlen')) || server.maxLen || 200);
  const hold = () => Number(qp('hold')) || server.hold || 6000;
  const voicePref = () => (qp('voice') !== null ? qp('voice') : server.voice || '').toLowerCase();
  const FILTER_ON = q.get('filter') !== 'off';
  const RATE = Number(q.get('rate')) || 1;
  const PITCH = Number(q.get('pitch')) || 1;
  const VOLUME = q.get('volume') !== null ? Number(q.get('volume')) : 1;
  const debugEl = document.getElementById('debug');
  if (q.get('debug')) debugEl.style.display = 'block';
  const dbg = (t) => { debugEl.textContent = t; };

  // ---- basic profanity / length filter (PLACEHOLDER list: extend or replace) ----
  // Whole-word, case-insensitive; also catches simple leetspeak substitutions.
  const BAD_WORDS = ['fuck', 'shit', 'bitch', 'asshole', 'cunt', 'dick', 'bastard', 'damn'];
  const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };
  function cleanText(text) {
    let t = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    t = t.replace(/https?:\/\/\S+|www\.\S+/gi, 'link');         // don't read URLs aloud
    const MAXLEN = maxLen();
    if (t.length > MAXLEN) t = t.slice(0, MAXLEN - 1).trimEnd() + '\u2026';
    if (FILTER_ON) {
      t = t.replace(/[\p{L}\p{N}@$]+/gu, (w) => {
        const norm = w.toLowerCase().replace(/[013457@$]/g, (c) => LEET[c] || c);
        return BAD_WORDS.some((b) => norm === b || norm === b + 's') ? '*'.repeat(w.length) : w;
      });
    }
    return t;
  }
  // For speech, replace asterisk runs with "beep" so the TTS doesn't say "asterisk".
  const speakable = (t) => t.replace(/\*+/g, 'beep');

  function fmtAmount(a, cur) {
    try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(a); }
    catch { return a + ' ' + cur; }
  }

  // ---- speech ----
  const synth = window.speechSynthesis;
  const speechAvailable = !!synth && typeof SpeechSynthesisUtterance !== 'undefined';
  const canSpeak = () => ttsOn() && speechAvailable;
  let voices = [];
  function loadVoices() { voices = synth ? synth.getVoices() : []; }
  if (synth) { loadVoices(); synth.onvoiceschanged = loadVoices; }

  // Resolves when speech ends or fails; always resolves within a safety timeout.
  function speak(text) {
    return new Promise((resolve) => {
      if (!canSpeak() || !text) return resolve(false);
      let done = false;
      const finish = (ok) => { if (!done) { done = true; clearTimeout(timer); resolve(ok); } };
      // OBS's embedded browser may never fire onend/onerror: don't hang the queue.
      const timer = setTimeout(() => { try { synth.cancel(); } catch {} finish(false); }, 5000 + text.length * 120);
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.rate = RATE; u.pitch = PITCH; u.volume = VOLUME;
        const VOICE = voicePref();
        if (VOICE) { const v = voices.find((x) => x.name.toLowerCase().includes(VOICE)); if (v) u.voice = v; }
        u.onend = () => finish(true);
        u.onerror = () => finish(false);
        synth.speak(u);
      } catch { finish(false); }
    });
  }
  // TODO(server-audio fallback): if speechSynthesis is unavailable in the OBS build,
  // have the server synthesise an MP3 (cloud TTS) and send {audio_url}; play it here with
  // new Audio(url).play() and resolve on 'ended'. See README "TTS options".

  // ---- sequential alert queue ----
  const stage = document.getElementById('stage');
  const queue = [];
  let busy = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function buildChatCard(ev, msg) {   // viewer chat read aloud (Rumble !tts etc.): smaller, no amount
    const card = document.createElement('div'); card.className = 'card';
    const head = document.createElement('div'); head.className = 'head';
    const who = document.createElement('span'); who.className = 'donor';
    who.textContent = cleanText(ev.user).slice(0, 40) || 'Viewer';
    head.append(who, document.createTextNode(' says'));
    const sub = document.createElement('div'); sub.className = 'sub';
    sub.textContent = `${ev.platform} \u00b7 chat`;
    card.append(head, sub);
    if (msg) { const m = document.createElement('div'); m.className = 'msg'; m.textContent = msg; card.append(m); }
    return card;
  }

  function buildCard(ev, msg) {
    const card = document.createElement('div'); card.className = 'card';
    const head = document.createElement('div'); head.className = 'head';
    const donor = document.createElement('span'); donor.className = 'donor';
    donor.textContent = cleanText(ev.donor).slice(0, 40) || 'Anonymous';
    const mid = document.createTextNode(' tipped ');
    const amt = document.createElement('span'); amt.className = 'amount';
    amt.textContent = fmtAmount(ev.amount, ev.currency);
    head.append(donor, mid, amt);
    const sub = document.createElement('div'); sub.className = 'sub';
    sub.textContent = `${ev.platform} \u00b7 ${ev.source}`;           // textContent => no HTML injection
    card.append(head, sub);
    if (msg) { const m = document.createElement('div'); m.className = 'msg'; m.textContent = msg; card.append(m); }
    return card;
  }

  async function run() {
    if (busy) return; busy = true;
    while (queue.length) {
      const ev = queue.shift();
      const isChat = ev.type === 'chat';
      const msg = cleanText(ev.message);
      const card = isChat ? buildChatCard(ev, msg) : buildCard(ev, msg);
      stage.replaceChildren(card);
      await sleep(30); card.classList.add('in');
      await sleep(700);
      const t0 = Date.now();
      const spoken = await speak(speakable(isChat
        ? `${cleanText(ev.user)} says: ${msg}`
        : `${cleanText(ev.donor)} tipped ${fmtAmount(ev.amount, ev.currency)}. ${msg}`));
      // keep the card up at least HOLD ms total even if speech was skipped/instant
      const left = hold() - (Date.now() - t0);
      if (!spoken || left > 0) await sleep(Math.max(left, spoken ? 500 : 0));
      card.classList.remove('in'); card.classList.add('out');
      await sleep(500);
      stage.replaceChildren();
      await sleep(300);
    }
    busy = false;
  }

  // ---- websocket: auto-reconnect with backoff + heartbeat watchdog ----
  // The server sends {type:"hb"} every 20 s; if nothing arrives for 50 s the connection is presumed dead
  // (sleeping laptop, proxy idle timeout...) and is replaced.
  let attempt = 0, lastMsg = 0, sock = null;
  function connect() {
    if (!TOKEN) { dbg('no overlay token in URL'); return; }
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/' + TOKEN);
    sock = ws;
    ws.onopen = () => { attempt = 0; lastMsg = Date.now(); dbg(`ws open | tts:${canSpeak() ? 'on' : 'off/unavailable'} | voices:${voices.length}`); };
    ws.onmessage = (m) => {
      lastMsg = Date.now();
      let d; try { d = JSON.parse(m.data); } catch { return; }
      if (d.type === 'hb') { try { ws.send('ping'); } catch {} return; }
      if (d.type === 'config' && d.settings) { Object.assign(server, d.settings); return; }
      if (d.type === 'tip') {
        // tips jump ahead of any queued chat-TTS items
        const i = queue.findIndex((x) => x.type === 'chat');
        if (i < 0) queue.push(d); else queue.splice(i, 0, d);
        run();
      } else if (d.type === 'chat') {
        if (queue.filter((x) => x.type === 'chat').length < 5) { queue.push(d); run(); } // drop chat if backed up
      }
    };
    ws.onclose = (e) => {
      if (sock !== ws) return;
      sock = null;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)) + Math.floor(Math.random() * 500);
      dbg(`ws closed (${e.code}${e.code === 4001 ? ': overlay URL was regenerated, use the new one' : ''}), retrying in ${Math.round(delay / 1000)}s`);
      setTimeout(connect, delay);
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }
  setInterval(() => {
    if (sock && sock.readyState === 1 && Date.now() - lastMsg > 50000) { dbg('heartbeat lost, reconnecting'); try { sock.close(); } catch {} }
  }, 5000);
  connect();
})();
