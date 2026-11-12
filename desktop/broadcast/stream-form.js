'use strict';

(function (root) {
  const WRITERS = ['kick', 'twitch', 'youtube'];
  const MANUAL = ['rumble', 'x'];

  function buildStreamUpdate({ title, game, picked, connected }) {
    const on = connected && typeof connected === 'object' ? connected : {};
    const platforms = WRITERS.concat(MANUAL).filter((id) => on[id]);
    const category = {};
    const chosen = picked && typeof picked === 'object' ? picked : {};
    for (const id of WRITERS) {
      const row = chosen[id];
      if (row && row.id) category[id] = { id: String(row.id), name: String(row.name || game || '') };
    }
    const name = String(game || '').trim();
    return {
      title: String(title || '').trim(),
      platforms,
      category,
      game: name ? { name } : undefined,
    };
  }

  function categoryChoices({ query, connected, results }) {
    const q = String(query || '').trim();
    if (q.length < 2) return { items: [], note: '' };
    const on = connected && typeof connected === 'object' ? connected : {};
    const searchable = WRITERS.filter((id) => on[id]);
    if (!searchable.length) {
      return {
        items: [],
        note: 'Connect Kick, Twitch, or YouTube on the website to search categories. Rumble and X stay copy-and-open.',
      };
    }
    const items = [];
    const found = results && typeof results === 'object' ? results : {};
    for (const platform of searchable) {
      for (const item of found[platform] || []) {
        if (!item || item.name == null || item.id == null) continue;
        items.push({ platform, id: String(item.id), name: String(item.name) });
      }
    }
    if (!items.length) return { items: [], note: 'No category matched on the connected platforms.' };
    return { items, note: '' };
  }

  const streamFormApi = { WRITERS, MANUAL, buildStreamUpdate, categoryChoices };
  if (typeof module === 'object' && module.exports) module.exports = streamFormApi;
  else root.OffBrandStreamForm = streamFormApi;
}(typeof globalThis !== 'undefined' ? globalThis : this));
