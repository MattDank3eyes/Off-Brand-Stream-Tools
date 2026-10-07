'use strict';
// GIPHY picker (tip page + alert-rule editor). Follows GIPHY's API rules: calls go from the browser straight to
// api.giphy.com (never through our server), media loads straight from GIPHY's URLs (unmodified, not cached by us),
// results are shown in GIPHY's order and never mixed with other providers, "Powered by GIPHY" is shown.
// Only the GIF id is stored (prefixed "s:" for stickers); the overlay resolves the media URL at play time.
(function () {
  const session = {};   // trending results kept for this page view instead of re-fetching (100 calls/hour beta key)
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }

  async function giphy(key, rating, path, params) {
    const u = new URL('https://api.giphy.com/v1/' + path);
    u.searchParams.set('api_key', key);
    if (rating) u.searchParams.set('rating', rating);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    const r = await fetch(u.toString(), { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (r.status === 429) throw new Error('GIF search is busy right now (rate limit). Try again later.');
    if (!r.ok) throw new Error('GIF search failed (' + r.status + ').');
    const j = await r.json();
    const empty = Array.isArray(j.data) ? j.data.length === 0 : !j.data;
    // "synthetic response": meta.status 200 with an empty response_id and no data = GIPHY downstream trouble
    if (empty && j.meta && !j.meta.response_id) throw new Error('GIPHY is having trouble. Try again later.');
    return j.data;
  }
  window.GiphyLookup = (key, rating, id) => giphy(key, rating, 'gifs/' + encodeURIComponent(String(id).replace(/^s:/, '')), {});

  function init(root) {
    const key = root.dataset.key, rating = root.dataset.rating || 'pg';
    const target = document.getElementById(root.dataset.target);
    if (!key || !target) return;
    const toggle = el('button', 'secondary small gp-toggle', root.dataset.label || 'Add a GIF'); toggle.type = 'button';
    const panel = el('div', 'gp-panel'); panel.hidden = true;
    const bar = el('div', 'gp-bar');
    const q = el('input'); q.type = 'search'; q.maxLength = 50; q.placeholder = 'Search GIPHY'; q.setAttribute('aria-label', 'Search GIPHY');
    const kind = el('select'); kind.setAttribute('aria-label', 'GIFs or stickers');
    for (const [v, t] of [['gifs', 'GIFs'], ['stickers', 'Stickers']]) { const o = el('option', '', t); o.value = v; kind.append(o); }
    bar.append(q, kind);
    const status = el('div', 'gp-status muted');
    const grid = el('div', 'gp-grid');
    const attr = el('div', 'gp-attr', 'Powered by GIPHY');
    panel.append(bar, status, grid, attr);
    const selected = el('div', 'gp-selected');
    const clear = el('button', 'secondary small', 'Remove GIF'); clear.type = 'button'; clear.hidden = true;
    root.append(toggle, clear, selected, panel);

    function showSelected(item, isSticker) {
      selected.replaceChildren();
      if (!item) { clear.hidden = true; return; }
      const r = item.images && (item.images.fixed_width || item.images.original);
      if (r && (r.webp || r.url)) { const img = el('img'); img.src = r.webp || r.url; img.alt = item.title || 'Selected GIF'; selected.append(img); }
      const by = item.user && (item.user.display_name || item.user.username) || item.username;
      selected.append(el('small', 'muted', (isSticker ? 'Sticker' : 'GIF') + ' selected' + (by ? ' \u00b7 by ' + by : '') + ' \u00b7 via GIPHY'));
      clear.hidden = false;
    }
    function render(items, k) {
      grid.replaceChildren();
      for (const item of items) {                       // GIPHY's order, unfiltered
        const r = item.images && item.images.fixed_width;
        if (!r) continue;
        const b = el('button', 'gp-item'); b.type = 'button'; b.title = item.title || '';
        const img = el('img'); img.loading = 'lazy'; img.src = r.webp || r.url; img.alt = item.title || 'GIF';
        b.append(img);
        b.addEventListener('click', () => {
          target.value = (k === 'stickers' ? 's:' : '') + item.id;
          showSelected(item, k === 'stickers');
          panel.hidden = true;
        });
        grid.append(b);
      }
      if (!items.length) status.textContent = 'No results.';
    }
    async function load() {
      const k = kind.value, term = q.value.trim();
      status.textContent = 'Loading\u2026';
      try {
        let items;
        if (!term && session[k]) items = session[k];
        else {
          items = await giphy(key, rating, k + '/' + (term ? 'search' : 'trending'), term ? { q: term, limit: '24' } : { limit: '24' });
          if (!term) session[k] = items;
        }
        status.textContent = '';
        render(items, k);
      } catch (e) { status.textContent = e.message; }
    }
    let t = null;
    q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 450); });   // debounce: fewer API calls
    kind.addEventListener('change', load);
    toggle.addEventListener('click', () => { panel.hidden = !panel.hidden; if (!panel.hidden && !grid.childElementCount) load(); });
    clear.addEventListener('click', () => { target.value = ''; showSelected(null); });
    // editing a rule that already has a GIF: show it (one API call)
    if (root.dataset.initial) {
      window.GiphyLookup(key, rating, root.dataset.initial).then((d) => showSelected(d, root.dataset.initial.startsWith('s:')), () => { selected.textContent = 'GIF ' + root.dataset.initial; clear.hidden = false; });
    }
  }
  document.querySelectorAll('[data-giphy-picker]').forEach(init);
})();
