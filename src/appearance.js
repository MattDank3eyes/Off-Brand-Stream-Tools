'use strict';
// Tip / profile page appearance: background (built-in pattern, uploaded image or plain color), page color and accent.
// Rendered as /tip/<user>/theme.css (style-src 'self': no inline styles, CSP unchanged). Only validated values reach CSS.
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const L = 'rgba(255,255,255,.05)';
const PATTERNS = {
  grid: { label: 'Grid', css: `background-image:linear-gradient(${L} 1px, transparent 1px), linear-gradient(90deg, ${L} 1px, transparent 1px); background-size:40px 40px;` },
  dots: { label: 'Dots', css: 'background-image:radial-gradient(rgba(255,255,255,.09) 1.2px, transparent 1.6px); background-size:22px 22px;' },
  diagonal: { label: 'Diagonal', css: 'background-image:repeating-linear-gradient(45deg, rgba(255,255,255,.04) 0 2px, transparent 2px 18px);' },
  plus: { label: 'Crosses', css: `background-image:linear-gradient(${L} 2px, transparent 2px), linear-gradient(90deg, ${L} 2px, transparent 2px); background-size:56px 56px; background-position:-27px -27px;` },
  waves: { label: 'Waves', css: 'background-image:radial-gradient(circle at 100% 50%, transparent 20%, rgba(255,255,255,.045) 21%, rgba(255,255,255,.045) 34%, transparent 35%, transparent), radial-gradient(circle at 0% 50%, transparent 20%, rgba(255,255,255,.045) 21%, rgba(255,255,255,.045) 34%, transparent 35%, transparent); background-size:60px 40px;' },
  aurora: { label: 'Aurora', css: 'background-image:radial-gradient(40% 35% at 15% 10%, color-mix(in srgb, var(--accent) 28%, transparent), transparent 70%), radial-gradient(35% 30% at 85% 15%, rgba(124,92,255,.28), transparent 70%), radial-gradient(45% 40% at 50% 100%, rgba(0,180,255,.16), transparent 70%); background-size:100% 100%; background-repeat:no-repeat; -webkit-mask-image:none; mask-image:none;' },
  none: { label: 'Plain', css: 'background-image:none;' },
};
const SCRIMS = { light: 0.45, medium: 0.65, strong: 0.82 };
// accent / page color presets (all keep light text readable)
const PRESETS = [
  { id: 'brand', label: 'Off-Brand green', accent: '#53fc18', bg: '#13141c' },
  { id: 'violet', label: 'Violet', accent: '#9b7bff', bg: '#120f1f' },
  { id: 'ocean', label: 'Ocean', accent: '#22c7ff', bg: '#0b1520' },
  { id: 'sunset', label: 'Sunset', accent: '#ff8a3d', bg: '#1a110d' },
  { id: 'rose', label: 'Rose', accent: '#ff4f8b', bg: '#1a0e15' },
  { id: 'gold', label: 'Gold', accent: '#ffd54a', bg: '#16140c' },
  { id: 'mono', label: 'Mono', accent: '#e6e8ee', bg: '#111215' },
];
const DEFAULT_BG = '#13141c';

// relative luminance (WCAG); page colors must stay dark so the light text keeps >= 7:1 contrast
function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

const pct = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : d; };
const zoomOf = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(100, Math.min(300, Math.round(n))) : 100; };
function normalize(pb) {
  const o = pb && typeof pb === 'object' ? pb : {};
  return {
    kind: ['pattern', 'image', 'solid'].includes(o.kind) ? o.kind : 'pattern',
    pattern: Object.prototype.hasOwnProperty.call(PATTERNS, o.pattern) ? o.pattern : 'grid',
    color: COLOR_RE.test(o.color || '') ? o.color.toLowerCase() : DEFAULT_BG,
    scrim: Object.prototype.hasOwnProperty.call(SCRIMS, o.scrim) ? o.scrim : 'medium',
    fx: pct(o.fx, 50), fy: pct(o.fy, 50), zoom: zoomOf(o.zoom),           // page image focal point (%) + zoom (100-300 %)
    cards: o.cards === 'solid' ? 'solid' : 'glass',                        // glass = background shows through cards
    bfx: pct(o.bfx, 50), bfy: pct(o.bfy, 50), bzoom: zoomOf(o.bzoom),     // banner image focal point + zoom
    banner: o.banner === 'subtle' ? 'subtle' : 'full',
  };
}

