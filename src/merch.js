'use strict';
// Public /merch page plus the store editor.
// Fourthwall is the catalog (read-only). Cart and checkout stay on Fourthwall. No iframe: Fourthwall
// shop pages refuse to be embedded. Printful is an optional second grid when PRINTFUL_API_TOKEN is set.
const H = require('./http');
const { layout, esc, errorPage } = require('./views');
const { createPrintfulClient, imageUrl: printfulImage, IMG_CSP: PRINTFUL_IMG } = require('./printful');
const { createFourthwallClient, imageUrl: fourthwallImage, IMG_CSP: FOURTHWALL_IMG } = require('./fourthwall');
const { defaults, validate, applyCatalog, createStoreRepo, tokenOk, productKey } = require('./store-config');
const { adminPage } = require('./store-admin');

const DEFAULT_MERCH_STORE_URL = 'https://mattdanks-store-front-shop.fourthwall.com/';
const truthy = (v) => /^(1|on|true|yes|enabled?)$/i.test(String(v == null ? '' : v).trim());

function merchStoreUrl(raw) {
  const v = String(raw || '').trim();
  try {
    const u = new URL(v);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.toString();
  } catch { /* default */ }
  return DEFAULT_MERCH_STORE_URL;
}

function storeOpenFlag(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v == null ? '' : v).trim();
  if (!s) return true;
  return truthy(s);
}

function flag(v, fallback) {
  if (v === undefined) return fallback;
  if (typeof v === 'boolean') return v;
  return truthy(v);
}

function settingsFromEnv(env = {}) {
  return {
    storeUrl: merchStoreUrl(env.MERCH_STORE_URL),
    open: storeOpenFlag(env.MERCH_STORE_OPEN),
    fourthwallToken: String(env.FOURTHWALL_STOREFRONT_TOKEN || '').trim(),
    printfulToken: String(env.PRINTFUL_API_TOKEN || '').trim(),
    printfulStoreId: String(env.PRINTFUL_STORE_ID || '').trim(),
  };
}

function resolveMerch(cfgMerch, env) {
  const base = settingsFromEnv(env || {});
  const over = cfgMerch && typeof cfgMerch === 'object' ? cfgMerch : {};
  return {
    storeUrl: over.storeUrl !== undefined ? merchStoreUrl(over.storeUrl) : base.storeUrl,
    open: flag(over.open, base.open),
    fourthwallToken: over.fourthwallToken !== undefined ? String(over.fourthwallToken || '').trim() : base.fourthwallToken,
    printfulToken: over.printfulToken !== undefined ? String(over.printfulToken || '').trim() : base.printfulToken,
    printfulStoreId: over.printfulStoreId !== undefined ? String(over.printfulStoreId || '').trim() : base.printfulStoreId,
  };
}

function cardImage(url) {
  return fourthwallImage(url) || printfulImage(url) || '';
}

function safeLink(raw, fallback) {
  try {
    const u = new URL(String(raw || '').trim());
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) return u.toString();
  } catch { /* fallback */ }
  return fallback;
}
function heroImage(url) {
  return safeLink(url, '');
}

