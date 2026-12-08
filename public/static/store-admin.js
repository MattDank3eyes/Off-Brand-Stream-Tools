'use strict';
// Live preview for /admin/store. Text is assigned with textContent so typed HTML stays text.
(function () {
  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }
  ready(function () {
    const form = document.getElementById('store-form');
    if (!form) return;
    const q = (sel) => document.querySelector(sel);
    const text = (sel, value) => { const n = q(sel); if (n) n.textContent = value; };
    function paint() {
      const title = form.hero_title.value.trim() || 'The Shardscape shop';
      const subtitle = form.hero_subtitle.value.trim();
      const announce = form.announcement.value.trim();
      const cta = form.hero_cta_label.value.trim() || 'Shop the store';
      text('[data-pv="title"]', title);
      text('[data-pv="subtitle"]', subtitle);
      text('[data-pv="announce"]', announce);
      text('[data-pv="cta"]', cta);
      const bar = q('[data-pv="announce-bar"]');
      if (bar) bar.hidden = !announce;
      const soon = q('[data-pv="soon"]');
      if (soon) soon.hidden = !!form.open.checked;
      const img = q('[data-pv="image"]');
      const src = form.hero_image.value.trim();
      if (img) {
        if (/^https:\/\//i.test(src) && src.length < 500) { img.hidden = false; img.src = src; }
        else { img.hidden = true; img.removeAttribute('src'); }
      }
      const list = q('[data-pv="featured"]');
      if (list) {
        list.replaceChildren();
        for (const line of form.featured.value.split(/\n/)) {
          const item = line.trim();
          if (!item) continue;
          const li = document.createElement('li');
          li.textContent = item.length > 48 ? item.slice(0, 48) + '…' : item;
          list.appendChild(li);
        }
      }
    }
    form.addEventListener('input', paint);
    form.addEventListener('change', paint);
    paint();
  });
}());
