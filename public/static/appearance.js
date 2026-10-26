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
    prev.style.setProperty('--accent', ac.value); prev.style.setProperty('--bg', bg.value);
    layer.className = 'ap-bgl ' + (kind === 'pattern' ? 'bgp-' + (val('bg_pattern') || 'grid') : kind === 'solid' ? 'bgp-none' : 'has-img');
    layer.style.backgroundImage = kind === 'image' && img ? 'linear-gradient(rgba(10,11,16,.6), rgba(10,11,16,.75)), url("' + img.getAttribute('src') + '")' : '';
  }
  form.addEventListener('change', update); form.addEventListener('input', update);
  document.querySelectorAll('.preset-sw').forEach((b) => b.addEventListener('click', () => { ac.value = b.dataset.accent; bg.value = b.dataset.bg; update(); }));
  update();
})();
