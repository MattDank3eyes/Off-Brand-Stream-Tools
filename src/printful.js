'use strict';
// Read-only Printful client. Lists sync products and product templates for the merch page.
// Never creates orders, never checks out, and never returns the API token to callers.
const DEFAULT_BASE = 'https://api.printful.com';
const CACHE_TTL_MS = 10 * 60 * 1000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 5;
const MAX_PRODUCTS = 48;
const MAX_PRICE_LOOKUPS = 24;
const LOOKUP_CONCURRENCY = 4;

// Hosts the merch page's CSP allows. Anything else is dropped so a bad API payload can't widen img-src.
const IMAGE_HOSTS = new Set([
  'files.cdn.printful.com',
  'files.printful.com',
  'printful-upload.s3.amazonaws.com',
  'printful-upload.s3-accelerate.amazonaws.com',
  'printful-upload.s3.us-east-1.amazonaws.com',
]);
const IMG_CSP = [
  'https://files.cdn.printful.com',
  'https://files.printful.com',
  'https://*.printful.com',
  'https://printful-upload.s3.amazonaws.com',
  'https://printful-upload.s3-accelerate.amazonaws.com',
  'https://printful-upload.s3.us-east-1.amazonaws.com',
];

function imageUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  const host = u.hostname.toLowerCase();
  // CSP `https://*.printful.com` matches one label (files.printful.com). Deeper hosts need an explicit entry.
  const labels = host.split('.').length;
  const printfulOk = host.endsWith('.printful.com') && (labels === 3 || IMAGE_HOSTS.has(host));
  if (!printfulOk && !IMAGE_HOSTS.has(host)) return '';
  return u.toString();
}

function cleanName(raw) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim();
  return name ? name.slice(0, 120) : '';
}

function moneyNumber(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 1000000 ? n : NaN;
}

function formatMoney(amount, currency) {
  const cur = String(currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) return '';
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(amount); }
  catch { return ''; }
}

function formatPrice(variants) {
  const priced = [];
  for (const v of variants) {
    if (!v || v.is_ignored) continue;
    const amount = moneyNumber(v.retail_price);
    if (Number.isNaN(amount)) continue;
    const currency = String(v.currency || 'USD').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) continue;
    priced.push({ amount, currency });
  }
  if (!priced.length) return '';
  const currency = priced[0].currency;
  const same = priced.filter((p) => p.currency === currency);
  let min = same[0].amount;
  let max = same[0].amount;
  for (const p of same) { if (p.amount < min) min = p.amount; if (p.amount > max) max = p.amount; }
  const label = formatMoney(min, currency);
  if (!label) return '';
  return max - min > 0.001 ? `From ${label}` : label;
}

function itemsOf(data) {
  const result = data && data.result;
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.items)) return result.items;
  return [];
}

