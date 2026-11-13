'use strict';
// Named custom RTMP outputs. The stream key is never stored in this list.
// A bitrate cap below the main encode cannot share that encode: it needs its own.
const crypto = require('crypto');

const MAX_CUSTOM = 20;

function needsOwnEncode(capKbps, mainKbps) {
  const cap = Number(capKbps);
  const main = Number(mainKbps);
  if (!Number.isFinite(cap) || cap <= 0) return false;
  if (!Number.isFinite(main) || main <= 0) return false;
  return cap + 0.5 < main;
}

function cleanName(value) {
  const name = String(value || '').replace(/[\r\n]/g, ' ').trim().slice(0, 40);
  return name || 'Custom';
}

function cleanUrl(value) {
  return String(value || '').replace(/[\r\n]/g, '').trim().slice(0, 300);
}

function cleanCap(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(400, Math.min(50000, Math.round(n)));
}

function createCustomOutputs({ load, save, keys }) {
  let rows = [];
  try { rows = (load() || []).filter((row) => row && row.id); } catch { rows = []; }

  function persist() {
    save(rows.map((row) => ({
      id: row.id,
      name: row.name,
      serverUrl: row.serverUrl,
      bitrateCap: row.bitrateCap,
      outputSize: row.outputSize || '',
      enabled: row.enabled !== false,
    })));
  }

  function view(row, mainKbps) {
    const keySet = !!(keys && keys.has(row.id));
    return {
      id: row.id,
      name: row.name,
      serverUrl: row.serverUrl,
      bitrateCap: row.bitrateCap,
      outputSize: row.outputSize || '',
      enabled: row.enabled !== false,
      keySet,
      keyMask: keySet ? 'Saved' : '',
      separateEncode: needsOwnEncode(row.bitrateCap, mainKbps),
    };
  }

  function find(id) {
    return rows.find((row) => row.id === id) || null;
  }

  return {
    list(mainKbps) { return rows.map((row) => view(row, mainKbps)); },
    get(id) { return find(id); },
    key(id) { return keys && keys.has(id) ? keys.get(id) : ''; },
    add(input = {}) {
      if (rows.length >= MAX_CUSTOM) {
        throw Object.assign(new Error('That is as many custom outputs as this build keeps.'), { status: 400 });
      }
      const id = 'c' + crypto.randomBytes(6).toString('hex');
      const row = {
        id,
        name: cleanName(input.name),
        serverUrl: cleanUrl(input.serverUrl),
        bitrateCap: cleanCap(input.bitrateCap),
        outputSize: String(input.outputSize || ''),
        enabled: input.enabled !== false,
      };
      if (input.streamKey) keys.set(id, String(input.streamKey));
      rows.push(row);
      persist();
      return view(row, input.mainKbps);
    },
    update(id, input = {}) {
      const row = find(id);
      if (!row) throw Object.assign(new Error('That custom output is gone.'), { status: 404 });
      if (input.name != null) row.name = cleanName(input.name);
      if (input.serverUrl != null) row.serverUrl = cleanUrl(input.serverUrl);
      if (input.bitrateCap !== undefined) row.bitrateCap = cleanCap(input.bitrateCap);
      if (input.outputSize !== undefined) row.outputSize = String(input.outputSize || '');
      if (input.enabled != null) row.enabled = !!input.enabled;
      if (input.streamKey) keys.set(id, String(input.streamKey));
      persist();
      return view(row, input.mainKbps);
    },
    remove(id) {
      rows = rows.filter((row) => row.id !== id);
      if (keys) keys.delete(id);
      persist();
    },
  };
}

module.exports = { MAX_CUSTOM, needsOwnEncode, createCustomOutputs };
