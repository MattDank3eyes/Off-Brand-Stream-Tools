'use strict';
// Shop presentation stored in SQLite. Prices, cart, and checkout stay on Fourthwall.
// Nothing here creates an order or calls a Fourthwall write API.
const { safeEqual } = require('./crypto');

const COLLECTION_KEYS = ['shardscape', 'obst', 'mattdank3eyes'];
const BADGE_MAX = 24;

function defaults() {
  return {
    open: true,
    announcement: '',
    hero: {
      title: 'The Shardscape shop',
      subtitle: 'Tees, hoodies, stickers and mugs. Cart and checkout stay on the shop.',
      image: '',
      ctaLabel: 'Shop the store',
      ctaUrl: '',
    },
    featured: [],
    collections: {
      shardscape: { visible: true, order: 0 },
      obst: { visible: true, order: 1 },
      mattdank3eyes: { visible: true, order: 2 },
    },
    products: {},
  };
}

function plain(raw, max) {
  const value = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (/[<>]/.test(value) || /javascript:/i.test(value) || /[\u0000-\u001f]/.test(value)) return { error: 'plain text only' };
  if (value.length > max) return { error: 'too long' };
  return { value };
}

function httpUrl(raw, { allowEmpty = false } = {}) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return allowEmpty ? { value: '' } : { error: 'url required' };
  let u;
  try { u = new URL(s); } catch { return { error: 'bad url' }; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return { error: 'http(s) urls only' };
  return { value: u.toString() };
}

function bool(v) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return null;
}

function intIn(v, min, max, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return { error: 'bad number' };
  return n;
}

function productKey(raw) {
  const id = String(raw || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,120}$/.test(id)) return '';
  return id;
}

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'config object required' };
  const src = input;
  const base = defaults();
  const open = src.open === undefined ? base.open : bool(src.open);
  if (open === null) return { error: 'open must be true or false' };
  const announcement = plain(src.announcement === undefined ? base.announcement : src.announcement, 180);
  if (announcement.error) return { error: 'announcement: ' + announcement.error };
  const heroIn = src.hero && typeof src.hero === 'object' ? src.hero : {};
  const title = plain(heroIn.title === undefined ? base.hero.title : heroIn.title, 80);
  if (title.error) return { error: 'hero title: ' + title.error };
  const subtitle = plain(heroIn.subtitle === undefined ? base.hero.subtitle : heroIn.subtitle, 240);
  if (subtitle.error) return { error: 'hero subtitle: ' + subtitle.error };
  const ctaLabel = plain(heroIn.ctaLabel === undefined ? base.hero.ctaLabel : heroIn.ctaLabel, 40);
  if (ctaLabel.error || !ctaLabel.value) return { error: 'hero cta: ' + (ctaLabel.error || 'required') };
  const image = httpUrl(heroIn.image === undefined ? base.hero.image : heroIn.image, { allowEmpty: true });
  if (image.error) return { error: 'hero image: ' + image.error };
  const ctaUrl = httpUrl(heroIn.ctaUrl === undefined ? base.hero.ctaUrl : heroIn.ctaUrl, { allowEmpty: true });
  if (ctaUrl.error) return { error: 'hero cta url: ' + ctaUrl.error };
  const featured = [];
  const featIn = src.featured === undefined ? base.featured : src.featured;
  if (!Array.isArray(featIn) || featIn.length > 24) return { error: 'featured must be a list' };
  for (const item of featIn) {
    const id = productKey(item);
    if (id) { featured.push(id); continue; }
    const url = httpUrl(item, { allowEmpty: false });
    if (url.error) return { error: 'featured: http(s) url or product id' };
    featured.push(url.value);
  }
  const collections = {};
  const colIn = src.collections && typeof src.collections === 'object' ? src.collections : {};
  const colKeys = new Set([...COLLECTION_KEYS, ...Object.keys(colIn)]);
  for (const key of colKeys) {
    if (!/^[a-z0-9_-]{1,40}$/.test(key)) return { error: 'bad collection' };
    const row = colIn[key] && typeof colIn[key] === 'object' ? colIn[key] : (base.collections[key] || { visible: true, order: 50 });
    const visible = row.visible === undefined ? true : bool(row.visible);
    if (visible === null) return { error: 'collection visibility: ' + key };
    const order = intIn(row.order, 0, 99, base.collections[key] ? base.collections[key].order : 50);
    if (order && order.error) return { error: 'collection order: ' + key };
    collections[key] = { visible, order };
  }
  const products = {};
  const prodIn = src.products && typeof src.products === 'object' && !Array.isArray(src.products) ? src.products : {};
  const ids = Object.keys(prodIn);
  if (ids.length > 200) return { error: 'too many products' };
  for (const id of ids) {
    if (!productKey(id)) return { error: 'bad product id' };
    const row = prodIn[id];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: 'bad product' };
    const hidden = row.hidden === undefined ? false : bool(row.hidden);
    if (hidden === null) return { error: 'product hidden: ' + id };
    const badge = plain(row.badge || '', BADGE_MAX);
    if (badge.error) return { error: 'product badge: ' + badge.error };
    const sort = intIn(row.sort, -1000, 1000, 0);
    if (sort && sort.error) return { error: 'product sort: ' + id };
    products[id] = { hidden, badge: badge.value, sort };
  }
  return {
    value: {
      open, announcement: announcement.value,
      hero: { title: title.value, subtitle: subtitle.value, image: image.value, ctaLabel: ctaLabel.value, ctaUrl: ctaUrl.value },
      featured, collections, products,
    },
  };
}

