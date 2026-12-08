'use strict';
// Read-only Fourthwall Storefront API. Lists collections and products for /merch.
// The token is a query parameter on the server request only. This client never creates carts,
// checkouts, or orders, and never returns the token to callers.
const DEFAULT_BASE = 'https://storefront-api.fourthwall.com';
const CACHE_TTL_MS = 10 * 60 * 1000;
const PAGE_SIZE = 50;
const MAX_PAGES = 5;

// Product photos are signed imgproxy URLs. A plain GET of those URLs returns the image;
// changing the signature or the signed options returns 400. Referer and User-Agent do not.
const IMG_CSP = ['https://fourthwall.com', 'https://*.fourthwall.com', 'https://cdn.fourthwall.com', 'https://imgproxy.fourthwall.dev', 'https://storage.googleapis.com'];

function imageHostOk(host, pathname) {
  if (host === 'imgproxy.fourthwall.dev') return true;
  const labels = host.split('.').length;
  if (host === 'fourthwall.com' || (host.endsWith('.fourthwall.com') && labels <= 4)) return true;
  return host === 'storage.googleapis.com' && /fourthwall/i.test(pathname);
}

function imageUrl(raw, token) {
  const original = String(raw || '').trim();
  let u;
  try { u = new URL(original); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  const host = u.hostname.toLowerCase();
  if (!imageHostOk(host, u.pathname)) return '';
  // Keep the signed path byte-for-byte. Rebuilding the URL can change encoding and fail the signature.
  let out = original;
  if (/[?&]storefront_token=/.test(out)) {
    u.searchParams.delete('storefront_token');
    out = u.toString();
  }
  if (token && out.includes(token)) return '';
  return out;
}

function cleanName(raw) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim();
  return name ? name.slice(0, 120) : '';
}

function formatMoney(amount, currency) {
  const n = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) return '';
  const cur = String(currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) return '';
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(n); }
  catch { return ''; }
}

function formatPrice(variants) {
  const priced = [];
  for (const v of variants || []) {
    const unit = v && v.unitPrice;
    if (!unit) continue;
    const label = formatMoney(unit.value, unit.currency);
    if (!label) continue;
    priced.push({ n: Number(unit.value), label, currency: String(unit.currency || 'USD').toUpperCase() });
  }
  if (!priced.length) return '';
  const currency = priced[0].currency;
  const same = priced.filter((p) => p.currency === currency);
  let min = same[0];
  let max = same[0].n;
  for (const p of same) { if (p.n < min.n) min = p; if (p.n > max) max = p.n; }
  return max - min.n > 0.001 ? `From ${min.label}` : min.label;
}

function slugOk(slug) {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,160}$/.test(String(slug || ''));
}

function visibleProduct(item) {
  const state = String(item && item.state && item.state.type || '').toUpperCase();
  const access = String(item && item.access && item.access.type || '').toUpperCase();
  if (access === 'ARCHIVED' || access === 'HIDDEN') return false;
  if (state === 'HIDDEN' || state === 'ARCHIVED') return false;
  return true;
}

function pickImage(item, token) {
  const candidates = [];
  const push = (img) => { if (img) { candidates.push(img.transformedUrl, img.url); } };
  push(item && item.thumbnailImage);
  for (const img of (item && item.images) || []) push(img);
  for (const v of (item && item.variants) || []) {
    push(v && v.thumbnailImage);
    for (const img of (v && v.images) || []) push(img);
  }
  for (const raw of candidates) {
    const url = imageUrl(raw, token);
    if (url) return url;
  }
  return '';
}

