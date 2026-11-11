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

function toggleWidget(layers, item, on) {
  const rows = (Array.isArray(layers) ? layers : []).filter((layer) => !layer || layer.builtinId !== item.id);
  if (!on) return rows;
  const box = BOXES[item.id] || { x: 40, y: 40, w: 640, h: 360 };
  return rows.concat([{
    id: 'widget-' + item.id,
    kind: 'builtin',
    builtinId: item.id,
    name: item.name,
    url: item.url,
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    visible: true,
    volume: item.id === 'alerts' ? 100 : 0,
    muted: item.id !== 'alerts',
  }]);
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

module.exports = { BOXES, PRESETS, widgetSwitches, toggleWidget, applyWidgetGear, obsStudioUrl };
