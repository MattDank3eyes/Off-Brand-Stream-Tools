'use strict';
// /chat/<token>: OBS chat overlay (transparent). Also the chat TTS player ("sink"): the server sends one
// item at a time ({type:'tts'}) and waits for {type:'tts_done'}. Server audio (audioUrl) is played with an
// <audio> element; otherwise speechSynthesis. If the browser has no voices it says so and the server can
// fall back to server-generated audio.
(function () {
  const C = window.ChatCommon;
  const root = document.getElementById('root');
  const ttsParam = document.body.dataset.chattts !== undefined ? document.body.dataset.chattts : C.qp('tts');   // '0' | '1' | 'only' (all-in-one overlay: from its layout)
  const ttsOnly = ttsParam === 'only';
  const showTs = C.qbool('timestamps', false);   // ?timestamps=1 shows the time before each line
  const platforms = C.qp('platforms') ? C.qp('platforms').split(',').map((s) => s.trim().toLowerCase()) : null;
  let S = { overlay: { maxLines: 12, fontSize: 22, fade: true, fadeAfterSec: 30, showBadges: true, showIcons: true, hideCommands: false }, tts: { voice: '', rate: 1, volume: 1 } };
  const opt = () => ({
    maxLines: C.qnum('lines', S.overlay.maxLines, 1, 100), font: C.qnum('font', S.overlay.fontSize, 8, 96),
    fade: C.qbool('fade', S.overlay.fade), fadeAfter: C.qnum('fadeAfter', S.overlay.fadeAfterSec, 1, 3600),
    badges: C.qbool('badges', S.overlay.showBadges), icons: C.qbool('icons', S.overlay.showIcons), hideCommands: C.qbool('cmds', !S.overlay.hideCommands) === false,
  });
  function applyLayout() { document.documentElement.style.setProperty('--chat-font', opt().font + 'px'); if (ttsOnly) root.hidden = true; }

  const pending = [];
  let paint = 0;
  function retire(el) {
    if (!el) return;
    clearTimeout(el._fade); clearTimeout(el._gone);
    el.remove();
  }
  function armFade(el, o) {
    if (!o.fade) return;
    el._fade = setTimeout(() => {
      el._fade = 0;
      if (!el.isConnected) return;
      el.classList.add('fade');
      el._gone = setTimeout(() => retire(el), 1200);
    }, o.fadeAfter * 1000);
  }
  function buildLine(msg, o, animate) {
    if (platforms && !platforms.includes(msg.platform)) return null;
    if (o.hideCommands && msg.kind === 'chat' && /^[!./][a-z0-9_]/i.test(msg.text || '')) return null;
    const el = C.renderMessage(msg, { badges: o.badges, icons: o.icons });
    if (showTs) { const t = document.createElement('time'); t.className = 'ts'; t.textContent = new Date(msg.ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); el.prepend(t); }
    if (animate) el.classList.add('enter');
    armFade(el, o);
    return el;
  }
  function flush() {
    paint = 0;
    if (!pending.length) return;
    const batch = pending.splice(0);
    const o = opt();
    const frag = document.createDocumentFragment();
    for (const item of batch) { const el = buildLine(item.msg, o, item.animate); if (el) frag.append(el); }
    root.append(frag);
    while (root.children.length > o.maxLines) retire(root.firstElementChild);
  }
  function add(msg, animate = true) {
    pending.push({ msg, animate });
    if (!paint) paint = requestAnimationFrame(flush);
  }

  // ---------------- TTS ----------------
  const synth = window.speechSynthesis;
  let voices = [];
  let current = null;            // { id, audio?, timer }
  let conn = null;
  const loadVoices = () => { voices = synth ? synth.getVoices() : []; };
  if (synth) { loadVoices(); synth.onvoiceschanged = () => { loadVoices(); hello(); }; }
  function hello() { if (conn) conn.send({ type: 'hello', voices: synth ? voices.length : 0, tts: ttsParam !== '0' }); }
  function finish(id, ok, reason) {
    if (!current || current.id !== id) return;
    clearTimeout(current.timer); current = null;
    conn.send({ type: 'tts_done', id, ok, reason });
    status();
  }
  function stopCurrent() {
    if (!current) return;
    clearTimeout(current.timer);
    if (current.audio) { try { current.audio.pause(); current.audio.src = ''; } catch { /* ignore */ } }
    if (synth) { try { synth.cancel(); } catch { /* ignore */ } }
    current = null; status();
  }
  function play(m) {
    stopCurrent();
    const id = m.id; current = { id };
    current.timer = setTimeout(() => { stopCurrent(); conn.send({ type: 'tts_done', id, ok: false, reason: 'timeout' }); }, 8000 + String(m.text).length * 110);
    if (m.audioUrl && /^\/chat-audio\//.test(m.audioUrl)) {
      const a = new Audio(m.audioUrl); current.audio = a;
      a.volume = Math.max(0, Math.min(1, Number(m.volume) || 1));
      a.onended = () => finish(id, true);
      a.onerror = () => finish(id, false, 'audio_error');
      a.play().catch(() => finish(id, false, 'autoplay_blocked'));
      return status();
    }
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return finish(id, false, 'no_voices');
    const go = () => {
      if (!current || current.id !== id) return;
      if (!voices.length) return finish(id, false, 'no_voices');
      try {
        const u = new SpeechSynthesisUtterance(m.text);
        const want = String(m.voice || '').toLowerCase();
        if (want) { const v = voices.find((x) => x.name.toLowerCase().includes(want)); if (v) u.voice = v; }
        u.rate = Number(m.rate) || 1; u.volume = Math.max(0, Math.min(1, Number(m.volume) || 1));
        u.onend = () => finish(id, true);
        u.onerror = (e) => finish(id, false, e && e.error === 'interrupted' ? 'interrupted' : 'speech_error');
        synth.speak(u);
      } catch { finish(id, false, 'speech_error'); }
    };
    if (voices.length) go(); else setTimeout(() => { loadVoices(); go(); }, 1500);   // Chrome loads voices async
    status();
  }
  function status(extra) { C.debug(`ws:${conn ? conn.state() : '-'} voices:${voices.length} tts:${ttsParam !== '0' ? 'on' : 'off'} playing:${current ? current.id : '-'}${extra ? ' ' + extra : ''}`); }

  conn = C.connect(`/ws/chat/${C.token()}?role=${ttsOnly ? 'tts' : 'chat'}&tts=${ttsParam === '0' ? 0 : 1}`, {
    onOpen() { hello(); status(); },
    onClose(ev) { stopCurrent(); status('closed ' + ev.code); },
    onMessage(m) {
      if (m.type === 'config' && m.settings) { S = { ...S, ...m.settings }; applyLayout(); }
      else if (m.type === 'history') {
        cancelAnimationFrame(paint); paint = 0; pending.length = 0;
        while (root.firstElementChild) retire(root.firstElementChild);
        for (const msg of m.msgs.slice(-opt().maxLines)) add(msg, false);
      }
      else if (m.type === 'msg') add(m.msg);
      else if (m.type === 'delete') {
        const id = String(m.id);
        for (let i = pending.length - 1; i >= 0; i--) if (String(pending[i].msg.id) === id) pending.splice(i, 1);
        const el = root.querySelector(`[data-id="${CSS.escape(id)}"]`); if (el) retire(el);
      }
      else if (m.type === 'tts') play(m);
      else if (m.type === 'tts_cancel') { if (current && (!m.id || current.id === m.id)) stopCurrent(); }
    },
  });
  applyLayout(); status();
})();
