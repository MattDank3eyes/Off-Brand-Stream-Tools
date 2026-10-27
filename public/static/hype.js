'use strict';
// /recap: copy buttons (timestamps, all moments, recap post). Nothing is posted anywhere.
(() => {
  const copy = async (text, btn) => {
    try { await navigator.clipboard.writeText(text); } catch { const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); try { document.execCommand('copy'); } catch {} t.remove(); }
    const old = btn.textContent; btn.textContent = 'Copied'; btn.classList.add('copied'); setTimeout(() => { btn.textContent = old; btn.classList.remove('copied'); }, 1400);
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copy],[data-copy-from]'); if (!b) return;
    const text = b.dataset.copy != null ? b.dataset.copy : (document.getElementById(b.dataset.copyFrom) || {}).value || '';
    copy(text, b);
  });
})();
