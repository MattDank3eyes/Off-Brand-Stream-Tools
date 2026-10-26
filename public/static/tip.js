'use strict';
// Public tip page: amount presets + message counter. Everything else works without JS (plain form POST).
(function () {
  const amount = document.getElementById('amount');
  document.querySelectorAll('.preset').forEach((b) => b.addEventListener('click', () => {
    if (amount) { amount.value = b.dataset.amount; amount.focus(); }
    document.querySelectorAll('.preset').forEach((x) => x.classList.toggle('on', x === b));
  }));
  const msg = document.getElementById('message'), count = document.getElementById('msg-count');
  if (msg && count) { const upd = () => { count.textContent = msg.value.length; }; msg.addEventListener('input', upd); upd(); }
  // live on-stream preview
  const pvN = document.getElementById('pv-name'), pvA = document.getElementById('pv-amt'), pvM = document.getElementById('pv-msg');
  const donor = document.querySelector('#tip-form input[name=donor]');
  if (pvN && pvA) {
    const cur = pvA.textContent.split(' ').pop();
    const upd = () => {
      pvN.textContent = (donor && donor.value.trim()) || 'Anonymous';
      pvA.textContent = ((amount && amount.value.trim()) || '0') + ' ' + cur;
      pvM.textContent = (msg && msg.value.trim()) || 'Your message shows here';
    };
    [amount, donor, msg].forEach((el) => el && el.addEventListener('input', upd));
    document.querySelectorAll('.preset').forEach((b) => b.addEventListener('click', upd));
    upd();
  }
  // tip type cards + panels, voice picker, Listen samples
  const panels = () => document.querySelectorAll('.tt-panel');
  const syncType = () => {
    const sel = document.querySelector('input[name=tip_type]:checked'); const t = sel ? sel.value : 'alert';
    document.querySelectorAll('.ttype').forEach((l) => l.classList.toggle('on', l.querySelector('input').checked));
    panels().forEach((p) => p.classList.toggle('show', p.dataset.for === t));
  };
  document.querySelectorAll('input[name=tip_type]').forEach((r) => r.addEventListener('change', syncType)); syncType();
  document.querySelectorAll('input[name=voice]').forEach((r) => r.addEventListener('change', () => document.querySelectorAll('.voice').forEach((l) => l.classList.toggle('on', l.querySelector('input').checked))));
  let audio = null, playingBtn = null;
  document.querySelectorAll('.listen').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (audio) { audio.pause(); if (playingBtn) playingBtn.classList.remove('playing'); }
    if (playingBtn === b) { playingBtn = null; return; }
    audio = new Audio(b.dataset.sample); playingBtn = b; b.classList.add('playing');
    audio.onended = audio.onerror = () => { b.classList.remove('playing'); if (playingBtn === b) playingBtn = null; };
    audio.play().catch(() => b.classList.remove('playing'));
  }));
  const form = document.getElementById('tip-form');
  if (form) form.addEventListener('submit', () => { setTimeout(() => form.querySelectorAll('button[type=submit]').forEach((b) => { b.disabled = true; }), 0); });
})();
// read-only combined live chat (polls same-origin JSON; text only, rendered with textContent)
(function () {
  const list = document.getElementById('pub-chat'); if (!list || !window.fetch) return;
  const NAMES = { rumble: 'Rumble', kick: 'Kick', twitch: 'Twitch', youtube: 'YouTube', x: 'X', antislave: 'AntiSlave' };
  const seen = new Set(); let after = 0, timer = null;
  const add = (m) => {
    if (seen.has(m.id)) return; seen.add(m.id);
    const e = list.querySelector('.pc-empty'); if (e) e.remove();
    const li = document.createElement('li'); li.className = 'pc-msg';
    const b = document.createElement('span'); b.className = 'pc-badge p-' + String(m.platform).replace(/[^a-z]/g, ''); b.textContent = NAMES[m.platform] || m.platform;
    const n = document.createElement('b'); n.className = 'pc-name'; n.textContent = m.name;
    if (/^#[0-9a-fA-F]{3,8}$/.test(m.color || '')) n.style.setProperty('color', m.color);
    const t = document.createElement('span'); t.className = 'pc-text'; t.textContent = m.text;
    li.append(b, n, t); list.append(li);
    while (list.children.length > 80) list.firstElementChild.remove();
    after = Math.max(after, m.ts);
  };
  const near = () => list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const poll = async () => {
    try {
      const r = await fetch(list.dataset.src + '?after=' + after, { credentials: 'same-origin', cache: 'no-store' });
      if (r.ok) { const d = await r.json(); const stick = near(); (d.msgs || []).forEach(add); if (stick) list.scrollTop = list.scrollHeight; }
    } catch (e) { /* offline: retry */ }
    timer = setTimeout(poll, document.hidden ? 15000 : 4000);
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearTimeout(timer); poll(); } });
  poll();
}());
// Service fee breakdown (Stripe Connect card tips): tip, fee (pct of the tip, rounded to cents), what the tipper pays
(function () {
  const box = document.getElementById('fee-box'); if (!box) return;
  const amt = document.getElementById('amount'), cover = document.getElementById('cover-fee');
  const pct = Number(box.dataset.pct) || 0, cur = box.dataset.currency || 'USD';
  const fmt = (n) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(n); } catch { return n.toFixed(2) + ' ' + cur; } };
  const $ = (id) => document.getElementById(id);
  function upd() {
    const tip = Number(String(amt && amt.value || '').replace(',', '.')) || 0;
    const fee = Math.round(tip * 100 * pct / 100) / 100;
    $('fb-tip').textContent = fmt(tip); $('fb-fee').textContent = (cover.checked ? '+ ' : '') + fmt(fee);
    $('fb-total').textContent = fmt(cover.checked ? tip + fee : tip);
    $('fb-note').textContent = cover.checked ? 'Thank you! The streamer receives the full ' + fmt(tip) + ' (before Stripe\u2019s processing fee).' : 'The fee comes out of the tip. Tick the box to cover it.';
  }
  if (amt) amt.addEventListener('input', upd);
  cover.addEventListener('change', upd);
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('.preset')) setTimeout(upd, 0); });
  upd();
})();
// tip goal bar (rendered by the shared goal-bar.js)
(function () { const h = document.getElementById('tip-goal'); if (h && window.ObstGoal) { try { window.ObstGoal.render(h, JSON.parse(h.dataset.goal)); } catch { /* keep text fallback */ } } })();
// phones: "Send a tip" collapsed by default (expanded after an error / on desktop); chat collapsible
(function () {
  const mq = window.matchMedia('(max-width: 879px)');
  function wire(card, btn, startOpen, labels) {
    if (!card || !btn) return;
    const set = (open) => { card.classList.toggle('collapsed', !open); btn.setAttribute('aria-expanded', String(open)); if (labels) btn.setAttribute('aria-label', open ? labels[0] : labels[1]); };
    btn.addEventListener('click', () => { const open = btn.getAttribute('aria-expanded') !== 'true'; set(open); if (open && card.id === 'tip') { const f = card.querySelector('input, select, textarea, a.btn'); if (f) setTimeout(() => f.focus({ preventScroll: false }), 280); } });
    const apply = () => set(mq.matches ? startOpen() : true);
    apply(); if (mq.addEventListener) mq.addEventListener('change', apply);
  }
  const tip = document.getElementById('tip');
  wire(tip, tip && tip.querySelector('.tip-toggle'), () => tip.classList.contains('force-open'));
  const chat = document.getElementById('live-chat');
  wire(chat, chat && chat.querySelector('.chat-toggle'), () => true, ['Collapse chat', 'Expand chat']);
})();

