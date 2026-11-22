(function (root) {
'use strict';
// Scene transforms in 1920x1080 canvas pixels. The same numbers are drawn in the
// preview and written into the encode. This file also runs in the page.
const CANVAS_W = 1920;
const CANVAS_H = 1080;
const SNAP = 12;
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

function cropOf(el) {
  const c = (el && el.crop) || {};
  return {
    l: Math.max(0, c.l | 0),
    t: Math.max(0, c.t | 0),
    r: Math.max(0, c.r | 0),
    b: Math.max(0, c.b | 0),
  };
}

function isFullFrame(el) {
  if (!el) return true;
  const c = cropOf(el);
  return (el.x | 0) === 0 && (el.y | 0) === 0 && (el.w | 0) === CANVAS_W && (el.h | 0) === CANVAS_H
    && !c.l && !c.t && !c.r && !c.b;
}

function isDefaultFace(el) {
  if (!el) return true;
  const c = cropOf(el);
  return (el.x | 0) === 1416 && (el.y | 0) === 786 && (el.w | 0) === 480 && (el.h | 0) === 270
    && !c.l && !c.t && !c.r && !c.b;
}

function programName(scene) {
  if (scene === 'camera') return 'Camera';
  if (scene === 'screen') return 'Screen';
  if (scene === 'window') return 'Window';
  if (scene === 'test') return 'Test media';
  return 'Capture card';
}

function isSeededSource(layer) {
  if (!layer || layer.userAdded) return false;
  if (layer.kind === 'program' && isFullFrame(layer)) return true;
  if (layer.kind === 'face' && isDefaultFace(layer)) return true;
  if (layer.kind === 'text' && layer.name === 'Text' && (!layer.text || layer.text === 'Text') && (layer.x | 0) === 80 && (layer.y | 0) === 80 && (layer.w | 0) === 480 && (layer.h | 0) === 120) return true;
  return false;
}

function userSources(layers) {
  return (layers || []).filter((layer) => layer && !isSeededSource(layer));
}

function ensureElements(scene, layers, { face, seed } = {}) {
  const out = (layers || []).filter((layer) => layer && !isSeededSource(layer)).map((layer) => Object.assign({}, layer));
  if (seed === false) return out;
  if (!out.some((layer) => layer.kind === 'program')) {
    out.unshift({
      id: 'program', kind: 'program', name: programName(scene),
      x: 0, y: 0, w: CANVAS_W, h: CANVAS_H, keepAspect: false,
      locked: false, visible: true, crop: { l: 0, t: 0, r: 0, b: 0 },
    });
  }
  if (face && !out.some((layer) => layer.kind === 'face')) {
    out.push({
      id: 'face', kind: 'face', name: 'Face camera',
      x: 1416, y: 786, w: 480, h: 270, keepAspect: true,
      locked: false, visible: true, crop: { l: 0, t: 0, r: 0, b: 0 },
    });
  }
  return out;
}

function hitTest(layers, x, y) {
  for (let i = layers.length - 1; i >= 0; i--) {
    const el = layers[i];
    if (!el || el.visible === false) continue;
    if (x >= el.x && y >= el.y && x <= el.x + el.w && y <= el.y + el.h) return el;
  }
  return null;
}

function addCameraLayer(layers, input = {}) {
  const kept = (layers || []).filter((layer) => layer && layer.kind !== 'face');
  const camera = {
    id: input.id || 'face',
    kind: 'face',
    name: input.name || 'Camera',
    x: input.x == null ? 1416 : input.x | 0,
    y: input.y == null ? 786 : input.y | 0,
    w: input.w || 480,
    h: input.h || 270,
    keepAspect: true,
    locked: false,
    visible: true,
    opacity: 1,
    userAdded: true,
    chroma: { on: false },
    cutout: false,
    crop: { l: 0, t: 0, r: 0, b: 0 },
  };
  kept.push(camera);
  return { layers: kept, camera };
}

function clampBox(el) {
  el.w = Math.max(16, Math.round(el.w));
  el.h = Math.max(16, Math.round(el.h));
  el.x = Math.round(el.x);
  el.y = Math.round(el.y);
  return el;
}

function snapValue(value, targets) {
  let best = value;
  let dist = SNAP + 1;
  for (const target of targets) {
    const d = Math.abs(value - target);
    if (d <= SNAP && d < dist) { best = target; dist = d; }
  }
  return best;
}

function snapMove(el, others) {
  const xs = [0, CANVAS_W, CANVAS_W / 2, CANVAS_W - el.w, (CANVAS_W - el.w) / 2];
  const ys = [0, CANVAS_H, CANVAS_H / 2, CANVAS_H - el.h, (CANVAS_H - el.h) / 2];
  for (const other of others || []) {
    if (!other || other === el || other.visible === false) continue;
    xs.push(other.x, other.x + other.w, other.x + other.w - el.w, other.x + (other.w - el.w) / 2);
    ys.push(other.y, other.y + other.h, other.y + other.h - el.h, other.y + (other.h - el.h) / 2);
  }
  const dx = snapValue(el.x, xs) - el.x;
  const dy = snapValue(el.y, ys) - el.y;
  const right = snapValue(el.x + el.w, xs.map((n) => n + el.w)) - (el.x + el.w);
  const bottom = snapValue(el.y + el.h, ys.map((n) => n + el.h)) - (el.y + el.h);
  el.x += Math.abs(right) < Math.abs(dx) ? right : dx;
  el.y += Math.abs(bottom) < Math.abs(dy) ? bottom : dy;
  return clampBox(el);
}

function resize(el, handle, dx, dy, { shift, keepAspect, alt, ctrl } = {}) {
  const origin = { x: el.x, y: el.y, w: el.w, h: el.h, crop: cropOf(el) };
  const lock = keepAspect ? !(shift || ctrl) : false;
  let x = origin.x;
  let y = origin.y;
  let w = origin.w;
  let h = origin.h;
  const left = handle.includes('w');
  const right = handle.includes('e');
  const top = handle.includes('n');
  const bottom = handle.includes('s');
  if (left) { x += dx; w -= dx; }
  if (right) w += dx;
  if (top) { y += dy; h -= dy; }
  if (bottom) h += dy;
  if (lock && origin.w && origin.h) {
    const ax = origin.w / origin.h;
    if (left || right) h = Math.round(w / ax);
    else w = Math.round(h * ax);
    if (top && !bottom) y = origin.y + origin.h - h;
    if (left && !right) x = origin.x + origin.w - w;
  }
  if (alt) {
    const crop = Object.assign({}, origin.crop);
    if (right) crop.r = Math.max(0, origin.crop.r + (origin.w - w));
    if (left) crop.l = Math.max(0, origin.crop.l + (origin.w - w));
    if (bottom) crop.b = Math.max(0, origin.crop.b + (origin.h - h));
    if (top) crop.t = Math.max(0, origin.crop.t + (origin.h - h));
    el.crop = crop;
  }
  el.x = x;
  el.y = y;
  el.w = w;
  el.h = h;
  return clampBox(el);
}

function nudge(el, key, shift) {
  if (!el || el.locked) return el;
  const step = shift ? 10 : 1;
  if (key === 'ArrowLeft') el.x -= step;
  else if (key === 'ArrowRight') el.x += step;
  else if (key === 'ArrowUp') el.y -= step;
  else if (key === 'ArrowDown') el.y += step;
  return clampBox(el);
}

function fitToScreen(el) {
  const ax = el.w / Math.max(1, el.h);
  let w = CANVAS_W;
  let h = Math.round(w / ax);
  if (h > CANVAS_H) { h = CANVAS_H; w = Math.round(h * ax); }
  el.w = w;
  el.h = h;
  el.x = Math.round((CANVAS_W - w) / 2);
  el.y = Math.round((CANVAS_H - h) / 2);
  el.crop = { l: 0, t: 0, r: 0, b: 0 };
  return el;
}

function stretch(el) {
  el.x = 0; el.y = 0; el.w = CANVAS_W; el.h = CANVAS_H;
  el.crop = { l: 0, t: 0, r: 0, b: 0 };
  return el;
}

function center(el) {
  el.x = Math.round((CANVAS_W - el.w) / 2);
  el.y = Math.round((CANVAS_H - el.h) / 2);
  return el;
}

function resetTransform(el) {
  el.crop = { l: 0, t: 0, r: 0, b: 0 };
  if (el.kind === 'program') return stretch(el);
  if (el.kind === 'face') { el.x = 1416; el.y = 786; el.w = 480; el.h = 270; return el; }
  el.x = 80; el.y = 40; el.w = 960; el.h = 540;
  return el;
}

function bringForward(layers, el) {
  const i = layers.indexOf(el);
  if (i < 0 || i === layers.length - 1) return layers;
  layers.splice(i, 1);
  layers.splice(i + 1, 0, el);
  return layers;
}

function sendBack(layers, el) {
  const i = layers.indexOf(el);
  if (i <= 0) return layers;
  layers.splice(i, 1);
  layers.splice(i - 1, 0, el);
  return layers;
}

function reorder(layers, fromId, toId) {
  const from = layers.findIndex((layer) => layer.id === fromId);
  const to = layers.findIndex((layer) => layer.id === toId);
  if (from < 0 || to < 0 || from === to) return layers;
  const [row] = layers.splice(from, 1);
  layers.splice(to, 0, row);
  return layers;
}

const GLYPHS = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  T: [31, 4, 4, 4, 4, 4, 4],
  E: [31, 16, 16, 30, 16, 16, 31],
  X: [17, 17, 10, 4, 10, 17, 17],
  A: [14, 17, 17, 31, 17, 17, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  R: [30, 17, 17, 30, 20, 18, 17],
};

function textBitmap(text, w, h) {
  const sw = Math.max(16, Math.min(960, w | 0 || 320));
  const sh = Math.max(16, Math.min(540, h | 0 || 80));
  const bgra = Buffer.alloc(sw * sh * 4);
  const glyphs = String(text || 'Text').toUpperCase().slice(0, 24);
  const scale = Math.max(1, Math.min(6, Math.floor(sh / 10)));
  glyphs.split('').forEach((ch, n) => {
    const rows = GLYPHS[ch] || GLYPHS.T;
    rows.forEach((bits, row) => {
      for (let col = 0; col < 5; col++) {
        if (!(bits & (1 << (4 - col)))) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const x = 4 + n * (6 * scale) + col * scale + dx;
            const y = 4 + row * scale + dy;
            if (x >= sw || y >= sh) continue;
            const i = (y * sw + x) * 4;
            bgra[i] = 255; bgra[i + 1] = 255; bgra[i + 2] = 255; bgra[i + 3] = 255;
          }
        }
      }
    });
  });
  return { bgra, sw, sh };
}

