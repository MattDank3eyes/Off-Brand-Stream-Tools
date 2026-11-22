'use strict';
// Small HTTP helpers (no framework).
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // The overlay URL / webhook URL contain bearer tokens: never leak them via Referer.
  'Referrer-Policy': 'same-origin',   // NOT no-referrer: with it Chrome sends "Origin: null" on same-origin form POSTs and every CSRF check fails
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

// OBSTcut at /editor only. Every other response keeps SECURITY_HEADERS (and any page-specific csp() override).
// Timeline clip positions are inline style attributes, so style-src-attr allows those and style-src stays 'self'.
const EDITOR_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src blob: 'self'; " +
    "style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; " +
    "font-src 'self'; connect-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

// Page-specific CSP: same strict base, plus extra sources (GIPHY for pickers/overlay, payment hosts for redirects).
function csp({ img = [], media = [], connect = [], form = [], frame = [] } = {}) {
  const j = (a) => (a.length ? ' ' + a.join(' ') : '');
  return { 'Content-Security-Policy': `default-src 'self'; img-src 'self' data:${j(img)}; media-src 'self'${j(media)}; style-src 'self'; script-src 'self'; ` +
    `connect-src 'self'${j(connect)}; ${frame.length ? `frame-src${j(frame)}; ` : ''}object-src 'none'; base-uri 'none'; form-action 'self'${j(form)}; frame-ancestors 'none'` };
}
// GIPHY: API calls from the browser to api.giphy.com, media straight from media*.giphy.com (never proxied).
const GIPHY_CSP = { img: ['https://*.giphy.com'], media: ['https://*.giphy.com'], connect: ['https://api.giphy.com'] };

function clientIp(req, trustProxy) {
  if (trustProxy === 'x-real-ip') {
    // Edge that OVERWRITES X-Real-IP with the connecting client (Railway). Its X-Forwarded-For can carry extra hops.
    const rip = String(req.headers['x-real-ip'] || '').split(',')[0].trim();
    if (rip) return rip.slice(0, 64);
  } else if (trustProxy) {
    // One trusted reverse proxy that APPENDS the peer address: the rightmost entry is the real client.
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1].slice(0, 64);
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}
function isHttps(req, cfg) {
  if (req.socket && req.socket.encrypted) return true;
  if (cfg.publicUrl && cfg.publicUrl.startsWith('https:')) return true;
  return !!cfg.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}
function requestHost(req, cfg) {
  if (cfg.publicUrl) { try { return new URL(cfg.publicUrl).host; } catch { /* fall through */ } }
  const fwd = cfg.trustProxy ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : '';
  return fwd || req.headers.host || '';
}
function baseUrl(req, cfg) {
  if (cfg.publicUrl) return cfg.publicUrl;
  return `${isHttps(req, cfg) ? 'https' : 'http'}://${requestHost(req, cfg)}`;
}

function addCookie(res, cookie) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : [cookie]);
}
function parseCookies(req) {
  if (req._cookies) return req._cookies;
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(); const v = part.slice(i + 1).trim();
    if (k && !(k in out)) out[k] = v;
  }
  return (req._cookies = out);
}
function cookieString(name, value, { maxAge, secure } = {}) {
  let s = `${name}=${value}; Path=/; HttpOnly; SameSite=Lax`;
  if (maxAge !== undefined) s += `; Max-Age=${Math.floor(maxAge)}`;
  if (secure) s += '; Secure';
  return s;
}

function send(res, code, body, headers = {}) {
  const h = { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers };
  if (res._hsts) h['Strict-Transport-Security'] = 'max-age=31536000';
  res.writeHead(code, h);
  res.end(body);
}
const json = (res, code, obj, headers) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
const html = (res, code, body, headers) => send(res, code, require('./build').versionAssets(body), { 'Content-Type': 'text/html; charset=utf-8', ...headers });
const redirect = (res, location, code = 303) => send(res, code, '', { Location: location });

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, max = 10 * 1024) {
  const raw = await readRaw(req, max);
  try { const v = JSON.parse(raw.toString('utf8') || '{}'); return v && typeof v === 'object' ? v : {}; }
  catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}
async function readForm(req, max = 16 * 1024) {
  const raw = await readRaw(req, max);
  const out = Object.create(null); let n = 0;
  for (const [k, v] of new URLSearchParams(raw.toString('utf8'))) { if (++n > 50) break; out[k] = v; }
  return out;
}
const contentTypeIs = (req, t) => String(req.headers['content-type'] || '').toLowerCase().startsWith(t);

module.exports = { csp, GIPHY_CSP, SECURITY_HEADERS, EDITOR_HEADERS, clientIp, isHttps, requestHost, baseUrl, addCookie, parseCookies, cookieString, send, json, html, redirect, readRaw, readJson, readForm, contentTypeIs };