function card(p) {
  const name = String(p.name || '');
  const img = cardImage(p.image);
  const price = typeof p.price === 'string' && p.price && p.price.length <= 40 && !/[<>"']/.test(p.price) ? p.price : '';
  const shot = img
    ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer">`
    : `<span class="mc-ph" aria-hidden="true">${esc(name.slice(0, 1).toUpperCase() || '·')}</span>`;
  const badge = p.badge ? `<span class="mc-badge">${esc(p.badge)}</span>` : '';
  return `<li><a class="mc-card" href="${esc(p.url)}" target="_blank" rel="noopener noreferrer" aria-label="${esc('Shop ' + name)}"><div class="mc-shot">${shot}${badge}</div><div class="mc-body"><h3>${esc(name)}</h3>${price ? `<p class="mc-price">${esc(price)}</p>` : ''}<span class="btn">Shop</span></div></a></li>`;
}

function grid(products) {
  return `<ul class="mc-grid">${products.map(card).join('')}</ul>`;
}

function merchPage({ user, csrf, open, storeUrl, hero, announcement, featured = [], collections = [], printful = [], later = [], editHref }) {
  const url = merchStoreUrl(storeUrl);
  const h = hero || defaults().hero;
  const ctaHref = safeLink(h.ctaUrl, url);
  const soon = open ? '' : '<p class="mc-soon"><span class="pill soon">Coming soon</span></p>';
  const banner = heroImage(h.image) ? `<img class="mc-banner" src="${esc(heroImage(h.image))}" alt="">` : '';
  const announce = announcement ? `<div class="mc-announce" role="status">${esc(announcement)}</div>` : '';
  const kinds = (featured.length || collections.length) ? '' : `<ul class="mc-kinds" aria-label="What's in the shop"><li>Tee</li><li>Hoodie</li><li>Sticker</li><li>Mug</li></ul>`;
  const feat = featured.length ? `<section class="mc-lineup" aria-labelledby="mc-featured"><h2 id="mc-featured">Featured</h2>${grid(featured)}</section>` : '';
  const cols = collections.map((col) => `<section class="mc-lineup" aria-labelledby="mc-col-${esc(col.key)}"><h2 id="mc-col-${esc(col.key)}">${esc(col.name)}</h2>${grid(col.products)}</section>`).join('');
  const printed = printful.length ? `<section class="mc-lineup" aria-labelledby="mc-print"><h2 id="mc-print">Print catalog</h2>${grid(printful)}</section>` : '';
  const laterNote = later.length ? `<p class="muted mc-later">${esc(later.join(' and '))} ${later.length > 1 ? 'are' : 'is'} coming later.</p>` : '';
  const edit = editHref ? `<p class="mc-edit"><a href="${esc(editHref)}">Edit store</a></p>` : '';
  const shop = `<section class="mc-shop" aria-labelledby="mc-shop-title"><div class="mc-hero">${soon}${banner}<span class="mc-kicker">Merch</span><h1 id="mc-shop-title">${esc(h.title || 'The Shardscape shop')}</h1>
<p class="lead">${esc(h.subtitle || '')}</p>${kinds}
<a class="btn mc-cta" href="${esc(ctaHref)}" target="_blank" rel="noopener noreferrer">${esc(h.ctaLabel || 'Shop the store')}</a>
<p class="muted small">Opens the shop in a new tab. Nothing is charged on this site.</p></div></section>`;
  const body = `<div class="merch">${announce}${edit}${shop}${feat}${cols}${printed}${laterNote}</div>`;
  return layout({ title: 'Merch', user, csrf, body });
}

function adminNames(cfg) {
  const v = cfg.storeAdmins;
  const raw = Array.isArray(v) ? v : String(v || '').split(',');
  return raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
}

function patchBody(body) {
  const patch = {};
  if (!body || typeof body !== 'object') return patch;
  if (body.hidden !== undefined) patch.hidden = body.hidden;
  if (body.badge !== undefined) patch.badge = body.badge;
  if (body.sort !== undefined) patch.sort = body.sort;
  return patch;
}
function bearerToken(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1] : '';
}