function programFilter(videoIndex, box) {
  const c = cropOf(box);
  const crop = (c.l || c.t || c.r || c.b) ? `crop=iw-${c.l + c.r}:ih-${c.t + c.b}:${c.l}:${c.t},` : '';
  const color = box && box.color || {};
  const bright = Number(color.brightness) || 0;
  const contrast = Number(color.contrast) || 1;
  const saturation = Number(color.saturation) || 1;
  const eq = (bright || contrast !== 1 || saturation !== 1) ? `eq=brightness=${bright}:contrast=${contrast}:saturation=${saturation},` : '';
  const chroma = box && box.chroma && box.chroma.on ? `chromakey=${box.chroma.color || '0x00FF00'}:0.3:0.1,` : '';
  const fit = box && box.fit === 'fit' ? ':force_original_aspect_ratio=decrease' : '';
  return [
    `[${videoIndex}:v]${crop}${eq}${chroma}scale=${box.w | 0}:${box.h | 0}${fit}[pbox]`,
    'color=c=black:s=1920x1080[canvas0]',
    `[canvas0][pbox]overlay=${box.x | 0}:${box.y | 0}:format=auto:eof_action=pass[vlayout]`,
  ].join(';');
}

function placeFace(graph, box) {
  return String(graph || '')
    .replace(/scale=\d+:\d+/, `scale=${box.w | 0}:${box.h | 0}`)
    .replace(/overlay=[^:]+:[^:]+/, `overlay=${box.x | 0}:${box.y | 0}`);
}

