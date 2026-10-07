'use strict';
// Overlay client for /overlay/<token> (OBS browser source). Kept in a file for a strict CSP (no inline script).
(function () {
  'use strict';
  // Settings come from the server (per-user, pushed as {type:"config"} on connect and on every save).
  // URL query params, when present, override them for this browser source only.
  const q = new URLSearchParams(location.search);
  const TOKEN = (location.pathname.match(/^\/overlay\/([A-Za-z0-9_-]+)$/) || [])[1] || '';
  const server = { tts: true, maxLen: 200, voice: '', hold: 6000 };
  let rules = [];          // custom alert rules (Settings -> Alerts), pushed with every config message
  let giphy = null;        // { key, rating }: the streamer's public GIPHY browser key
  const Core = window.AlertCore;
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
  function speak(text, voiceOverride) {
    return new Promise((resolve) => {
      if (!canSpeak() || !text) return resolve(false);
      let done = false;
      const finish = (ok) => { if (!done) { done = true; clearTimeout(timer); resolve(ok); } };
      // OBS's embedded browser may never fire onend/onerror: don't hang the queue.
      const timer = setTimeout(() => { try { synth.cancel(); } catch {} finish(false); }, 5000 + text.length * 120);
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.rate = RATE; u.pitch = PITCH; u.volume = VOLUME;
        const VOICE = (voiceOverride || voicePref()).toLowerCase();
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

  // ---- custom alert rules + media ----
  const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => null)]);
  // GIPHY: look the id up from the browser at play time and use the URL exactly as returned.
  // GIFs -> MP4 in a muted looping <video>; stickers -> WEBP (keeps transparency).
  async function gifNode(id) {
    if (!giphy || !giphy.key || !id) return null;
    const sticker = id.startsWith('s:');
    try {
      const u = new URL('https://api.giphy.com/v1/gifs/' + encodeURIComponent(id.replace(/^s:/, '')));
      u.searchParams.set('api_key', giphy.key);
      if (giphy.rating) u.searchParams.set('rating', giphy.rating);
      const r = await fetch(u.toString(), { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) return null;
      const d = (await r.json()).data;
      if (!d || !d.images) return null;
      const o = d.images.original || {};
      const wrap = document.createElement('div'); wrap.className = 'media';
      let m;
      if (!sticker && d.type !== 'sticker' && o.mp4) {
        m = document.createElement('video'); m.muted = true; m.loop = true; m.autoplay = true; m.playsInline = true; m.src = o.mp4;
        m.play && m.play().catch(() => {});
      } else if (o.webp || o.url) { m = document.createElement('img'); m.src = o.webp || o.url; m.alt = ''; }
      if (!m) return null;
      const by = d.user && (d.user.display_name || d.user.username) || d.username;
      const attr = document.createElement('div'); attr.className = 'attr'; attr.textContent = 'via GIPHY' + (by ? ' · ' + by : '');
      wrap.append(m, attr);
      return wrap;
    } catch { return null; }
  }
  function imageNode(url) {
    const wrap = document.createElement('div'); wrap.className = 'media';
    const img = document.createElement('img'); img.src = url; img.alt = ''; wrap.append(img); return wrap;
  }
  // uploaded alert video: muted + looping, or (rule.video_sound) with sound, played once. If the browser refuses
  // unmuted autoplay (normal Chrome without a user gesture; OBS allows it) it falls back to muted.
  function videoNode(url, withSound) {
    const wrap = document.createElement('div'); wrap.className = 'media';
    const v = document.createElement('video');
    v.src = url; v.playsInline = true; v.autoplay = true; v.preload = 'auto';
    v.muted = !withSound; v.loop = !withSound; v.volume = Math.max(0, Math.min(1, VOLUME));
    v.addEventListener('canplay', () => { v.play().catch(() => { if (!v.muted) { v.muted = true; v.play().catch(() => {}); } }); }, { once: true });
    wrap.append(v); return wrap;
  }
  function buildRuleCard(ev, msg, rule) {
    const card = document.createElement('div'); card.className = 'card rule';
    // CSSOM from script is allowed by the CSP (only inline style attributes are blocked)
    card.style.color = rule.text_color; card.style.borderColor = rule.accent_color;
    card.style.background = rule.bg_color + 'e6';
    card.style.fontFamily = Core.FONTS[rule.font] || Core.FONTS.system;
    const head = document.createElement('div'); head.className = 'head';
    head.textContent = Core.renderTemplate(rule.template, { ...ev, donor: cleanText(ev.donor).slice(0, 40) || 'Anonymous', message: msg }, fmtAmount);
    const sub = document.createElement('div'); sub.className = 'sub'; sub.style.color = rule.accent_color;
    sub.textContent = `${ev.platform} \u00b7 ${ev.source}`;
    card.append(head, sub);
    if (msg && !String(rule.template).includes('{message}')) { const m = document.createElement('div'); m.className = 'msg'; m.textContent = msg; card.append(m); }
    return card;
  }
  async function attachMedia(card, ev, rule) {
    // donor's GIF (tip page) wins over the rule's own image/video/GIF
    let node = null;
    if (ev.gif_id) node = await withTimeout(gifNode(ev.gif_id), 2500);
    if (!node && rule && rule.image_url) node = rule.image_type === 'video' ? videoNode(rule.image_url, rule.video_sound) : imageNode(rule.image_url);
    if (!node && rule && rule.giphy_id) node = await withTimeout(gifNode(rule.giphy_id), 2500);
    if (node) card.prepend(node);
  }
  function playSound(url) {
    if (!url) return;
    try { const a = new Audio(url); a.volume = Math.max(0, Math.min(1, VOLUME)); a.play().catch(() => {}); } catch {}
  }

  async function run() {
    if (busy) return; busy = true;
    while (queue.length) {
      const ev = queue.shift();
      const isChat = ev.type === 'chat';
      const msg = cleanText(ev.message);
      const rule = isChat ? null : ev.rule_id ? rules.find((r) => r.id === ev.rule_id) || null : Core.pickRule(rules, ev);
      const card = isChat ? buildChatCard(ev, msg) : rule ? buildRuleCard(ev, msg, rule) : buildCard(ev, msg);
      if (!isChat) await attachMedia(card, ev, rule);
      stage.replaceChildren(card);
      await sleep(30); card.classList.add('in');
      if (rule) playSound(rule.sound_url);
      await sleep(700);
      const t0 = Date.now();
      const text = isChat ? `${cleanText(ev.user)} says: ${msg}`
        : rule ? `${Core.renderTemplate(rule.template, { ...ev, donor: cleanText(ev.donor), message: '' }, fmtAmount)}. ${String(rule.template).includes('{message}') ? '' : msg}`
          : `${cleanText(ev.donor)} tipped ${fmtAmount(ev.amount, ev.currency)}. ${msg}`;
      const spoken = rule && !rule.tts ? false : await speak(speakable(text), rule && rule.voice);
      // keep the card up at least HOLD ms total even if speech was skipped/instant
      const left = (rule ? rule.duration_ms : hold()) - (Date.now() - t0);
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
      if (d.type === 'config' && d.settings) { Object.assign(server, d.settings); rules = Array.isArray(d.rules) ? d.rules : []; giphy = d.giphy || null; return; }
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
