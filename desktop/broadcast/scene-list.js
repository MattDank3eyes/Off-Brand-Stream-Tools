'use strict';

(function (root) {
  const STOCK = Object.freeze([
    { id: 'screen', label: 'Live' },
    { id: 'window', label: 'Window' },
    { id: 'capture', label: 'Gameplay' },
    { id: 'camera', label: 'Camera' },
    { id: 'test', label: 'Test media' },
  ]);

  function isStockCatalog(rows) {
    if (!Array.isArray(rows) || rows.length !== STOCK.length) return false;
    return STOCK.every((scene, i) => rows[i] && rows[i].id === scene.id && rows[i].label === scene.label);
  }

  function savedScenes(raw) {
    let rows = null;
    try { rows = JSON.parse(raw); } catch { rows = null; }
    if (!Array.isArray(rows) || isStockCatalog(rows)) return [];
    return rows.filter((row) => row && row.id && row.label).map((row) => ({
      id: String(row.id).slice(0, 40),
      label: String(row.label).slice(0, 32),
      source: String(row.source || 'capture').slice(0, 20),
    }));
  }

  const sceneListApi = { STOCK, isStockCatalog, savedScenes };
  if (typeof module === 'object' && module.exports) module.exports = sceneListApi;
  else root.OffBrandSceneList = sceneListApi;
}(typeof globalThis !== 'undefined' ? globalThis : this));
