'use strict';
// /admin/store editor. Session + CSRF, same as the rest of the logged-in site, and only usernames in STORE_ADMINS.
const { layout, esc } = require('./views');
const { COLLECTION_KEYS } = require('./store-config');

const LABELS = { shardscape: 'Shardscape', obst: 'OBST', mattdank3eyes: 'MattDank3eyes' };

function linesFor(products) {
  return Object.entries(products || {}).map(([id, row]) => [id, row.hidden ? '1' : '0', row.badge || '', row.sort ?? 0].join(' | ')).join('\n');
}

function adminPage({ user, csrf, config, error, saved }) {
  const c = config;
  const flash = error ? `<div class="flash err" role="alert">${esc(error)}</div>` : saved ? '<div class="flash ok" role="status">Saved.</div>' : '';
  const cols = COLLECTION_KEYS.map((key) => {
    const row = c.collections[key] || { visible: true, order: 0 };
    return `<fieldset class="sa-col"><legend>${esc(LABELS[key])}</legend>
<label class="switch">Visible<input type="checkbox" name="col_${key}_visible"${row.visible ? ' checked' : ''}></label>
<label>Order<input name="col_${key}_order" inputmode="numeric" value="${esc(row.order)}"></label></fieldset>`;
  }).join('');
  const body = `<div class="store-admin">
<div><h1>Store</h1><p class="muted">Edits how /merch looks. Prices and checkout stay on Fourthwall. This page cannot create an order or change the Fourthwall catalog.</p>
${flash}
<form id="store-form" method="post" action="/admin/store">
<input type="hidden" name="_csrf" value="${esc(csrf)}">
<section class="card"><h2>Store</h2>
<label class="switch">Open<input type="checkbox" name="open"${c.open ? ' checked' : ''}></label>
<label>Announcement<input name="announcement" maxlength="180" value="${esc(c.announcement)}"></label></section>
<section class="card"><h2>Hero</h2>
<label>Title<input name="hero_title" maxlength="80" required value="${esc(c.hero.title)}"></label>
<label>Subtitle<textarea name="hero_subtitle" maxlength="240" rows="3">${esc(c.hero.subtitle)}</textarea></label>
<label>Image URL<input name="hero_image" type="url" inputmode="url" placeholder="https://" value="${esc(c.hero.image)}"></label>
<label>Button label<input name="hero_cta_label" maxlength="40" required value="${esc(c.hero.ctaLabel)}"></label>
<label>Button URL<input name="hero_cta_url" type="url" inputmode="url" placeholder="https:// (blank uses the shop)" value="${esc(c.hero.ctaUrl)}"></label></section>
<section class="card"><h2>Featured</h2>
<p class="muted small">One Fourthwall product id or product URL per line.</p>
<textarea name="featured" rows="4">${esc((c.featured || []).join('\n'))}</textarea></section>
<section class="card"><h2>Collections</h2><div class="sa-cols">${cols}</div></section>
<section class="card"><h2>Products</h2>
<p class="muted small">One per line: <code>id | hidden | badge | sort</code>. Hidden is 1 or 0. Badge is plain text such as New or Limited.</p>
<textarea name="products" rows="6">${esc(linesFor(c.products))}</textarea></section>
<button type="submit">Save</button></form></div>
<aside class="card store-preview" aria-label="Live preview">
<p class="mc-kicker">Preview</p>
<div data-pv="announce-bar" class="mc-announce"${c.announcement ? '' : ' hidden'}><span data-pv="announce">${esc(c.announcement)}</span></div>
<div class="mc-hero sa-hero">
<p data-pv="soon" class="mc-soon"${c.open ? ' hidden' : ''}><span class="pill soon">Coming soon</span></p>
<img data-pv="image" class="mc-banner" alt=""${c.hero.image ? ` src="${esc(c.hero.image)}"` : ' hidden'}>
<h2 data-pv="title">${esc(c.hero.title)}</h2>
<p data-pv="subtitle">${esc(c.hero.subtitle)}</p>
<span class="btn" data-pv="cta">${esc(c.hero.ctaLabel)}</span>
<ul class="mc-kinds" data-pv="featured" aria-label="Featured"></ul>
</div>
<p class="muted small">The preview updates as you type. Product prices are not edited here.</p>
</aside></div>`;
  return layout({ title: 'Store', user, csrf, body, scripts: ['store-admin.js'] });
}

module.exports = { adminPage, linesFor };