function diffConfig(prev, next) {
  const changes = [];
  for (const key of ['open', 'announcement', 'hero', 'featured', 'collections', 'products']) {
    if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) changes.push({ path: key, from: prev[key], to: next[key] });
  }
  return changes;
}

function collectionKeyOf(col) {
  const slug = String(col.slug || '').toLowerCase();
  const name = String(col.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (COLLECTION_KEYS.includes(slug)) return slug;
  if (COLLECTION_KEYS.includes(name)) return name;
  return slug || name || 'collection';
}

function matchFeature(product, ref) {
  const id = String(product.id || '');
  const slug = String(product.slug || '');
  const s = String(ref || '');
  if (s === id || s === slug) return true;
  try {
    const u = new URL(s);
    const m = /\/products\/([A-Za-z0-9][A-Za-z0-9-]{0,160})\/?$/.exec(u.pathname);
    return !!(m && (m[1] === slug || m[1] === id));
  } catch { return false; }
}

function overrideFor(product, products) {
  const map = products || {};
  return map[product.id] || map[product.slug] || null;
}

function applyCatalog(catalog, config, storeUrl) {
  const cfg = config || defaults();
  const store = String(storeUrl || '');
  const all = [];
  for (const col of (catalog && catalog.collections) || []) {
    for (const p of col.products || []) all.push({ ...p, url: p.slug ? productUrl(store, p.slug) : store });
  }
  for (const p of (catalog && catalog.printful) || []) all.push({ ...p, url: store, printful: true });
  const decorate = (p) => {
    const o = overrideFor(p, cfg.products);
    if (o && o.hidden) return null;
    return { id: p.id, slug: p.slug || '', name: p.name, image: p.image || '', price: p.price || '', url: p.url || store, badge: o && o.badge || '', sort: o ? o.sort : 0, printful: !!p.printful };
  };
  const visible = all.map(decorate).filter(Boolean);
  const featured = [];
  for (const ref of cfg.featured || []) {
    const hit = visible.find((p) => matchFeature(p, ref));
    if (hit && !featured.some((p) => p.id === hit.id && p.url === hit.url)) featured.push(hit);
  }
  const groups = new Map();
  for (const col of (catalog && catalog.collections) || []) {
    const key = collectionKeyOf(col);
    const meta = cfg.collections[key] || { visible: true, order: 50 };
    if (meta.visible === false) continue;
    const products = (col.products || []).map((p, i) => {
      const row = decorate({ ...p, url: p.slug ? productUrl(store, p.slug) : store });
      return row ? { ...row, _i: i } : null;
    }).filter(Boolean);
    products.sort((a, b) => a.sort - b.sort || a._i - b._i);
    if (!products.length) continue;
    if (!groups.has(key)) groups.set(key, { key, name: col.name, order: meta.order, products: [] });
    groups.get(key).products.push(...products);
    groups.get(key).order = meta.order;
  }
  const collections = [...groups.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  const printful = visible.filter((p) => p.printful).sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  const present = new Set(collections.map((c) => c.key));
  const later = ['OBST', 'MattDank3eyes'].filter((label, i) => !present.has(['obst', 'mattdank3eyes'][i]));
  return { featured, collections, printful, later };
}

function productUrl(storeUrl, slug) {
  try {
    const u = new URL(storeUrl);
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,160}$/.test(slug || '')) return u.toString();
    u.pathname = '/products/' + slug;
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch { return storeUrl; }
}

function createStoreRepo(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS store_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      config_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS store_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      version INTEGER NOT NULL,
      diff_json TEXT NOT NULL,
      config_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS store_audit_version ON store_audit(version);`);
  const getRow = db.prepare('SELECT version, config_json, updated_at FROM store_config WHERE id = 1');
  const put = db.prepare('INSERT INTO store_config (id, version, config_json, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version, config_json = excluded.config_json, updated_at = excluded.updated_at');
  const insAudit = db.prepare('INSERT INTO store_audit (ts, actor, action, version, diff_json, config_json) VALUES (?, ?, ?, ?, ?, ?)');
  const listAudit = db.prepare('SELECT id, ts, actor, action, version, diff_json FROM store_audit ORDER BY id DESC LIMIT ?');
  const byVersion = db.prepare('SELECT version, config_json, ts, actor, action FROM store_audit WHERE version = ? ORDER BY id DESC LIMIT 1');

  function read() {
    const row = getRow.get();
    if (!row) return null;
    try { return { version: row.version, updatedAt: row.updated_at, ...JSON.parse(row.config_json) }; }
    catch { return null; }
  }
  function write(config, { actor, action, prev }) {
    const version = ((prev && prev.version) || 0) + 1;
    const stored = { ...config };
    delete stored.version;
    delete stored.updatedAt;
    const diff = diffConfig(prev || defaults(), stored);
    const json = JSON.stringify(stored);
    const ts = Date.now();
    db.transaction(() => {
      put.run(version, json, ts);
      insAudit.run(ts, String(actor).slice(0, 80), String(action).slice(0, 40), version, JSON.stringify(diff).slice(0, 20000), json);
    })();
    return { version, updatedAt: ts, ...stored };
  }
  function save(input, meta) {
    const v = validate(input);
    if (v.error) return v;
    return { config: write(v.value, { ...meta, prev: read() }) };
  }
  function patchProduct(id, patch, meta) {
    const key = productKey(id);
    if (!key) return { error: 'bad product id' };
    const cur = read();
    const rest = cur ? (({ version, updatedAt, ...body }) => body)(cur) : defaults();
    const prev = rest.products[key] || { hidden: false, badge: '', sort: 0 };
    const row = { ...prev };
    if (patch && patch.hidden !== undefined) row.hidden = patch.hidden;
    if (patch && patch.badge !== undefined) row.badge = patch.badge;
    if (patch && patch.sort !== undefined) row.sort = patch.sort;
    return save({ ...rest, products: { ...rest.products, [key]: row } }, meta);
  }
  function revert(version, meta) {
    const n = Number(version);
    if (!Number.isInteger(n) || n < 1) return { error: 'bad version' };
    const row = byVersion.get(n);
    if (!row) return { error: 'version not found' };
    let snapshot;
    try { snapshot = JSON.parse(row.config_json); } catch { return { error: 'version not found' }; }
    return save(snapshot, { actor: meta.actor, action: 'revert' });
  }
  function audit(limit = 20) {
    const n = Math.min(50, Math.max(1, Number(limit) || 20));
    return listAudit.all(n).map((row) => ({
      id: row.id, ts: row.ts, actor: row.actor, action: row.action, version: row.version,
      diff: (() => { try { return JSON.parse(row.diff_json); } catch { return []; } })(),
    }));
  }
  return { read, save, patchProduct, revert, audit };
}

function tokenOk(presented, expected) {
  const exp = String(expected || '');
  const got = String(presented || '');
  const match = safeEqual(got, exp);
  return !!exp && match;
}

module.exports = {
  COLLECTION_KEYS, defaults, validate, diffConfig, applyCatalog, productUrl, createStoreRepo, tokenOk, plain, httpUrl, productKey,
};
