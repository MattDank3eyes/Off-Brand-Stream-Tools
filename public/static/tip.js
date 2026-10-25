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