function clampPopup(x, y, width, height, bounds) {
  const box = bounds || { width: 1280, height: 720 };
  const margin = 8;
  const viewW = Math.max(margin * 2 + 1, Number(box.width) || 1280);
  const viewH = Math.max(margin * 2 + 1, Number(box.height) || 720);
  let left = Number(x) || 0;
  let top = Number(y) || 0;
  if (left + width > viewW - margin) left = left - width;
  if (top + height > viewH - margin) top = top - height;
  const maxLeft = Math.max(margin, viewW - width - margin);
  const maxTop = Math.max(margin, viewH - height - margin);
  left = Math.max(margin, Math.min(left, maxLeft));
  top = Math.max(margin, Math.min(top, maxTop));
  return { left, top, maxHeight: Math.max(120, viewH - margin * 2) };
}

function placePopup(box, x, y) {
  if (!box || typeof box.getBoundingClientRect !== 'function') return null;
  const bounds = {
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 720,
  };
  box.style.maxHeight = clampPopup(0, 0, 0, 0, bounds).maxHeight + 'px';
  box.style.overflow = 'auto';
  const rect = box.getBoundingClientRect();
  const pos = clampPopup(x, y, rect.width || 180, rect.height || 240, bounds);
  box.style.left = pos.left + 'px';
  box.style.top = pos.top + 'px';
  const dismiss = (ev) => {
    if (box.contains(ev.target)) return;
    box.remove();
    document.removeEventListener('pointerdown', dismiss, true);
  };
  box.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  setTimeout(() => document.addEventListener('pointerdown', dismiss, true), 0);
  return pos;
}

