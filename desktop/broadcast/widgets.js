(function (root) {
'use strict';
// Broadcast widget switches. The URL is filled in for the browser source and is
// not what the switch shows. OBS still gets that URL from Advanced.

const BOXES = {
  alerts: { x: 560, y: 40, w: 800, h: 320 },
  chat: { x: 1440, y: 360, w: 440, h: 680 },
  media: { x: 40, y: 40, w: 640, h: 360 },
  goal: { x: 560, y: 920, w: 800, h: 130 },
  viewers: { x: 40, y: 980, w: 280, h: 60 },
  emotes: { x: 0, y: 0, w: 1920, h: 1080 },
  top: { x: 40, y: 420, w: 380, h: 300 },
  recent: { x: 40, y: 40, w: 380, h: 300 },
};

const ANCHORS = {
  'top-left': (cw, ch, w, h) => [0, 0],
  'top-center': (cw, ch, w, h) => [(cw - w) / 2, 0],
  'top-right': (cw, ch, w, h) => [cw - w, 0],
  'center-left': (cw, ch, w, h) => [0, (ch - h) / 2],
  center: (cw, ch, w, h) => [(cw - w) / 2, (ch - h) / 2],
  'center-right': (cw, ch, w, h) => [cw - w, (ch - h) / 2],
  'bottom-left': (cw, ch, w, h) => [0, ch - h],
  'bottom-center': (cw, ch, w, h) => [(cw - w) / 2, ch - h],
  'bottom-right': (cw, ch, w, h) => [cw - w, ch - h],
};

const VOICE = [
  ['alerts', ['alerts', 'alert', 'test donor tip', 'test donor', 'donor tip']],
  ['chat', ['chat box', 'chat']],
  ['goal', ['new mic fund', 'mic fund goal', 'mic fund', 'tip goal', 'goal']],
  ['media', ['media share', 'media']],
  ['viewers', ['viewer count', 'viewers']],
  ['emotes', ['emote wall', 'emotes']],
  ['top', ['top tippers', 'top']],
  ['recent', ['recent events', 'recent']],
];

function canvasOf(layout) {
  const canvas = layout && layout.canvas;
  return {
    w: Math.max(1, Number(canvas && canvas.w) || 1920),
    h: Math.max(1, Number(canvas && canvas.h) || 1080),
  };
}

function boxOfLayout(id, layout) {
  const boxes = (layout && layout.boxes) || {};
  return boxes[id] || null;
}

function unanchored(box, canvas) {
  const w = Number(box.w);
  const h = Number(box.h);
  const spot = box.anchor && ANCHORS[box.anchor];
  if (!spot) return { x: Number(box.x) || 0, y: Number(box.y) || 0, w, h };
  const [ax, ay] = spot(canvas.w, canvas.h, w, h);
  return { x: ax + (Number(box.ox) || 0), y: ay + (Number(box.oy) || 0), w, h };
}

function placeWidget(id, layout, scene) {
  const box = boxOfLayout(id, layout);
  if (!box) return null;
  const canvas = canvasOf(layout);
  const origin = unanchored(box, canvas);
  const sceneW = Math.max(1, Number(scene && scene.w) || canvas.w);
  const sceneH = Math.max(1, Number(scene && scene.h) || canvas.h);
  const sx = sceneW / canvas.w;
  const sy = sceneH / canvas.h;
  return {
    x: Math.round(origin.x * sx),
    y: Math.round(origin.y * sy),
    w: Math.max(16, Math.round(origin.w * sx)),
    h: Math.max(16, Math.round(origin.h * sy)),
  };
}

function parseWidgetCommand(text) {
  const raw = String(text || '').trim().toLowerCase().replace(/[.!?]/g, '').replace(/\s+/g, ' ');
  const match = /^(?:please\s+)?turn\s+(on|off)\s+(.+)$/.exec(raw);
  if (!match) return null;
  const phrase = match[2].trim();
  for (const [id, names] of VOICE) {
    if (names.includes(phrase)) return { id, on: match[1] === 'on' };
  }
  return null;
}

const PRESETS = {
  'top-left': { x: 40, y: 40 },
  'top-right': { x: 1400, y: 40 },
  bottom: { x: 560, y: 900 },
  full: { x: 0, y: 0, w: 1920, h: 1080 },
};

function widgetSwitches(layers) {
  const rows = Array.isArray(layers) ? layers : [];
  return Object.keys(BOXES).map((id) => ({
    id,
    on: rows.some((layer) => layer && layer.builtinId === id && layer.visible !== false),
  }));
}

function syncWidgetLayout(layers, layout, scene) {
  return (Array.isArray(layers) ? layers : []).map((layer) => {
    if (!layer || !layer.builtinId) return layer;
    const place = placeWidget(layer.builtinId, layout, scene);
    if (!place) return layer;
    return { ...layer, x: place.x, y: place.y, w: place.w, h: place.h };
  });
}

function widgetKey(layer) {
  if (!layer) return '';
  const url = String(layer.url || '');
  const only = (url.match(/[?&]only=([A-Za-z0-9_-]+)/) || [])[1];
  if (layer.builtinId) return 'b:' + layer.builtinId;
  if (only) return 'b:' + only;
  return 'id:' + (layer.id || url);
}

function uniqueWidgets(layers) {
  const seen = new Set();
  const out = [];
  for (const layer of layers || []) {
    if (!layer) continue;
    const key = widgetKey(layer);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(layer);
  }
  return out;
}

function toggleWidget(layers, item, on) {
  let rows = (Array.isArray(layers) ? layers : []).filter((layer) => !layer || layer.builtinId !== item.id);
  if (on) {
    const place = item.place || placeWidget(item.id, item.layout, item.scene) || BOXES[item.id] || { x: 40, y: 40, w: 640, h: 360 };
    rows = rows.concat([{
      id: 'widget-' + item.id,
      kind: 'builtin',
      builtinId: item.id,
      name: item.name,
      url: item.url,
      x: place.x,
      y: place.y,
      w: place.w,
      h: place.h,
      visible: true,
      volume: item.id === 'alerts' ? 100 : 0,
      muted: item.id !== 'alerts',
    }]);
  }
  if (item && item.layout) rows = syncWidgetLayout(rows, item.layout, item.scene);
  return rows;
}

function applyWidgetGear(layer, patch) {
  const next = { ...layer };
  const preset = PRESETS[patch && patch.preset];
  if (preset) Object.assign(next, preset);
  if (patch && patch.w) next.w = Math.max(16, Math.min(1920, Number(patch.w) || next.w));
  if (patch && patch.h) next.h = Math.max(16, Math.min(1080, Number(patch.h) || next.h));
  if (patch && patch.theme != null) next.css = String(patch.theme).slice(0, 4000);
  return next;
}

function obsStudioUrl(origin, token) {
  const root = String(origin || '').replace(/\/$/, '');
  const t = encodeURIComponent(token || '');
  if (!root || !t) return '';
  return `${root}/studio/${t}`;
}

const api = { BOXES, PRESETS, VOICE, widgetSwitches, toggleWidget, uniqueWidgets, applyWidgetGear, obsStudioUrl, placeWidget, parseWidgetCommand, syncWidgetLayout };
if (typeof module === 'object' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.OffBrandWidgets = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
