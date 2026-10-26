'use strict';
// Alerts tab > Alert style: live preview (theme / animation / size per tier), sound preview, tiers, "Send test alert".
(function () {
  const form = document.getElementById('style-form'); if (!form) return;
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const card = document.getElementById('st-card'), amtIn = document.getElementById('st-amount'), amtOut = document.getElementById('st-amt');
  const out = document.getElementById('style-result');
  const cur = amtIn.dataset.currency || 'USD';
  const fmt = (a) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(a); } catch { return a + ' ' + cur; } };
  const f = (n) => form.elements[n];
  function look() {
    const a = Number(amtIn.value) || 0;
    let l = { theme: (form.querySelector('input[name=theme]:checked') || {}).value || 'neon', animation: f('animation').value, sound: f('sound').value, size: 'normal' };
    const tiers = [];
    form.querySelectorAll('.tier').forEach((t) => { const i = t.dataset.tier; const min = Number(f('tier_min_' + i).value); if (min > 0) tiers.push({ min, theme: f('tier_theme_' + i).value, animation: f('tier_animation_' + i).value, sound: f('tier_sound_' + i).value, size: f('tier_size_' + i).value }); });
    tiers.sort((x, y) => x.min - y.min).forEach((t) => { if (a >= t.min) l = t; });
    return l;
  }
  function render(replay) {
    const l = look();
    card.className = 'ab theme-' + l.theme + ' anim-' + l.animation + ' size-' + l.size;
    amtOut.textContent = fmt(Number(amtIn.value) || 0);
    form.querySelectorAll('.th-tile').forEach((t) => t.classList.toggle('on', t.querySelector('input').checked));
    if (replay !== false) { void card.offsetWidth; card.classList.add('in'); }
    else card.classList.add('in');
    return l;
  }
  function sound(s) {
    const vol = Number(f('volume').value) / 100;
    if (!s || s === 'none') return;
    if (s.startsWith('media:')) { const o = form.querySelector('option[value="' + s + '"]'); if (o) { const a = new Audio(o.dataset.url); a.volume = vol; a.play().catch(() => {}); } return; }
    if (window.AlertSounds) window.AlertSounds.play(s, vol);
  }
  form.addEventListener('change', (e) => { const l = render(true); if (e.target.matches('[data-sound]')) sound(e.target.value); else if (e.target.name === 'theme' || e.target.name === 'animation') { /* visual only */ } void l; });
  amtIn.addEventListener('input', () => render(true));
  document.getElementById('st-play').addEventListener('click', () => { const l = render(true); sound(l.sound); });
  document.getElementById('tier-add').addEventListener('click', () => { const h = form.querySelector('.tier.tier-hidden'); if (h) { h.classList.remove('tier-hidden'); const i = h.querySelector('input'); if (i) i.focus(); } });
  form.querySelectorAll('[data-tier-clear]').forEach((b) => b.addEventListener('click', () => { f('tier_min_' + b.dataset.tierClear).value = ''; render(true); }));
  document.getElementById('st-test').addEventListener('click', async () => {
    try {
      const r = await fetch('/api/test-tip', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ donor: 'TestDonor', amount: Number(amtIn.value) || 5, currency: cur, message: 'This is a test alert.' }) });
      const j = await r.json();
      out.textContent = r.ok ? (j.delivered ? 'Test alert sent to your overlay.' : 'Queued: open your overlay in OBS to see it.') : 'Error: ' + (j.error || r.status);
    } catch (e) { out.textContent = 'Error: ' + e.message; }
  });
  render(true);
})();