const sceneApi = {
  CANVAS_W, CANVAS_H, HANDLES, cropOf, isFullFrame, isDefaultFace, isSeededSource, userSources, programName, ensureElements,
  hitTest, addCameraLayer, snapMove, resize, nudge, fitToScreen, stretch, center, resetTransform,
  bringForward, sendBack, reorder, textBitmap, programFilter, placeFace, clampPopup, placePopup,
};

if (typeof module !== 'undefined' && module.exports) module.exports = sceneApi;

function installEditor(opts) {
  if (typeof document === 'undefined') return null;
  const editor = opts.editor;
  const list = opts.list;
  if (!editor) return null;
  if (editor._sceneEdit) { editor._sceneEdit.refresh(); return editor._sceneEdit; }
  const state = { layers: [], selected: null, aspectDefault: true };
  sceneApi._program = null;
  sceneApi._face = null;
  function remember() {
    sceneApi._program = state.layers.find((layer) => layer.kind === 'program') || null;
    sceneApi._face = state.layers.find((layer) => layer.kind === 'face') || null;
  }
  function metrics() {
    const canvas = opts.canvas;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const parent = editor.parentElement ? editor.parentElement.getBoundingClientRect() : rect;
    const scale = Math.min(rect.width / CANVAS_W, rect.height / CANVAS_H) || (rect.width / CANVAS_W);
    const width = CANVAS_W * scale;
    const height = CANVAS_H * scale;
    return { scale, left: rect.left - parent.left + (rect.width - width) / 2, top: rect.top - parent.top + (rect.height - height) / 2 };
  }
  function persist() {
    remember();
    if (typeof opts.save === 'function') opts.save(state.layers.map((layer) => Object.assign({}, layer)));
  }
  function select(id) {
    state.selected = id;
    draw();
    drawList();
    const layer = state.layers.find((row) => row.id === id);
    if (typeof opts.onSelect === 'function') opts.onSelect(layer || null);
  }
  function draw() {
    const m = metrics();
    editor.textContent = '';
    if (!m) return;
    state.layers.forEach((layer) => {
      if (layer.visible === false || layer.kind === 'audio-in' || layer.kind === 'audio-out') return;
      const box = document.createElement('div');
      box.className = 'layer-box' + (layer.id === state.selected ? ' selected' : '') + (layer.locked ? ' locked' : '');
      box.style.left = (m.left + layer.x * m.scale) + 'px';
      box.style.top = (m.top + layer.y * m.scale) + 'px';
      box.style.width = Math.max(8, layer.w * m.scale) + 'px';
      box.style.height = Math.max(8, layer.h * m.scale) + 'px';
      box.dataset.id = layer.id;
      if (layer.kind === 'color' && layer.colorFill) box.style.background = layer.colorFill;
      if (layer.id === state.selected && !layer.locked) {
        HANDLES.forEach((name) => {
          const handle = document.createElement('i');
          handle.className = 'handle h-' + name;
          handle.dataset.handle = name;
          box.appendChild(handle);
        });
      }
      editor.appendChild(box);
    });
  }
  function drawList() {
    if (!list) return;
    list.textContent = '';
    for (let i = state.layers.length - 1; i >= 0; i--) {
      const layer = state.layers[i];
      const row = document.createElement('div');
      row.className = 'layer-row' + (layer.id === state.selected ? ' on' : '');
      row.draggable = !layer.locked;
      row.dataset.id = layer.id;
      const eye = document.createElement('button');
      eye.type = 'button';
      eye.className = 'layer-eye icon-btn' + (layer.visible === false ? ' off' : '');
      eye.textContent = '';
      eye.title = layer.visible === false ? 'Show' : 'Hide';
      eye.addEventListener('click', (ev) => {
        ev.stopPropagation();
        layer.visible = layer.visible === false;
        persist();
        draw();
        drawList();
      });
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'layer-name';
      name.textContent = layer.name || layer.kind;
      name.addEventListener('click', () => select(layer.id));
      name.addEventListener('dblclick', (ev) => {
        ev.preventDefault();
        select(layer.id);
        if (typeof opts.onOpen === 'function') opts.onOpen(layer);
      });
      const lock = document.createElement('button');
      lock.type = 'button';
      lock.className = 'layer-lock icon-btn' + (layer.locked ? ' on' : '');
      lock.textContent = '';
      lock.title = layer.locked ? 'Unlock' : 'Lock';
      lock.addEventListener('click', (ev) => {
        ev.stopPropagation();
        layer.locked = !layer.locked;
        persist();
        draw();
        drawList();
      });
      row.append(eye, name, lock);
      row.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        select(layer.id);
        menu(layer, ev.clientX, ev.clientY);
      });
      row.addEventListener('dragstart', (ev) => { ev.dataTransfer.setData('text/plain', layer.id); });
      row.addEventListener('dragover', (ev) => ev.preventDefault());
      row.addEventListener('drop', (ev) => {
        ev.preventDefault();
        reorder(state.layers, ev.dataTransfer.getData('text/plain'), layer.id);
        persist();
        draw();
        drawList();
      });
      list.appendChild(row);
    }
  }
  function menu(layer, clientX, clientY) {
    const old = document.getElementById('scene-menu');
    if (old) old.remove();
    const box = document.createElement('div');
    box.id = 'scene-menu';
    box.className = 'scene-menu';
    const items = [
      ['Properties', () => { if (typeof opts.onOpen === 'function') opts.onOpen(layer); }],
      ['Filters', () => { if (typeof opts.onFilters === 'function') opts.onFilters(layer); }],
      ['Transform: Fit to screen', () => fitToScreen(layer)],
      ['Transform: Stretch to screen', () => stretch(layer)],
      ['Transform: Center', () => center(layer)],
      ['Transform: Reset', () => resetTransform(layer)],
      ['Rename', () => { if (typeof opts.onRename === 'function') opts.onRename(layer); }],
      ['Order: Move up', () => bringForward(state.layers, layer)],
      ['Order: Move down', () => sendBack(state.layers, layer)],
      [layer.locked ? 'Unlock' : 'Lock', () => { layer.locked = !layer.locked; }],
      [layer.visible === false ? 'Show' : 'Hide', () => { layer.visible = layer.visible === false; }],
      ['Remove', () => dropLayer(layer)],
    ];
    items.forEach(([label, fn]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', () => { fn(); box.remove(); persist(); draw(); drawList(); });
      box.appendChild(b);
    });
    document.body.appendChild(box);
    placePopup(box, clientX, clientY);
  }
  function dropLayer(layer) {
    if (!layer) return;
    if (typeof opts.onRemove === 'function') opts.onRemove(layer);
    const index = state.layers.indexOf(layer);
    if (index >= 0) state.layers.splice(index, 1);
    if (state.selected === layer.id) state.selected = state.layers[0] ? state.layers[0].id : null;
  }
  editor.addEventListener('pointerdown', (ev) => {
    const m = metrics();
    if (!m) return;
    const handle = ev.target.closest && ev.target.closest('.handle');
    const box = ev.target.closest && ev.target.closest('.layer-box');
    const px = (ev.clientX - editor.getBoundingClientRect().left - m.left) / m.scale;
    const py = (ev.clientY - editor.getBoundingClientRect().top - m.top) / m.scale;
    const layer = box ? state.layers.find((row) => row.id === box.dataset.id) : hitTest(state.layers, px, py);
    if (!layer) { select(null); return; }
    select(layer.id);
    if (layer.locked) return;
    ev.preventDefault();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origin = { x: layer.x, y: layer.y, w: layer.w, h: layer.h, crop: cropOf(layer) };
    const mode = handle ? handle.dataset.handle : 'move';
    const move = (e) => {
      const dx = (e.clientX - startX) / m.scale;
      const dy = (e.clientY - startY) / m.scale;
      if (mode === 'move') {
        layer.x = origin.x + dx;
        layer.y = origin.y + dy;
        snapMove(layer, state.layers.filter((row) => row !== layer));
      } else {
        layer.x = origin.x; layer.y = origin.y; layer.w = origin.w; layer.h = origin.h; layer.crop = Object.assign({}, origin.crop);
        resize(layer, mode, dx, dy, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, alt: e.altKey, keepAspect: layer.keepAspect !== false });
      }
      draw();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      persist();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  editor.addEventListener('contextmenu', (ev) => {
    const m = metrics();
    if (!m) return;
    ev.preventDefault();
    const px = (ev.clientX - editor.getBoundingClientRect().left - m.left) / m.scale;
    const py = (ev.clientY - editor.getBoundingClientRect().top - m.top) / m.scale;
    const layer = hitTest(state.layers, px, py);
    if (!layer) return;
    select(layer.id);
    menu(layer, ev.clientX, ev.clientY);
  });
  window.addEventListener('keydown', (ev) => {
    if (!state.selected) return;
    const tag = ev.target && ev.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const layer = state.layers.find((row) => row.id === state.selected);
    if (!layer || layer.locked) return;
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      if (typeof opts.onDelete === 'function') opts.onDelete(layer);
      return;
    }
    if (!ev.key.startsWith('Arrow')) return;
    ev.preventDefault();
    nudge(layer, ev.key, ev.shiftKey);
    persist();
    draw();
  });
  function selectedLayer() {
    return state.layers.find((row) => row.id === state.selected) || null;
  }
  const control = {
    selected: selectedLayer,
    selectId(id) { select(id); },
    removeSelected() {
      const layer = selectedLayer();
      if (!layer) return;
      dropLayer(layer);
      persist();
      draw();
      drawList();
    },
    order(dir) {
      const layer = selectedLayer();
      if (!layer) return;
      if (dir < 0) sendBack(state.layers, layer);
      else bringForward(state.layers, layer);
      persist();
      draw();
      drawList();
    },
    refresh() {
      const scene = typeof opts.sceneId === 'function' ? opts.sceneId() : opts.sceneId;
      const face = typeof opts.faceOn === 'function' ? opts.faceOn() : !!opts.faceOn;
      state.layers = ensureElements(scene, typeof opts.getLayers === 'function' ? opts.getLayers() : [], { face: opts.seed === false ? false : face, seed: opts.seed });
      remember();
      const prefer = typeof opts.preferId === 'function' ? opts.preferId() : '';
      if (prefer && state.layers.some((layer) => layer.id === prefer)) state.selected = prefer;
      else if (!state.layers.some((layer) => layer.id === state.selected)) state.selected = state.layers[0] ? state.layers[0].id : null;
      draw();
      drawList();
      if (state.selected && typeof opts.onSelect === 'function') opts.onSelect(state.layers.find((layer) => layer.id === state.selected) || null);
    },
  };
  editor._sceneEdit = control;
  control.refresh();
  return control;
}

sceneApi.install = installEditor;
sceneApi.programBox = () => sceneApi._program || null;
sceneApi.faceBox = () => sceneApi._face || null;
if (typeof globalThis !== 'undefined') globalThis.OffBrandSceneEdit = sceneApi;
})(typeof globalThis !== 'undefined' ? globalThis : this);
