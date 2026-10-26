'use strict';
// Settings > Profile > Page background: show the panel for the chosen type, presets fill the color pickers, live preview.
(function () {
  const form = document.getElementById('ap-form'); if (!form) return;
  const prev = document.getElementById('ap-preview'), layer = document.getElementById('ap-layer');
  const bg = document.getElementById('ap-bg'), ac = document.getElementById('ap-accent');
  const img = document.getElementById('ap-img');
  const val = (n) => { const x = form.querySelector('input[name="' + n + '"]:checked'); return x ? x.value : ''; };
  function update() {
    const kind = val('bg_kind') || 'pattern';
    form.querySelectorAll('.ap-panel').forEach((p) => { p.hidden = p.dataset.kind !== kind; });
    form.querySelectorAll('.bg-tile').forEach((t) => t.classList.toggle('on', t.querySelector('input').checked));
    prev.style.setProperty('--accent', ac.value); prev.style.setProperty('--bg', bg.value); const ph = document.querySelector('.ap-phone'); if (ph) ph.style.setProperty('--accent', ac.value);
    layer.className = 'ap-bgl ' + (kind === 'pattern' ? 'bgp-' + (val('bg_pattern') || 'grid') : kind === 'solid' ? 'bgp-none' : 'has-img');
    layer.style.backgroundImage = kind === 'image' && img ? 'linear-gradient(rgba(10,11,16,.6), rgba(10,11,16,.75)), url("' + img.getAttribute('src') + '")' : '';
  }
  // focus point / zoom: range outputs, click-to-set on thumbnails, applied to the live preview
  const R = (n) => form.elements[n];
  function focus() {
    form.querySelectorAll('.ap-range').forEach((l) => { const i = l.querySelector('input'); l.querySelector('output').textContent = i.value + i.dataset.unit; });
    if (R('bg_fx')) { layer.style.backgroundPosition = R('bg_fx').value + '% ' + R('bg_fy').value + '%'; layer.style.transform = 'scale(' + R('bg_zoom').value / 100 + ')'; layer.style.transformOrigin = R('bg_fx').value + '% ' + R('bg_fy').value + '%'; }
    const bp = document.getElementById('ap-ban-prev');
    if (bp && R('ban_fx')) { bp.style.objectPosition = R('ban_fx').value + '% ' + R('ban_fy').value + '%'; bp.style.transform = 'scale(' + R('ban_zoom').value / 100 + ')'; bp.style.transformOrigin = R('ban_fx').value + '% ' + R('ban_fy').value + '%';
      bp.parentElement.classList.toggle('subtle', R('ban_style').value === 'subtle'); }
    const cards = (form.querySelector('input[name="bg_cards"]:checked') || {}).value;
    prev.classList.toggle('solid-cards', cards === 'solid');
    document.querySelectorAll('.ap-pick').forEach((im) => { const x = R(im.dataset.x), y = R(im.dataset.y); if (x && y) { im.parentElement.style.setProperty('--fx', x.value + '%'); im.parentElement.style.setProperty('--fy', y.value + '%'); } });
  }
  document.querySelectorAll('.ap-pick').forEach((im) => {
    im.parentElement.classList.add('ap-picker');
    im.addEventListener('click', (e) => { const r = im.getBoundingClientRect(); R(im.dataset.x).value = Math.round(((e.clientX - r.left) / r.width) * 100); R(im.dataset.y).value = Math.round(((e.clientY - r.top) / r.height) * 100); focus(); });
  });
  form.addEventListener('input', focus); form.addEventListener('change', focus);
  form.addEventListener('change', update); form.addEventListener('input', update);
  document.querySelectorAll('.preset-sw').forEach((b) => b.addEventListener('click', () => { ac.value = b.dataset.accent; bg.value = b.dataset.bg; update(); }));
  update(); focus();
})();
