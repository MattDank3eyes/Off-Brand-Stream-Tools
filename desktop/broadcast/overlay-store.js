'use strict';
const fs = require('fs');
const path = require('path');

const SCENES = ['capture', 'camera', 'screen', 'window', 'test'];

function empty() {
  const scenes = {};
  for (const id of SCENES) scenes[id] = [];
  return { scenes };
}

function loadOverlays(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const base = empty();
    const scenes = data && data.scenes && typeof data.scenes === 'object' ? data.scenes : {};
    for (const id of SCENES) base.scenes[id] = Array.isArray(scenes[id]) ? scenes[id].map(sanitize) : [];
    return base;
  } catch {
    return empty();
  }
}

function saveOverlays(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = empty();
  const scenes = data && data.scenes ? data.scenes : {};
  for (const id of SCENES) next.scenes[id] = (scenes[id] || []).map(sanitize);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return next;
}

function sanitize(layer) {
  const n = (v, d) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : d;
  };
  return {
    id: String(layer && layer.id || '').slice(0, 40) || ('L' + Math.random().toString(36).slice(2, 8)),
    kind: layer && layer.kind === 'builtin' ? 'builtin' : 'browser',
    builtinId: String(layer && layer.builtinId || '').slice(0, 40),
    name: String(layer && layer.name || 'Browser source').slice(0, 80),
    url: String(layer && layer.url || '').slice(0, 2000),
    x: n(layer && layer.x, 0),
    y: n(layer && layer.y, 0),
    w: Math.max(16, n(layer && layer.w, 1920)),
    h: Math.max(16, n(layer && layer.h, 1080)),
    scale: Math.max(0.05, Math.min(4, n(layer && layer.scale, 1))),
    crop: {
      l: Math.max(0, n(layer && layer.crop && layer.crop.l, 0)),
      t: Math.max(0, n(layer && layer.crop && layer.crop.t, 0)),
      r: Math.max(0, n(layer && layer.crop && layer.crop.r, 0)),
      b: Math.max(0, n(layer && layer.crop && layer.crop.b, 0)),
    },
    opacity: Math.max(0, Math.min(1, n(layer && layer.opacity, 1))),
    visible: layer ? layer.visible !== false : true,
    shutdownWhenHidden: !!(layer && layer.shutdownWhenHidden),
    css: String(layer && layer.css || '').slice(0, 4000),
    volume: Math.max(0, Math.min(100, n(layer && layer.volume, 100))),
    muted: !!(layer && layer.muted),
  };
}

function builtinCatalog(origin, token) {
  const root = String(origin || '').replace(/\/$/, '');
  const t = encodeURIComponent(token || '');
  if (!root || !t) return [];
  return [
    { id: 'alerts', name: 'Alerts', url: `${root}/overlay/${t}` },
    { id: 'studio', name: 'Studio overlay', url: `${root}/studio/${t}` },
    { id: 'chat', name: 'Chat', url: `${root}/chat/${t}` },
    { id: 'viewers', name: 'Viewer count', url: `${root}/widget/viewers/${t}` },
    { id: 'emotes', name: 'Emote wall', url: `${root}/widget/emotes/${t}` },
  ];
}

module.exports = { SCENES, loadOverlays, saveOverlays, sanitize, builtinCatalog, empty };
