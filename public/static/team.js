'use strict';
// Team page: blank username = invite link (show expiry / max uses, relabel the button).
(function () {
  const u = document.querySelector('[data-inv-user]'); if (!u) return;
  const btn = document.querySelector('[data-inv-submit]'); const opts = document.querySelectorAll('.inv-link-opt');
  const sync = () => { const link = !u.value.trim(); btn.textContent = link ? 'Create invite link' : 'Send invite'; opts.forEach((o) => { o.hidden = !link; }); };
  u.addEventListener('input', sync); sync();
})();