function createFourthwallClient({ token = '', fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = CACHE_TTL_MS, base = DEFAULT_BASE } = {}) {
  const key = String(token || '').trim();
  const clock = typeof now === 'function' ? now : () => Date.now();
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : CACHE_TTL_MS;
  const root = String(base || DEFAULT_BASE).replace(/\/+$/, '');
  let cache = null;
  let pending = null;

  async function getJson(path, params) {
    const url = new URL(path, root + '/');
    if (url.origin !== new URL(root).origin) throw Object.assign(new Error('fourthwall request failed'), { status: 0 });
    for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, String(v));
    url.searchParams.set('storefront_token', key);
    let res;
    try {
      res = await fetchImpl(url.toString(), { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    } catch {
      throw Object.assign(new Error('fourthwall request failed'), { status: 0 });
    }
    if (!res || res.ok !== true || (res.status >= 300 && res.status < 400)) {
      if (res && typeof res.text === 'function') { try { await res.text(); } catch { /* drop */ } }
      throw Object.assign(new Error('fourthwall request failed'), { status: res && res.status || 0 });
    }
    let data;
    try { data = await res.json(); } catch { throw Object.assign(new Error('fourthwall request failed'), { status: res.status || 0 }); }
    return data;
  }

  async function paged(path) {
    const out = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await getJson(path, { page, size: PAGE_SIZE });
      const batch = Array.isArray(data && data.results) ? data.results : [];
      out.push(...batch);
      if (!data || !data.paging || !data.paging.hasNextPage || !batch.length) break;
    }
    return out;
  }

  function tagsOf(item) {
    const raw = item && (item.tags || item.tag);
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const out = [];
    for (const t of list) {
      const s = cleanName(typeof t === 'string' ? t : (t && (t.name || t.slug || t.label)));
      if (s && !/[<>]/.test(s)) out.push(s);
    }
    return out.slice(0, 8);
  }

  function normalizeProduct(item) {
    const name = cleanName(item && item.name);
    const slug = slugOk(item && item.slug) ? String(item.slug) : '';
    const id = String(item && item.id || slug || '').trim();
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,120}$/.test(id)) return null;
    if (!visibleProduct(item)) return null;
    return { id, slug, name, image: pickImage(item, key), price: formatPrice(item && item.variants), tags: tagsOf(item) };
  }

  // `all` is the whole catalog. Named collections on this shop can exist and still be empty,
  // so products are grouped from `all` by tag, name, or slug (Shardscape, OBST, MattDank3eyes).
  function groupFromAll(products, named) {
    const brands = [
      { key: 'shardscape', label: 'Shardscape' },
      { key: 'obst', label: 'OBST' },
      { key: 'mattdank3eyes', label: 'MattDank3eyes' },
    ];
    const fold = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const groups = new Map();
    const order = [];
    const add = (meta, product) => {
      if (!groups.has(meta.key)) {
        groups.set(meta.key, { id: String(meta.id || meta.key), name: meta.name, slug: meta.slug, products: [] });
        order.push(meta.key);
      }
      const { tags, ...pub } = product;
      void tags;
      groups.get(meta.key).products.push(pub);
    };
    for (const product of products) {
      const blob = fold([product.name, product.slug, ...(product.tags || [])].join(' '));
      let meta = null;
      for (const col of named) {
        const slug = fold(col.slug);
        const name = fold(col.name);
        if ((slug.length >= 3 && blob.includes(slug)) || (name.length >= 3 && blob.includes(name))) {
          meta = { key: String(col.slug).toLowerCase(), id: col.id || col.slug, name: cleanName(col.name), slug: String(col.slug) };
          break;
        }
      }
      if (!meta) {
        for (const brand of brands) {
          if (blob.includes(brand.key)) { meta = { key: brand.key, id: brand.key, name: brand.label, slug: brand.key }; break; }
        }
      }
      if (!meta && product.tags && product.tags[0]) {
        const tag = product.tags[0];
        const key = fold(tag) || 'shop';
        meta = { key, id: key, name: tag, slug: key };
      }
      if (!meta) meta = { key: 'shop', id: 'shop', name: 'Shop', slug: 'shop' };
      add(meta, product);
    }
    return order.map((k) => groups.get(k)).filter((g) => g && g.products.length && g.slug.toLowerCase() !== 'all');
  }

  async function load() {
    const listed = await paged('/v1/collections');
    const usable = listed.filter((c) => c && slugOk(c.slug) && cleanName(c.name));
    const named = usable.filter((c) => String(c.slug).toLowerCase() !== 'all');
    const allCol = usable.find((c) => String(c.slug).toLowerCase() === 'all');
    const collections = [];
    let okCount = 0;
    let errCount = 0;
    async function readProducts(slug) {
      try {
        const raw = await paged(`/v1/collections/${encodeURIComponent(slug)}/products`);
        okCount++;
        return raw.map(normalizeProduct).filter(Boolean).slice(0, 48);
      } catch {
        errCount++;
        return null;
      }
    }
    for (const col of named.slice(0, 12)) {
      const products = await readProducts(col.slug);
      if (!products || !products.length) continue;
      collections.push({
        id: String(col.id || col.slug), name: cleanName(col.name), slug: String(col.slug),
        products: products.map(({ tags, ...p }) => p),
      });
    }
    // Every named collection was empty (or missing). The real products live on `all`.
    if (!collections.length) {
      const products = await readProducts(allCol ? allCol.slug : 'all');
      if (products && products.length) collections.push(...groupFromAll(products, named));
    }
    if (!okCount && errCount) throw Object.assign(new Error('fourthwall request failed'), { status: 0 });
    return collections.filter((c) => c.products.length && String(c.slug).toLowerCase() !== 'all');
  }

  async function listCollections() {
    if (!key) return { ok: false, reason: 'missing_token', collections: [] };
    if (cache && clock() - cache.at < ttl) return { ok: true, cached: true, collections: cache.collections };
    if (!pending) {
      pending = load().then((collections) => {
        cache = { at: clock(), collections };
        return { ok: true, cached: false, collections };
      }).catch(() => ({ ok: false, reason: 'api_error', collections: [] })).finally(() => { pending = null; });
    }
    return pending;
  }

  return { listCollections };
}

module.exports = { createFourthwallClient, imageUrl, CACHE_TTL_MS, IMG_CSP, DEFAULT_BASE, slugOk };
