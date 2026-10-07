'use strict';
// Profile page: the "Public tip page" switch saves on its own the moment it changes (no need to save the tip box form),
// and a form error is scrolled into view and focused (phones land on it instead of the top of a long page).
(function () {
  const err = document.getElementById('form-error');
  if (err) { err.scrollIntoView({ block: 'center' }); try { err.focus({ preventScroll: true }); } catch { err.focus(); } }

  const form = document.getElementById('vis-form');
  const sw = document.getElementById('tip-enabled');
  if (!form || !sw) return;
  const save = document.getElementById('vis-save'), pill = document.getElementById('tip-state'), txt = document.getElementById('tip-state-text');
  const help = document.getElementById('vis-help'), out = document.getElementById('vis-error');
  if (save) save.hidden = true;           // JS on: the switch itself saves
  function show(on) {
    pill.className = 'pill ' + (on ? 'ok' : 'warn'); txt.textContent = on ? 'Public' : 'Off';
    if (help) help.textContent = on ? 'Anyone with the link can see your page and tip you.' : 'Turn it on to let viewers open your page and tip you. Nothing else needs saving.';
  }
  sw.addEventListener('change', async () => {
    const want = sw.checked;
    const body = new URLSearchParams(new FormData(form));   // read before disabling: disabled inputs are left out of FormData
    sw.disabled = true; out.textContent = ''; txt.textContent = 'Saving…';
    try {
      const r = await fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || typeof j.tip_enabled !== 'boolean') throw new Error(j.error || (r.status === 403 ? 'the page is too old, reload it' : 'HTTP ' + r.status));
      sw.checked = j.tip_enabled; show(j.tip_enabled);
      if (j.tip_enabled !== want) out.textContent = 'Could not change it, please try again.';
    } catch (e) {
      sw.checked = !want; show(!want); out.textContent = 'Could not save: ' + e.message;
    } finally { sw.disabled = false; }
  });
})();