function formToConfig(f, current) {
  const cur = current || defaults();
  const featured = String(f.featured || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const collections = { ...cur.collections };
  for (const key of ['shardscape', 'obst', 'mattdank3eyes']) {
    const order = f[`col_${key}_order`];
    collections[key] = { visible: f[`col_${key}_visible`] === 'on' || f[`col_${key}_visible`] === '1' || f[`col_${key}_visible`] === 'true', order: order === undefined || order === '' ? (collections[key] && collections[key].order) || 0 : order };
  }
  const products = {};
  for (const line of String(f.products || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [id, hidden, badge, sort] = line.split('|').map((s) => s.trim());
    if (!id) continue;
    products[id] = { hidden: hidden === '1' || hidden === 'true', badge: badge || '', sort: sort === undefined || sort === '' ? 0 : sort };
  }
  return {
    open: f.open === 'on' || f.open === '1' || f.open === 'true',
    announcement: f.announcement || '',
    hero: {
      title: f.hero_title || '',
      subtitle: f.hero_subtitle || '',
      image: f.hero_image || '',
      ctaLabel: f.hero_cta_label || '',
      ctaUrl: f.hero_cta_url || '',
    },
    featured,
    collections,
    products,
  };
}

function installMerch(ctx, env = {}) {
  const merch = resolveMerch(ctx.cfg && ctx.cfg.merch, env);
  ctx.cfg.merch = merch;
  const repo = createStoreRepo(ctx.store.db);
  ctx.storeConfig = repo;
  const fourthwall = createFourthwallClient({
    token: merch.fourthwallToken,
    fetchImpl: ctx.cfg.fourthwallFetch || ctx.fetchImpl || globalThis.fetch,
    now: ctx.cfg.fourthwallNow,
    ttlMs: ctx.cfg.fourthwallTtlMs,
  });
  const printful = createPrintfulClient({
    token: merch.printfulToken,
    storeId: merch.printfulStoreId,
    fetchImpl: ctx.cfg.printfulFetch || ctx.fetchImpl || globalThis.fetch,
    now: ctx.cfg.printfulNow,
    ttlMs: ctx.cfg.printfulTtlMs,
  });
  ctx.fourthwallClient = fourthwall;
  ctx.merchClient = printful;
  const managerToken = String(ctx.cfg.storeManagerToken || (env && env.STORE_MANAGER_TOKEN) || '').trim();

  function viewConfig() {
    const row = repo.read();
    if (!row) return { ...defaults(), open: merch.open };
    const { version, updatedAt, ...rest } = row;
    void version; void updatedAt;
    return rest;
  }
  function pageConfig() {
    const row = repo.read();
    const cfg = viewConfig();
    return { config: cfg, open: row ? cfg.open : merch.open, version: row ? row.version : 0 };
  }
  function isStoreAdmin(req) {
    const me = ctx.auth.currentRealUser(req);
    if (!me) return false;
    const role = (req._team && req._team.role) || 'owner';
    if (role !== 'owner' && role !== 'admin') return false;
    const allow = adminNames(ctx.cfg);
    return allow.includes(String(me.username).toLowerCase());
  }
  async function catalog() {
    let collections = [];
    let printfulProducts = [];
    try {
      const fw = await fourthwall.listCollections();
      if (fw && fw.ok) collections = fw.collections || [];
    } catch { /* shop section only */ }
    try {
      const pf = await printful.listProducts();
      if (pf && pf.ok) printfulProducts = pf.products || [];
    } catch { /* hide the extra grid */ }
    return { collections, printful: printfulProducts };
  }
  function cspFor(model, cfg) {
    const img = [];
    const bump = (url) => {
      const shown = cardImage(url) || heroImage(url);
      if (!shown) return;
      try { img.push(new URL(shown).origin); } catch { /* skip */ }
    };
    bump(cfg.hero && cfg.hero.image);
    for (const p of model.featured || []) bump(p.image);
    for (const col of model.collections || []) for (const p of col.products) bump(p.image);
    for (const p of model.printful || []) bump(p.image);
    const extra = [...new Set(img)];
    if (!extra.length) return undefined;
    return H.csp({ img: [...PRINTFUL_IMG, ...FOURTHWALL_IMG, ...extra] });
  }

  async function renderMerch(req, res) {
    const { config, open } = pageConfig();
    let model = { featured: [], collections: [], printful: [], later: ['OBST', 'MattDank3eyes'] };
    try { model = applyCatalog(await catalog(), config, merch.storeUrl); } catch { /* shop section only */ }
    const user = ctx.auth.currentUser(req);
    const page = merchPage({
      user, csrf: ctx.auth.csrfToken(req, res), open, storeUrl: merch.storeUrl,
      hero: { ...config.hero, ctaUrl: config.hero.ctaUrl || merch.storeUrl },
      announcement: config.announcement, ...model,
      editHref: isStoreAdmin(req) ? '/admin/store' : '',
    });
    H.html(res, 200, page, cspFor(model, config));
  }

  function requireManager(req, res) {
    const limit = ctx.limits.storeApi.hit(H.clientIp(req, ctx.cfg.trustProxy), 30, 60e3);
    if (!limit.ok) { H.json(res, 429, { error: 'too many requests' }, { 'Retry-After': String(limit.retryAfter) }); return false; }
    const presented = bearerToken(req);
    tokenOk(presented, presented);
    if (!tokenOk(presented, managerToken)) { H.json(res, 403, { error: 'forbidden' }); return false; }
    return true;
  }
  function publicConfig() {
    const row = repo.read();
    const cfg = viewConfig();
    return { version: row ? row.version : 0, ...cfg };
  }

  ctx.addRoutes({
    'GET /merch': renderMerch,
    'GET /admin/store'(req, res) {
      const user = ctx.auth.currentUser(req);
      if (!user) return H.redirect(res, '/login', 302);
      if (!isStoreAdmin(req)) return H.html(res, 403, errorPage(403, 'You can\u2019t edit the store.', user));
      const cfg = viewConfig();
      H.html(res, 200, adminPage({ user, csrf: ctx.auth.csrfToken(req, res), config: cfg, saved: req.query.get('saved') === '1' }), H.csp({ img: ['https:'] }));
    },
    async 'POST /admin/store'(req, res) {
      const user = ctx.auth.currentUser(req);
      if (!user) return H.redirect(res, '/login', 302);
      if (!H.contentTypeIs(req, 'application/x-www-form-urlencoded')) return H.html(res, 415, errorPage(415, 'Unsupported content type.', user));
      const f = await H.readForm(req, 64 * 1024);
      if (!ctx.auth.csrfOk(req, res, f._csrf)) return H.html(res, 403, errorPage(403, 'Invalid or missing CSRF token. Reload the page and try again.', user, ctx.auth.csrfToken(req, res)));
      if (!isStoreAdmin(req)) return H.html(res, 403, errorPage(403, 'You can\u2019t edit the store.', user));
      const next = formToConfig(f, viewConfig());
      const me = ctx.auth.currentRealUser(req) || user;
      const saved = repo.save(next, { actor: 'user:' + me.username, action: 'admin' });
      if (saved.error) return H.html(res, 400, adminPage({ user, csrf: ctx.auth.csrfToken(req, res), config: viewConfig(), error: saved.error }), H.csp({ img: ['https:'] }));
      H.redirect(res, '/admin/store?saved=1', 303);
    },
    'GET /api/store/config'(req, res) {
      if (!requireManager(req, res)) return;
      H.json(res, 200, publicConfig());
    },
    async 'PUT /api/store/config'(req, res) {
      if (!requireManager(req, res)) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let body;
      try { body = await H.readJson(req, 64 * 1024); } catch (e) { return H.json(res, e.status || 400, { error: 'invalid JSON' }); }
      const saved = repo.save(body, { actor: 'token', action: 'put' });
      if (saved.error) return H.json(res, 400, { error: saved.error });
      H.json(res, 200, { version: saved.config.version, ...viewConfig() });
    },
    async 'PATCH /api/store/products'(req, res) {
      if (!requireManager(req, res)) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let body;
      try { body = await H.readJson(req, 16 * 1024); } catch (e) { return H.json(res, e.status || 400, { error: 'invalid JSON' }); }
      const id = productKey(body && body.id);
      if (!id) return H.json(res, 400, { error: 'bad product id' });
      const saved = repo.patchProduct(id, patchBody(body), { actor: 'token', action: 'patch' });
      if (saved.error) return H.json(res, 400, { error: saved.error });
      H.json(res, 200, { version: saved.config.version, product: saved.config.products[id] });
    },
    'GET /api/store/audit'(req, res) {
      if (!requireManager(req, res)) return;
      H.json(res, 200, { entries: repo.audit(20) });
    },
    async 'POST /api/store/revert'(req, res) {
      if (!requireManager(req, res)) return;
      if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
      let body;
      try { body = await H.readJson(req, 1024); } catch (e) { return H.json(res, e.status || 400, { error: 'invalid JSON' }); }
      const saved = repo.revert(body && body.version, { actor: 'token' });
      if (saved.error) return H.json(res, saved.error === 'version not found' ? 404 : 400, { error: saved.error });
      H.json(res, 200, { version: saved.config.version, ...viewConfig() });
    },
  });

  ctx.addDynamic('PATCH', /^\/api\/store\/products\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,120})$/, async (req, res, m) => {
    if (!requireManager(req, res)) return;
    if (!H.contentTypeIs(req, 'application/json')) return H.json(res, 415, { error: 'send JSON' });
    let body;
    try { body = await H.readJson(req, 16 * 1024); } catch (e) { return H.json(res, e.status || 400, { error: 'invalid JSON' }); }
    const saved = repo.patchProduct(m[1], patchBody(body), { actor: 'token', action: 'patch' });
    if (saved.error) return H.json(res, 400, { error: saved.error });
    H.json(res, 200, { version: saved.config.version, product: saved.config.products[m[1]] });
  });
}

module.exports = { installMerch, merchPage, merchStoreUrl, settingsFromEnv, resolveMerch, DEFAULT_MERCH_STORE_URL, storeOpenFlag };
