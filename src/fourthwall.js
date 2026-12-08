'use strict';
// Read-only Fourthwall Storefront API. Lists collections and products for /merch.
// The token is a query parameter on the server request only. This client never creates carts,
// checkouts, or orders, and never returns the token to callers.
const DEFAULT_BASE = 'https://storefront-api.fourthwall.com';
const CACHE_TTL_MS = 10 * 60 * 1000;
const PAGE_SIZE = 50;
const MAX_PAGES = 5;

const IMAGE_HOSTS = new Set(['fourthwall.com', 'cdn.fourthwall.com', 'storage.googleapis.com']);
const IMG_CSP = ['https://fourthwall.com', 'https://*.fourthwall.com', 'https://cdn.fourthwall.com', 'https://storage.googleapis.com'];

function imageUrl(raw, token) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  u.searchParams.delete('storefront_token');
  const host = u.hostname.toLowerCase();
  const labels = host.split('.').length;
  const fw = host === 'fourthwall.com' || (host.endsWith('.fourthwall.com') && labels <= 4);
  const gcs = host === 'storage.googleapis.com' && /fourthwall/i.test(u.pathname);
  if (!fw && !gcs && !IMAGE_HOSTS.has(host)) return '';
  if (host === 'storage.googleapis.com' && !gcs) return '';
  const out = u.toString();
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

  function normalizeProduct(item) {
    const name = cleanName(item && item.name);
    const slug = slugOk(item && item.slug) ? String(item.slug) : '';
    const id = String(item && item.id || slug || '').trim();
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,120}$/.test(id)) return null;
    if (!visibleProduct(item)) return null;
    return { id, slug, name, image: pickImage(item, key), price: formatPrice(item && item.variants) };
  }

  async function load() {
    const listed = await paged('/v1/collections');
    const named = listed.filter((c) => c && slugOk(c.slug) && String(c.slug).toLowerCase() !== 'all' && cleanName(c.name));
    const cols = named.length ? named : listed.filter((c) => c && slugOk(c.slug) && cleanName(c.name));
    const collections = [];
    let any = false;
    for (const col of cols.slice(0, 12)) {
      let products = [];
      try {
        const raw = await paged(`/v1/collections/${encodeURIComponent(col.slug)}/products`);
        products = raw.map(normalizeProduct).filter(Boolean).slice(0, 48);
        any = true;
      } catch { products = []; }
      if (products.length) collections.push({ id: String(col.id || col.slug), name: cleanName(col.name), slug: String(col.slug), products });
    }
    if (!any && named.length) throw Object.assign(new Error('fourthwall request failed'), { status: 0 });
    return collections;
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
