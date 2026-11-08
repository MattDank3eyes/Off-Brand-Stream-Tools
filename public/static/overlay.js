'use strict';
// Overlay client for /overlay/<token> (OBS browser source). Kept in a file for a strict CSP (no inline script).
(function () {
  'use strict';
  // Settings come from the server (per-user, pushed as {type:"config"} on connect and on every save).
  // URL query params, when present, override them for this browser source only.
  const q = new URLSearchParams(location.search);
  const TOKEN = (location.pathname.match(/^\/(?:overlay|studio)\/([A-Za-z0-9_-]+)$/) || [])[1] || '';   // /studio = all-in-one overlay
  const server = { tts: true, maxLen: 200, voice: '', hold: 6000 };
  let rules = [];          // custom alert rules (Settings -> Alerts), pushed with every config message
  let style = null;        // alert style (theme / animation / sound / tiers), Alerts tab > Alert style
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
  const PREVIEW = q.get('preview') === '1';   // dashboard preview frame never asks the server for speech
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

  // Server audio fallback: OBS builds without speechSynthesis voices get audio from POST /overlay-tts/<token>.
  const noVoices = () => !speechAvailable || (voices.length === 0 && Date.now() - startedAt > 3000);
  const startedAt = Date.now();
  async function serverSpeak(text) {
    try {
      const r = await fetch('/overlay-tts/' + TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      if (!r.ok) { dbg('server tts ' + r.status); return false; }
      const { url } = await r.json(); if (!/^\/chat-audio\//.test(url || '')) return false;
      return await new Promise((resolve) => {
        const a = trackAudio(new Audio(url)); a.volume = Math.max(0, Math.min(1, VOLUME));
        const t = setTimeout(() => { try { a.pause(); } catch {} resolve(false); }, 8000 + text.length * 150);
        a.onended = () => { clearTimeout(t); resolve(true); }; a.onerror = () => { clearTimeout(t); resolve(false); };
        a.play().catch(() => { clearTimeout(t); resolve(false); });
      });
    } catch { return false; }
  }
  // Resolves when speech ends or fails; always resolves within a safety timeout.
  function speak(text, voiceOverride) {
    if (ttsOn() && text && TOKEN && !PREVIEW && noVoices()) return serverSpeak(text);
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

  function buildCard(ev, msg) {
    const card = document.createElement('div'); card.className = 'card';
    const head = document.createElement('div'); head.className = 'head';
    const donor = document.createElement('span'); donor.className = 'donor';
    donor.textContent = cleanText(ev.donor).slice(0, 40) || 'Anonymous';
    const h = Core.headline(ev, fmtAmount);        // "tipped $5" / "followed" / "sent 500 KICKs" ...
    const mid = document.createTextNode(' ' + h.verb + (h.amount ? ' ' : ''));
    const amt = document.createElement('span'); amt.className = 'amount';
    amt.textContent = h.amount;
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
  async function attachMedia(card, ev, rule, look) {
    // donor's GIF (tip page) wins over the rule's own image/video/GIF, then the alert style's visual
    let node = null;
    if (ev.gif_id) node = await withTimeout(gifNode(ev.gif_id), 2500);
    if (!node && rule && rule.image_url) node = rule.image_type === 'video' ? videoNode(rule.image_url, rule.video_sound) : imageNode(rule.image_url);
    if (!node && rule && rule.giphy_id) node = await withTimeout(gifNode(rule.giphy_id), 2500);
    const v = !rule && look && look.visual;
    if (!node && v && v.url && /^\/(media\/|static\/am-[a-z]+\.svg$)/.test(v.url)) node = v.type === 'video' ? videoNode(v.url, false) : imageNode(v.url);
    if (node) card.prepend(node);
  }
  // media share (approved by the streamer): YouTube (privacy-enhanced embed) or a Twitch clip
  function shareNode(m) {
    if (!m || !/^[A-Za-z0-9_-]{5,100}$/.test(m.id || '')) return null;
    const wrap = document.createElement('div'); wrap.className = 'media share';
    const f = document.createElement('iframe');
    f.allow = 'autoplay; encrypted-media'; f.setAttribute('frameborder', '0');
    const start = Math.max(0, Math.floor(Number(m.start) || 0)), secs = Math.max(5, Math.min(300, Number(m.seconds) || 60));
    if (m.kind === 'youtube') { f.src = `https://www.youtube-nocookie.com/embed/${m.id}?autoplay=1&controls=0&modestbranding=1&rel=0&enablejsapi=1&origin=${encodeURIComponent(location.origin)}&start=${start}&end=${start + secs}`; f.dataset.yt = '1'; f.addEventListener('load', () => ytCmd('setVolume', [mediaVol])); }
    else if (m.kind === 'twitch_clip') f.src = `https://clips.twitch.tv/embed?clip=${encodeURIComponent(m.id)}&parent=${encodeURIComponent(location.hostname)}&autoplay=true&muted=false`;
    else return null;
    wrap.append(f); return wrap;
  }
  // live media controls from the dashboard (pause / resume / volume); YouTube via its iframe postMessage API
  let mediaPaused = false, mediaVol = 100;
  function ytCmd(func, args = []) {
    document.querySelectorAll('iframe[data-yt]').forEach((f) => { try { f.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), 'https://www.youtube-nocookie.com'); } catch {} });
  }
  function mediaCtl(m) {
    if (m.action === 'pause') { mediaPaused = true; ytCmd('pauseVideo'); }
    else if (m.action === 'resume') { mediaPaused = false; ytCmd('playVideo'); }
    else if (m.action === 'volume') { mediaVol = Math.max(0, Math.min(100, Number(m.value) || 0)); ytCmd('setVolume', [mediaVol]); }
  }
  // like wait(), but time spent paused does not count (the video stays up while paused)
  async function waitPlaying(ms) { let left = ms; while (left > 0 && skipGen === curGen) { const step = Math.min(250, left); await wait(step); if (!mediaPaused) left -= step; } }
  // server-synthesized AI voice (paid TTS tips)
  function playAudio(url) {
    return new Promise((resolve) => {
      if (!/^\/chat-audio\//.test(url || '')) return resolve(false);
      let done = false; const fin = (ok) => { if (!done) { done = true; resolve(ok); } };
      try { const a = trackAudio(new Audio(url)); a.volume = Math.max(0, Math.min(1, VOLUME)); a.onended = () => fin(true); a.onerror = () => fin(false); a.play().catch(() => fin(false)); setTimeout(() => fin(true), 60000); } catch { fin(false); }
    });
  }
  function playSound(url) {
    if (!url) return;
    try { const a = trackAudio(new Audio(url)); a.volume = Math.max(0, Math.min(1, VOLUME)); a.play().catch(() => {}); } catch {}
  }

  function donType(ev) { const t = ev.event_type || 'tip'; if (t === 'rant' || t === 'kicks') return t; if (t !== 'tip') return null; if (ev.bits) return 'bits'; if (ev.platform === 'youtube') return 'superchat'; return 'tip'; }
  // alert style: highest amount tier that fits (money events only), else the base style
  function styleFor(ev) {
    if (!style) return null;
    const money = (ev.event_type || 'tip') === 'tip' || ev.event_type === 'rant';
    let tier = null;
    if (money) for (const t of style.tiers || []) if (Number(ev.amount) >= t.min) tier = t;
    const b = { theme: style.theme, animation: style.animation, sound: style.sound, visual: style.visual, size: 'normal', duration_ms: Number(qp('hold')) || style.duration_ms };
    // per donation type (tip / rant / superchat / kicks / bits) visual + sound
    const t = style.types && style.types[donType(ev)];
    if (t && t.visual) b.visual = t.visual; if (t && t.sound) b.sound = t.sound;
    return tier ? { theme: tier.theme, animation: tier.animation, sound: tier.sound && tier.sound !== 'none' ? tier.sound : b.sound, visual: tier.visual || b.visual, size: tier.size, duration_ms: tier.duration_ms || b.duration_ms } : b;
  }
  function playStyleSound(s) {
    const vol = (style && style.volume != null ? style.volume / 100 : 1) * Math.max(0, Math.min(1, VOLUME));
    if (!s || s === 'none') return;
    if (/^\/media\//.test(s)) { try { const a = trackAudio(new Audio(s)); a.volume = vol; a.play().catch(() => {}); } catch {} return; }
    if (window.AlertSounds) window.AlertSounds.play(s, vol);
  }

  // ---- skip current alert (dashboard / dock "Skip current") ----
  // new Audio() is not in the document, so a querySelector sweep never reaches it. Track those so skip / the next alert can stop them.
  const looseAudio = new Set();
  function trackAudio(a) { looseAudio.add(a); const done = () => looseAudio.delete(a); a.addEventListener('ended', done); a.addEventListener('error', done); return a; }
  function pauseMedia(root) {
    if (root && root.querySelectorAll) root.querySelectorAll('video, audio').forEach((m) => { try { m.pause(); } catch { /* ignore */ } });
  }
  function silence(root) {
    pauseMedia(root);
    if (root && root.querySelectorAll) root.querySelectorAll('video, audio').forEach((m) => { try { m.removeAttribute('src'); if (m.load) m.load(); } catch { /* ignore */ } });
    for (const a of looseAudio) { try { a.pause(); a.src = ''; } catch { /* ignore */ } }
    looseAudio.clear();
  }
  let skipGen = 0, curGen = 0; const skipWaiters = new Set();
  const wait = (ms) => (skipGen !== curGen ? Promise.resolve() : new Promise((r) => { const t = setTimeout(() => { skipWaiters.delete(f); r(); }, ms); const f = () => { clearTimeout(t); r(); }; skipWaiters.add(f); }));
  const skipped = () => new Promise((r) => { if (skipGen !== curGen) return r(false); skipWaiters.add(() => r(false)); });
  function skipNow() {
    if (!busy) return;
    skipGen++; try { synth && synth.cancel(); } catch {}
    silence(document);
    for (const f of [...skipWaiters]) f(); skipWaiters.clear();
  }
  async function run() {
    if (busy) return; busy = true;
    while (queue.length) {
      const ev = queue.shift(); curGen = skipGen;
      const msg = cleanText(ev.message);
      const rule = ev.rule_id ? rules.find((r) => r.id === ev.rule_id) || null : Core.pickRule(rules, ev);
      const card = rule ? buildRuleCard(ev, msg, rule) : buildCard(ev, msg);
      const look = rule ? null : styleFor(ev);
      if (look) card.classList.add('ab', 'theme-' + look.theme, 'anim-' + look.animation, 'size-' + look.size);
      await attachMedia(card, ev, rule, look);
      const share = ev.media ? shareNode(ev.media) : null;
      const mbox = share && window.ObstStudio && window.ObstStudio.mediaBox();   // one overlay: media share in its own box
      if (share && mbox) { card.querySelectorAll('.media').forEach((n) => n.remove()); mbox.replaceChildren(share); mbox.hidden = false; }
      else if (share) { card.querySelectorAll('.media').forEach((n) => n.remove()); card.prepend(share); card.classList.add('has-share'); }
      if (ev.verified) { const d = card.querySelector('.donor') || card.querySelector('.head'); if (d) { const b = document.createElement('span'); b.className = 'vbadge'; b.textContent = '\u2713'; b.title = 'verified'; d.append(' ', b); } }
      stage.replaceChildren(card);
      await sleep(30); card.classList.add('in');
      if (rule) playSound(rule.sound_url); else if (look) playStyleSound(look.sound);
      await wait(700);
      const t0 = Date.now();
      const text = rule ? `${Core.renderTemplate(rule.template, { ...ev, donor: cleanText(ev.donor), message: '' }, fmtAmount)}. ${String(rule.template).includes('{message}') ? '' : msg}`
          : (() => { const h = Core.headline(ev, fmtAmount); return `${cleanText(ev.donor)} ${h.verb}${h.amount ? ' ' + h.amount : ''}. ${msg}`; })();
      let spoken;
      if (ev.audio_url) { await speak(speakable(text.replace(/\.\s+[\s\S]*$/, '.')), rule && rule.voice); spoken = await Promise.race([playAudio(ev.audio_url), skipped()]); if (!spoken && skipGen === curGen) spoken = await speak(speakable(msg)); }
      else spoken = rule && !rule.tts ? false : await Promise.race([speak(speakable(text), rule && rule.voice), skipped()]);
      if (share) { mediaPaused = false; await waitPlaying(Math.max(0, Math.max(5, Math.min(300, Number(ev.media.seconds) || 60)) * 1000 - (Date.now() - t0))); }
      // keep the card up at least HOLD ms total even if speech was skipped/instant
      const left = (rule ? rule.duration_ms : look ? look.duration_ms : hold()) - (Date.now() - t0);
      if (!spoken || left > 0) await wait(Math.max(left, spoken ? 500 : 0));
      if (mbox) { pauseMedia(mbox); mbox.replaceChildren(); }
      pauseMedia(card);   // stop a looping GIF/video; the last frame stays through the fade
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
      if (d.type === 'config' && d.settings) { Object.assign(server, d.settings); rules = Array.isArray(d.rules) ? d.rules : []; giphy = d.giphy || null; style = d.style || null; try { window.dispatchEvent(new CustomEvent('obst-config', { detail: d })); } catch {} return; }
      if (d.type === 'skip') { skipNow(); return; }
      if (d.type === 'media_ctl') { mediaCtl(d); return; }
      if (d.type === 'tip') { queue.push(d); run(); }   // chat TTS is played by /chat/<token> (public/static/chat-overlay.js)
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