function safeProductId(id) {
  const s = String(id == null ? '' : id);
  return /^[0-9]{1,18}$/.test(s) ? s : '';
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

function createPrintfulClient({ token = '', storeId = '', fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = CACHE_TTL_MS, base = DEFAULT_BASE } = {}) {
  const key = String(token || '').trim();
  const store = String(storeId || '').trim();
  const clock = typeof now === 'function' ? now : () => Date.now();
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : CACHE_TTL_MS;
  const root = String(base || DEFAULT_BASE).replace(/\/+$/, '');
  let cache = null;
  let pending = null;

  function headers() {
    const h = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    if (store) h['X-PF-Store-Id'] = store;
    return h;
  }

  async function getJson(pathAndQuery) {
    const url = new URL(pathAndQuery, root + '/');
    if (url.origin !== new URL(root).origin) throw Object.assign(new Error('printful request failed'), { status: 0 });
    let res;
    try {
      res = await fetchImpl(url.toString(), { method: 'GET', headers: headers(), redirect: 'manual', signal: AbortSignal.timeout(8000) });
    } catch {
      throw Object.assign(new Error('printful request failed'), { status: 0 });
    }
    if (!res || res.ok !== true || (res.status >= 300 && res.status < 400)) {
      if (res && typeof res.text === 'function') { try { await res.text(); } catch { /* drop the body */ } }
      throw Object.assign(new Error('printful request failed'), { status: res && res.status || 0 });
    }
    let data;
    try { data = await res.json(); } catch { throw Object.assign(new Error('printful request failed'), { status: res.status || 0 }); }
    if (data && typeof data.code === 'number' && data.code >= 400) throw Object.assign(new Error('printful request failed'), { status: data.code });
    return data;
  }

  async function fetchAll(path) {
    const out = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await getJson(`${path}?limit=${PAGE_LIMIT}&offset=${offset}`);
      const batch = itemsOf(data);
      out.push(...batch);
      const total = data && data.paging ? Number(data.paging.total) : NaN;
      offset += PAGE_LIMIT;
      if (!batch.length || !Number.isFinite(total) || offset >= total || out.length >= MAX_PRODUCTS) break;
    }
    return out;
  }

  function fromTemplate(item) {
    const name = cleanName(item && (item.title || item.name));
    if (!name) return null;
    return {
      id: `template:${safeProductId(item.id) || cleanName(item.id) || name}`,
      source: 'template',
      name,
      image: imageUrl(item.mockup_file_url || item.mockup_url || ''),
      price: '',
    };
  }

  function fromSync(item, price) {
    const name = cleanName(item && item.name);
    if (!name) return null;
    return {
      id: `sync:${safeProductId(item.id) || name}`,
      source: 'sync',
      name,
      image: imageUrl(item.thumbnail_url || ''),
      price: price || '',
    };
  }

  function prefer(prev, next) {
    const score = (p) => (p.price ? 4 : 0) + (p.image ? 2 : 0) + (p.source === 'sync' ? 1 : 0);
    return score(next) > score(prev) ? next : prev;
  }

  async function load() {
    const [syncRes, templateRes] = await Promise.all([
      fetchAll('/sync/products').then((items) => ({ ok: true, items })).catch(() => ({ ok: false, items: [] })),
      fetchAll('/product-templates').then((items) => ({ ok: true, items })).catch(() => ({ ok: false, items: [] })),
    ]);
    if (!syncRes.ok && !templateRes.ok) throw Object.assign(new Error('printful request failed'), { status: 0 });

    const syncItems = syncRes.items.filter((item) => item && !item.is_ignored && cleanName(item.name)).slice(0, MAX_PRICE_LOOKUPS);
    const priced = syncRes.ok ? await mapPool(syncItems, LOOKUP_CONCURRENCY, async (item) => {
      const id = safeProductId(item.id);
      if (!id) return fromSync(item, '');
      try {
        const data = await getJson(`/sync/products/${id}`);
        const variants = (data && data.result && data.result.sync_variants) || [];
        return fromSync(item, formatPrice(variants));
      } catch {
        return fromSync(item, '');
      }
    }) : [];

    const order = [];
    const byName = new Map();
    const add = (product) => {
      if (!product || !product.name) return;
      const k = product.name.toLowerCase();
      if (!byName.has(k)) order.push(k);
      byName.set(k, byName.has(k) ? prefer(byName.get(k), product) : product);
    };
    if (templateRes.ok) for (const item of templateRes.items) add(fromTemplate(item));
    for (const product of priced) add(product);
    return order.map((k) => byName.get(k)).filter(Boolean).slice(0, MAX_PRODUCTS).map(({ id, name, image, price }) => ({
      id, name, price, image: image && !image.includes(key) ? image : '',
    }));
  }

  async function listProducts() {
    if (!key) return { ok: false, reason: 'missing_token', products: [] };
    if (cache && clock() - cache.at < ttl) return { ok: true, cached: true, products: cache.products };
    if (!pending) {
      pending = load().then((products) => {
        cache = { at: clock(), products };
        return { ok: true, cached: false, products };
      }).catch(() => ({ ok: false, reason: 'api_error', products: [] })).finally(() => { pending = null; });
    }
    return pending;
  }

  return { listProducts };
}

module.exports = { createPrintfulClient, imageUrl, CACHE_TTL_MS, IMG_CSP, DEFAULT_BASE };