// form -> { value: { page_bg, accent } } | { error }
function validateAppearance(f, { hasImage }) {
  const kind = String(f.bg_kind || 'pattern');
  if (!['pattern', 'image', 'solid'].includes(kind)) return { error: 'Unknown background type.' };
  if (kind === 'image' && !hasImage) return { error: 'Upload a background image first (or pick a pattern).' };
  const pattern = String(f.bg_pattern || 'grid');
  if (!Object.prototype.hasOwnProperty.call(PATTERNS, pattern)) return { error: 'Unknown background pattern.' };
  const color = String(f.bg_color || DEFAULT_BG).toLowerCase();
  if (!COLOR_RE.test(color)) return { error: 'Page color must be #rrggbb.' };
  if (luminance(color) > 0.06) return { error: 'That page color is too light: text would be hard to read. Pick a darker color.' };
  const accent = String(f.accent || '').toLowerCase();
  if (!COLOR_RE.test(accent)) return { error: 'Accent color must be #rrggbb.' };
  if (luminance(accent) < 0.08) return { error: 'That accent color is too dark to see on a dark page. Pick a brighter color.' };
  const scrim = String(f.bg_scrim || 'medium');
  if (!Object.prototype.hasOwnProperty.call(SCRIMS, scrim)) return { error: 'Unknown overlay strength.' };
  for (const [k, lo, hi] of [['bg_fx', 0, 100], ['bg_fy', 0, 100], ['bg_zoom', 100, 300], ['ban_fx', 0, 100], ['ban_fy', 0, 100], ['ban_zoom', 100, 300]]) {
    if (f[k] === undefined || f[k] === '') continue;
    const n = Number(f[k]); if (!Number.isFinite(n) || n < lo || n > hi) return { error: 'Focus and zoom must be within range.' };
  }
  if (f.bg_cards !== undefined && !['glass', 'solid'].includes(String(f.bg_cards))) return { error: 'Unknown card style.' };
  if (f.ban_style !== undefined && !['full', 'subtle'].includes(String(f.ban_style))) return { error: 'Unknown banner style.' };
  const n = normalize({ kind, pattern, color, scrim, fx: f.bg_fx, fy: f.bg_fy, zoom: f.bg_zoom, cards: f.bg_cards, bfx: f.ban_fx, bfy: f.ban_fy, bzoom: f.ban_zoom, banner: f.ban_style });
  return { value: { page_bg: n, accent } };
}

// Custom backgrounds apply on desktop widths only (DESKTOP_MIN px): inside a media query, so phones keep the default
// clean background and never download the uploaded image. The accent colour applies everywhere.
const DESKTOP_MIN = 1024;
function themeCss(p) {
  const accent = COLOR_RE.test(p.accent || '') ? p.accent : '#53fc18';
  const b = normalize(p.page_bg);
  let bg = `:root{--bg:${b.color};--bg2:color-mix(in srgb, ${b.color} 88%, #fff 4%);}\nbody.tip-page{background:${b.color};}\n`;
  if (b.kind === 'image' && p.bg_media && /^[A-Za-z0-9_-]{16,64}$/.test(p.bg_media)) {
    const a = SCRIMS[b.scrim];
    bg += `.grid-bg{position:fixed;background-image:linear-gradient(rgba(10,11,16,${a}), rgba(10,11,16,${Math.min(0.95, a + 0.12)})), url("/media/${p.bg_media}");background-size:cover;background-position:${b.fx}% ${b.fy}%;-webkit-mask-image:none;mask-image:none;${b.zoom > 100 ? `transform:scale(${b.zoom / 100});transform-origin:${b.fx}% ${b.fy}%;` : ''}}\n`;
  } else if (b.kind === 'solid') bg += '.grid-bg{background-image:none;}\n';
  else bg += `.grid-bg{${PATTERNS[b.pattern].css}}\n`;
  // page-level only: cards get an opaque surface so the background never shows through them
  if (b.cards === 'solid') bg += `.card,.panel,.head,.head.has-banner{background:color-mix(in srgb, ${b.color} 70%, #1a1d27);backdrop-filter:none;-webkit-backdrop-filter:none;}\n`;
  // banner (own upload, all screen sizes): focal point + zoom; "full" shows it clearly behind a readability gradient
  let ban = `.head-banner img,.off-art.has-banner img{object-fit:cover;object-position:${b.bfx}% ${b.bfy}%;${b.bzoom > 100 ? `transform:scale(${b.bzoom / 100});transform-origin:${b.bfx}% ${b.bfy}%;` : ''}}\n`;
  if (b.banner === 'full') ban += '.head-banner img{opacity:1;filter:none;}\n.head-banner::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg, rgba(12,13,19,.88) 0%, rgba(12,13,19,.6) 45%, rgba(12,13,19,.25) 100%);}\n.head.has-banner{background:#12141b;}\n';
  return `:root{--accent:${accent};}\n${ban}@media (min-width:${DESKTOP_MIN}px){\n${bg}}\n`;
}

module.exports = { DESKTOP_MIN, PATTERNS, PRESETS, SCRIMS, DEFAULT_BG, normalize, validateAppearance, themeCss, luminance };
