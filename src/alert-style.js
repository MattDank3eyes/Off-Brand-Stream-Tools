'use strict';
// Per-streamer alert style (Alerts tab > Alert style): theme preset, animation, duration, sound (built-in synth or an
// uploaded sound) and amount tiers (tip >= X uses another theme/sound/animation and a bigger card). Custom alert rules
// still win over this; it styles every alert without a matching rule. Stored as profiles.alert_style (JSON).
const THEMES = {
  neon: 'Neon', glass: 'Glass', sunset: 'Sunset', cyber: 'Cyber', royal: 'Royal', fire: 'Fire', minimal: 'Minimal',
};
const ANIMATIONS = { slide: 'Slide down', pop: 'Pop', fade: 'Fade', bounce: 'Bounce', zoom: 'Zoom', rise: 'Rise up' };
const SOUNDS = { none: 'No sound', chime: 'Chime', coin: 'Coin', levelup: 'Level up', fanfare: 'Fanfare', bell: 'Bell', whoosh: 'Whoosh' };
// alert visual (GIF / image / short video): built-in animated library, or one of the streamer's uploads (kind image)
const VISUALS = { none: 'No visual', 'lib:confetti': 'Confetti', 'lib:coins': 'Coin shower', 'lib:money': 'Money rain', 'lib:hearts': 'Hearts', 'lib:sparkles': 'Sparkles', 'lib:fireworks': 'Fireworks' };
// donation alert types that can each get their own visual + sound (amount tiers still apply on top)
const DON_TYPES = { tip: 'Tips (Stripe / PayPal)', rant: 'Rumble Rants', superchat: 'YouTube Super Chats', kicks: 'Kick KICKs', bits: 'Twitch Bits' };
const donType = (ev) => { const t = ev.event_type || 'tip'; if (t === 'rant' || t === 'kicks') return t; if (t !== 'tip') return null; if (ev.bits) return 'bits'; if (ev.platform === 'youtube') return 'superchat'; return 'tip'; };
const SIZES = { normal: 'Normal', big: 'Big', huge: 'Huge' };
const MAX_TIERS = 5;
const MEDIA_RE = /^[A-Za-z0-9_-]{16,64}$/;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const DEFAULT = { theme: 'neon', animation: 'slide', duration_ms: 6000, sound: 'none', visual: 'none', volume: 80, tiers: [], types: {} };

function normalize(st) {
  const o = st && typeof st === 'object' ? st : {};
  const snd = (s) => (typeof s === 'string' && (has(SOUNDS, s) || (s.startsWith('media:') && MEDIA_RE.test(s.slice(6)))) ? s : 'none');
  const vis = (s, inherit) => (typeof s === 'string' && (has(VISUALS, s) || (s.startsWith('media:') && MEDIA_RE.test(s.slice(6)))) ? s : inherit ? '' : 'none');
  const inh = (fn, v) => (v === '' || v === undefined || v === null ? '' : fn(v));
  const types = {};
  if (o.types && typeof o.types === 'object') for (const k of Object.keys(DON_TYPES)) { const t = o.types[k]; if (t && typeof t === 'object') { const v = { visual: inh((x) => vis(x, true), t.visual), sound: inh(snd, t.sound) }; if (v.visual || v.sound) types[k] = v; } }
  return {
    theme: has(THEMES, o.theme) ? o.theme : DEFAULT.theme,
    animation: has(ANIMATIONS, o.animation) ? o.animation : DEFAULT.animation,
    duration_ms: Number.isInteger(o.duration_ms) && o.duration_ms >= 2000 && o.duration_ms <= 30000 ? o.duration_ms : DEFAULT.duration_ms,
    sound: o.sound === undefined ? DEFAULT.sound : snd(o.sound),
    visual: o.visual === undefined ? DEFAULT.visual : vis(o.visual),
    types,
    volume: Number.isInteger(o.volume) && o.volume >= 0 && o.volume <= 100 ? o.volume : DEFAULT.volume,
    tiers: (Array.isArray(o.tiers) ? o.tiers : []).slice(0, MAX_TIERS).filter((t) => t && Number(t.min) > 0).map((t) => ({
      min: Math.round(Number(t.min) * 100) / 100, theme: has(THEMES, t.theme) ? t.theme : 'neon', animation: has(ANIMATIONS, t.animation) ? t.animation : 'pop',
      sound: snd(t.sound), visual: inh((x) => vis(x, true), t.visual), size: has(SIZES, t.size) ? t.size : 'big',
      duration_ms: Number.isInteger(t.duration_ms) && t.duration_ms >= 2000 && t.duration_ms <= 30000 ? t.duration_ms : null,
    })).sort((a, b) => a.min - b.min),
  };
}

