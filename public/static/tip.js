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
  const form = document.getElementById('tip-form');
  if (form) form.addEventListener('submit', () => { setTimeout(() => form.querySelectorAll('button[type=submit]').forEach((b) => { b.disabled = true; }), 0); });
})();
