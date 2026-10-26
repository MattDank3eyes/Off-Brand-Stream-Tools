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

function normalize(pb) {
  const o = pb && typeof pb === 'object' ? pb : {};
  return {
    kind: ['pattern', 'image', 'solid'].includes(o.kind) ? o.kind : 'pattern',
    pattern: Object.prototype.hasOwnProperty.call(PATTERNS, o.pattern) ? o.pattern : 'grid',
    color: COLOR_RE.test(o.color || '') ? o.color.toLowerCase() : DEFAULT_BG,
    scrim: Object.prototype.hasOwnProperty.call(SCRIMS, o.scrim) ? o.scrim : 'medium',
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
  return { value: { page_bg: { kind, pattern, color, scrim }, accent } };
}

function themeCss(p) {
  const accent = COLOR_RE.test(p.accent || '') ? p.accent : '#53fc18';
  const b = normalize(p.page_bg);
  let css = `:root{--accent:${accent};--bg:${b.color};--bg2:color-mix(in srgb, ${b.color} 88%, #fff 4%);}\nbody.tip-page{background:${b.color};}\n`;
  if (b.kind === 'image' && p.bg_media && /^[A-Za-z0-9_-]{16,64}$/.test(p.bg_media)) {
    const a = SCRIMS[b.scrim];
    css += `.grid-bg{position:fixed;background-image:linear-gradient(rgba(10,11,16,${a}), rgba(10,11,16,${Math.min(0.95, a + 0.12)})), url("/media/${p.bg_media}");background-size:cover;background-position:center;-webkit-mask-image:none;mask-image:none;}\n`;
  } else if (b.kind === 'solid') css += '.grid-bg{background-image:none;}\n';
  else css += `.grid-bg{${PATTERNS[b.pattern].css}}\n`;
  return css;
}

module.exports = { PATTERNS, PRESETS, SCRIMS, DEFAULT_BG, normalize, validateAppearance, themeCss, luminance };