// form -> { value } | { error }. Tier fields: tier_min_<i>, tier_theme_<i>, tier_animation_<i>, tier_sound_<i>, tier_size_<i>, tier_duration_<i>
function validateStyle(f, { ownsSound, ownsImage = () => false }) {
  const pick = (v, set, what) => { const s = String(v || ''); if (!has(set, s)) throw new Error(`Unknown ${what}.`); return s; };
  const sound = (v) => {
    const s = String(v || 'none');
    if (has(SOUNDS, s)) return s;
    if (s.startsWith('media:') && MEDIA_RE.test(s.slice(6)) && ownsSound(s.slice(6))) return s;
    throw new Error('Sound not found; pick a built-in sound or upload one again.');
  };
  const visual = (v, inherit) => {
    const s = String(v === undefined ? (inherit ? '' : 'none') : v);
    if (inherit && s === '') return '';
    if (has(VISUALS, s)) return s;
    if (s.startsWith('media:') && MEDIA_RE.test(s.slice(6)) && ownsImage(s.slice(6))) return s;
    throw new Error('Visual not found; pick a built-in one or upload it again.');
  };
  const soundOrInherit = (v) => (v === undefined || String(v) === '' ? '' : sound(v));
  const dur = (v, what) => { const n = Math.round(Number(v) * 1000); if (!Number.isInteger(n) || n < 2000 || n > 30000) throw new Error(`${what} must be 2-30 seconds.`); return n; };
  try {
    const value = {
      theme: pick(f.theme, THEMES, 'theme'), animation: pick(f.animation, ANIMATIONS, 'animation'), duration_ms: dur(f.duration_s, 'Duration'), sound: sound(f.sound),
      volume: Math.max(0, Math.min(100, Math.round(Number(f.volume === undefined ? 80 : f.volume) || 0))), tiers: [],
      visual: visual(f.visual, false), types: {},
    };
    for (const k of Object.keys(DON_TYPES)) {
      const t = { visual: visual(f[`type_visual_${k}`], true), sound: soundOrInherit(f[`type_sound_${k}`]) };
      if (t.visual || t.sound) value.types[k] = t;
    }
    const mins = new Set();
    for (let i = 0; i < MAX_TIERS; i++) {
      const raw = f[`tier_min_${i}`];
      if (raw === undefined || String(raw).trim() === '') continue;
      const min = Number(raw);
      if (!Number.isFinite(min) || min <= 0 || min > 100000) throw new Error('Tier amounts must be more than 0 (up to 100000).');
      if (mins.has(min)) throw new Error('Two tiers have the same amount.');
      mins.add(min);
      const d = String(f[`tier_duration_${i}`] || '').trim();
      value.tiers.push({ min: Math.round(min * 100) / 100, theme: pick(f[`tier_theme_${i}`], THEMES, 'tier theme'), animation: pick(f[`tier_animation_${i}`], ANIMATIONS, 'tier animation'),
        sound: sound(f[`tier_sound_${i}`]), visual: visual(f[`tier_visual_${i}`], true), size: pick(f[`tier_size_${i}`] || 'big', SIZES, 'tier size'), duration_ms: d ? dur(d, 'Tier duration') : null });
    }
    value.tiers.sort((a, b) => a.min - b.min);
    return { value };
  } catch (e) { return { error: e.message }; }
}

// shape sent to overlays: media sounds resolved to same-origin URLs
function overlayStyle(store, userId) {
  const s = normalize(store.getProfile(userId).alert_style);
  const url = (snd) => (snd.startsWith('media:') ? `/media/${snd.slice(6)}` : snd);
  const vurl = (v) => visualOut(store, v);
  const types = Object.fromEntries(Object.entries(s.types).map(([k, t]) => [k, { visual: t.visual ? vurl(t.visual) : null, sound: t.sound ? url(t.sound) : null }]));
  return { ...s, sound: url(s.sound), visual: vurl(s.visual), types, tiers: s.tiers.map((t) => ({ ...t, sound: url(t.sound), visual: t.visual ? vurl(t.visual) : null })) };
}
// visual -> { url, type: 'image'|'video' } | null (none)
function visualOut(store, v) {
  if (!v || v === 'none') return { url: '', type: 'none' };
  if (v.startsWith('lib:')) return { url: `/static/alert-media/${v.slice(4)}.svg`, type: 'image' };
  const m = store.mediaMeta(v.slice(6));
  return m ? { url: `/media/${m.id}`, type: String(m.mime).startsWith('video/') ? 'video' : 'image' } : { url: '', type: 'none' };
}

module.exports = { VISUALS, DON_TYPES, donType, THEMES, ANIMATIONS, SOUNDS, SIZES, MAX_TIERS, DEFAULT, normalize, validateStyle, overlayStyle };
