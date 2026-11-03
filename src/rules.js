'use strict';
// Custom alert rules: validation (settings form) and the shape sent to overlays.
const { EVENT_TYPES, validGifId } = require('./events');
const { FONTS } = require('../public/static/alert-core');

const MAX_RULES = 50;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const CTRL = /[\u0000-\u001f\u007f]/;
const EVENT_LABELS = { tip: 'Tip (Stripe / PayPal / test)', rant: 'Rumble rant', follow: 'Follow', sub: 'Subscription', gift_sub: 'Gifted sub', kicks: 'Kick Kicks', raid: 'Raid' };

function validateRule(f, { store, userId }) {
  const event_type = String(f.event_type || '');
  if (!EVENT_TYPES.includes(event_type)) return { error: 'Unknown event type.' };
  const min_amount = Number(f.min_amount === '' || f.min_amount === undefined ? 0 : f.min_amount);
  if (!Number.isFinite(min_amount) || min_amount < 0 || min_amount > 100000) return { error: 'Minimum amount must be 0-100000.' };
  const name = String(f.name || '').trim();
  if (name.length > 40 || CTRL.test(name)) return { error: 'Name: up to 40 characters.' };
  const template = String(f.template || '').trim();
  if (!template || template.length > 200 || CTRL.test(template)) return { error: 'Text template: 1-200 characters, e.g. "{donor} tipped {amount}!"' };
  const voice = String(f.voice || '').trim();
  if (voice.length > 64 || CTRL.test(voice)) return { error: 'Voice: up to 64 characters.' };
  const duration_ms = Number(f.duration_ms);
  if (!Number.isInteger(duration_ms) || duration_ms < 1000 || duration_ms > 60000) return { error: 'Duration must be 1000-60000 ms.' };
  const colors = {};
  for (const k of ['text_color', 'bg_color', 'accent_color']) {
    const v = String(f[k] || '').toLowerCase();
    if (!COLOR_RE.test(v)) return { error: 'Colors must be #rrggbb.' };
    colors[k] = v;
  }
  const font = String(f.font || 'system');
  if (!Object.prototype.hasOwnProperty.call(FONTS, font)) return { error: 'Unknown font.' };
  // media must belong to this user and be of the right kind
  const own = (id, kind) => { const m = store.mediaMeta(id); return m && m.user_id === userId && m.kind === kind; };
  const sound_media = f.sound_media ? String(f.sound_media) : null;
  if (sound_media && !own(sound_media, 'sound')) return { error: 'Sound file not found; upload it again.' };
  const imageSource = String(f.image_source || 'none');
  let image_media = null, giphy_id = '';
  if (imageSource === 'upload') {
    image_media = f.image_media ? String(f.image_media) : null;
    if (!image_media || !own(image_media, 'image')) return { error: 'Image/video not found; upload it again or pick one from your media library.' };
  } else if (imageSource === 'giphy') {
    if (!store.getProfile(userId).giphy_key) return { error: 'Add your own GIPHY API key under Profile first.' };
    giphy_id = String(f.giphy_id || '');
    if (!validGifId(giphy_id)) return { error: 'Pick a GIF from GIPHY.' };
  } else if (imageSource !== 'none') return { error: 'Unknown image source.' };
  return { value: { event_type, min_amount: Math.round(min_amount * 100) / 100, name, template, tts: f.tts ? 1 : 0, voice, duration_ms, ...colors, font, sound_media, image_media, giphy_id, video_sound: f.video_sound ? 1 : 0, enabled: f.enabled ? 1 : 0 } };
}

const mediaUrl = (id) => (id ? `/media/${id}` : '');
function overlayRules(store, userId) {
  return store.listRules(userId).map((r) => {
    const img = r.image_media ? store.mediaMeta(r.image_media) : null;
    return {
    id: r.id, event_type: r.event_type, min_amount: r.min_amount, template: r.template, tts: !!r.tts, voice: r.voice,
    duration_ms: r.duration_ms, text_color: r.text_color, bg_color: r.bg_color, accent_color: r.accent_color, font: r.font,
    sound_url: mediaUrl(r.sound_media), image_url: img ? mediaUrl(img.id) : '', image_type: img && img.mime.startsWith('video/') ? 'video' : 'image',
    video_sound: !!r.video_sound, giphy_id: r.giphy_id, enabled: !!r.enabled,
  };
  });
}
// GIPHY public browser key for the overlay (GIPHY requires client-side calls). Only sent over the token-protected socket.
function overlayGiphy(store, userId) {
  const p = store.getProfile(userId);
  return p.giphy_key ? { key: p.giphy_key, rating: p.giphy_rating } : null;
}

module.exports = { validateRule, overlayRules, overlayGiphy, MAX_RULES, EVENT_LABELS, FONTS, COLOR_RE };