// media share: show the video's thumbnail + title (and channel rules) while typing the link
(function () {
  const inp = document.querySelector('input[name="media_url"]'), peek = document.getElementById('media-peek'); if (!inp || !peek) return;
  const user = (location.pathname.match(/^\/tip\/([^/]+)/) || [])[1] || '';
  const th = document.getElementById('mp-thumb'), ti = document.getElementById('mp-title'), au = document.getElementById('mp-author');
  let tmr = 0, seq = 0;
  inp.addEventListener('input', () => {
    clearTimeout(tmr); const url = inp.value.trim();
    if (!/^https:\/\//.test(url)) { peek.hidden = true; return; }
    tmr = setTimeout(async () => {
      const my = ++seq;
      try {
        const r = await fetch(`/api/media-info?u=${encodeURIComponent(user)}&url=${encodeURIComponent(url)}`);
        const j = await r.json(); if (my !== seq) return;
        peek.hidden = false; peek.classList.toggle('bad', !r.ok);
        if (!r.ok) { th.hidden = true; ti.textContent = j.error || 'That link cannot be shared.'; au.textContent = ''; return; }
        th.hidden = !j.thumb; if (j.thumb) th.src = j.thumb;
        ti.textContent = j.title || (j.kind === 'twitch_clip' ? 'Twitch clip' : 'YouTube video');
        au.textContent = j.author ? ' ' + j.author : '';
      } catch { peek.hidden = true; }
    }, 400);
  });
})();
